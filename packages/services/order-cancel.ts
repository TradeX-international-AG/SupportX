import type { OrderCancelCheck, OrderCancelResult, OrderProvider, OrderRecord } from "../core/contracts.ts";
import { HttpError } from "../connectors/http.ts";
import { many, one, withTx, type Queryable } from "../storage/db.ts";
import { audit } from "./audit.ts";
import { loadErpConnection, orderProviderFor } from "./connections.ts";
import { requireRole, ServiceError, type Actor, type AppContext } from "./context.ts";

/**
 * Refund before invoicing ("Auftrag stornieren"): when the case's order has no
 * invoice yet (e.g. Shop Apotheke orders are invoiced later), a credit note is
 * not possible. Instead the order and its shipments that have not left are
 * cancelled in weclapp. Same switch as credit notes ("Erstattungen in weclapp"),
 * only a signed-in person, only after confirming the order number. The money
 * itself goes back to the customer through the marketplace, not through weclapp.
 */

const PENDING_STALE_MS = 5 * 60_000;
const SHIPPED = new Set(["SHIPPED", "IN_ROUTE", "DELIVERED"]);
const FINAL = new Set(["CANCELLED", "CLOSED", "MANUALLY_CLOSED"]);

type Canceller = Required<Pick<OrderProvider, "cancelOrderWithoutInvoice" | "cancelCheck">>;

function humanOnly(actor: Actor): asserts actor is Extract<Actor, { type: "user" }> {
  // The only automatic path is autoCancelCaseOrder, behind the owner's switch.
  if (actor.type !== "user") throw new ServiceError(403, "FORBIDDEN", "Einen Auftrag storniert über diesen Weg nur ein Mensch.");
  requireRole(actor, ["owner", "agent"]);
}

async function assertCase(q: Queryable, ws: string, conversationId: string): Promise<void> {
  if (!/^[0-9a-f-]{36}$/i.test(conversationId)) throw new ServiceError(404, "NOT_FOUND", "Fall nicht gefunden.");
  if (!(await one(q, "SELECT 1 FROM conversations WHERE workspace_id = $1 AND id = $2", [ws, conversationId]))) throw new ServiceError(404, "NOT_FOUND", "Fall nicht gefunden.");
}

async function provider(ctx: AppContext, ws: string): Promise<OrderProvider & Canceller> {
  const erp = await loadErpConnection(ctx.db, ws);
  if (!erp) throw new ServiceError(409, "NO_ERP", "Keine weclapp-Verbindung eingerichtet.");
  if (!erp.credit_notes_enabled) throw new ServiceError(409, "REFUNDS_OFF", "Erstattungen in weclapp sind nicht freigeschaltet. Der Inhaber schaltet sie in den Einstellungen bei weclapp ein.");
  const p = await orderProviderFor(ctx, ctx.db, erp);
  if (!p.cancelOrderWithoutInvoice || !p.cancelCheck) throw new ServiceError(409, "NOT_SUPPORTED", "Diese Warenwirtschaft kann keine Aufträge stornieren.");
  return p as OrderProvider & Canceller;
}

/** The case's order, read fresh but lean: only what a cancellation depends on. */
async function freshCheck(ctx: AppContext, ws: string, conversationId: string, p: OrderProvider & Canceller): Promise<OrderCancelCheck> {
  const link = await one<{ status: string; snapshot: OrderRecord | null }>(ctx.db, "SELECT status, snapshot FROM order_links WHERE workspace_id = $1 AND conversation_id = $2 AND is_current", [ws, conversationId]);
  if (!link || link.status !== "unique" || !link.snapshot) throw new ServiceError(409, "ORDER_NOT_UNIQUE", "Es ist keine Bestellung eindeutig zugeordnet. Bitte erst rechts unter „Bestellung in weclapp“ zuordnen.");
  try {
    return await p.cancelCheck(link.snapshot.id);
  } catch (error) {
    if (error instanceof HttpError && error.status === 404) throw new ServiceError(409, "ORDER_NOT_UNIQUE", "Die zugeordnete Bestellung ist in weclapp nicht mehr zu finden.");
    throw new ServiceError(502, "ERP_ERROR", `weclapp antwortet gerade nicht: ${(error as Error).message}. Bitte gleich noch einmal versuchen.`);
  }
}

export interface OrderCancelView {
  orderId: string;
  orderNumber?: string;
  orderNumberAtCustomer?: string;
  status?: string;
  grossAmount?: number;
  currency?: string;
  shipments: Array<{ id: string; number?: string; status?: string }>;
  /** Why it cannot be cancelled; undefined when it can. */
  blocked?: string;
}

/** Why an order cannot be cancelled from the case, or undefined. Pure, for UI and server. */
export function cancelBlocker(order: OrderCancelCheck): string | undefined {
  if (order.invoiceNumbers.length || order.invoiced) return `Zu diesem Auftrag gibt es eine Rechnung${order.invoiceNumbers.length ? ` (${order.invoiceNumbers.join(", ")})` : ""}. Bitte eine Gutschrift anlegen statt zu stornieren.`;
  if (order.status && FINAL.has(order.status)) return `Der Auftrag ist in weclapp schon ${order.status === "CANCELLED" ? "storniert" : "abgeschlossen"}.`;
  const gone = order.shipments.filter((s) => SHIPPED.has(s.status ?? ""));
  if (gone.length) return `Lieferung ${gone.map((s) => s.number ?? s.id).join(", ")} ist laut weclapp schon versendet. Bitte über Retoure und Gutschrift.`;
  return undefined;
}

/** Reads the order fresh and says whether it can be cancelled. Changes nothing. */
export async function lookupOrderCancel(ctx: AppContext, actor: Actor, conversationId: string): Promise<OrderCancelView> {
  humanOnly(actor);
  await assertCase(ctx.db, actor.workspaceId, conversationId);
  const p = await provider(ctx, actor.workspaceId);
  const order = await freshCheck(ctx, actor.workspaceId, conversationId, p);
  return { orderId: order.orderId, orderNumber: order.orderNumber, status: order.status, grossAmount: order.grossAmount, shipments: [...order.shipments], blocked: cancelBlocker(order) };
}

export interface CancelOrderResult {
  id: string;
  state: "cancelled" | "needs_review" | "uncertain" | "failed";
  orderNumber?: string;
  orderStatus?: string;
  shipments: OrderCancelResult["shipments"];
  error?: string;
}

/** Cancels the order and its open shipments in weclapp. Needs confirm=true and the confirmed order id. */
export async function cancelCaseOrder(ctx: AppContext, actor: Actor, conversationId: string, input: { confirm: boolean; orderId: string }): Promise<CancelOrderResult> {
  humanOnly(actor);
  if (input.confirm !== true) throw new ServiceError(400, "CONFIRM_REQUIRED", "Bitte das Stornieren im Dialog bestätigen.");
  await assertCase(ctx.db, actor.workspaceId, conversationId);
  const p = await provider(ctx, actor.workspaceId);
  const order = await freshCheck(ctx, actor.workspaceId, conversationId, p);
  if (order.orderId !== input.orderId) throw new ServiceError(409, "ORDER_CHANGED", "Dem Fall ist inzwischen ein anderer Auftrag zugeordnet. Bitte neu prüfen.");
  return runCancel(ctx, actor, conversationId, p, order);
}

/**
 * The owner's automation "Storno vor Versand" (services/auto-actions.ts): the same
 * checks and the same reservation as the click, read fresh from weclapp, only
 * without the dialog. Throws a ServiceError when the order cannot be cancelled; the
 * caller hands the case to a person then.
 */
export async function autoCancelCaseOrder(ctx: AppContext, workspaceId: string, conversationId: string): Promise<CancelOrderResult> {
  const worker: Actor = { type: "worker", workspaceId };
  await assertCase(ctx.db, workspaceId, conversationId);
  const p = await provider(ctx, workspaceId);
  const order = await freshCheck(ctx, workspaceId, conversationId, p);
  return runCancel(ctx, worker, conversationId, p, order);
}

async function runCancel(ctx: AppContext, actor: Actor, conversationId: string, p: OrderProvider & Canceller, order: OrderCancelCheck): Promise<CancelOrderResult> {
  const blocked = cancelBlocker(order);
  if (blocked) throw new ServiceError(409, "NOT_CANCELLABLE", blocked);
  const requestedBy = actor.type === "user" ? actor.userId : null;

  const id = await withTx(ctx.db, async (tx) => {
    await tx.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`cancel:${actor.workspaceId}:${order.orderId}`]);
    await tx.query(
      "UPDATE erp_order_cancellations SET state = 'uncertain', error = 'Keine Antwort erhalten (Abbruch).', finished_at = now() WHERE workspace_id = $1 AND order_id = $2 AND state = 'pending' AND created_at < $3",
      [actor.workspaceId, order.orderId, new Date(ctx.now().getTime() - PENDING_STALE_MS)],
    );
    const open = await one<{ state: string }>(tx, "SELECT state FROM erp_order_cancellations WHERE workspace_id = $1 AND order_id = $2 AND state IN ('pending','uncertain','cancelled')", [actor.workspaceId, order.orderId]);
    if (open?.state === "uncertain") throw new ServiceError(409, "UNCERTAIN", "Ein früheres Stornieren dieses Auftrags ist unklar. Bitte zuerst in weclapp nachsehen und es im Fall als geprüft markieren.");
    if (open?.state === "pending") throw new ServiceError(409, "IN_PROGRESS", "Dieser Auftrag wird gerade schon storniert.");
    if (open) throw new ServiceError(409, "ALREADY_CANCELLED", "Dieser Auftrag wurde aus SupportX schon storniert.");
    const res = await tx.query<{ id: string }>(
      `INSERT INTO erp_order_cancellations (workspace_id, conversation_id, order_id, order_number, state, requested_by, automatic) VALUES ($1, $2, $3, $4, 'pending', $5, $6) RETURNING id`,
      [actor.workspaceId, conversationId, order.orderId, order.orderNumber ?? null, requestedBy, requestedBy === null],
    );
    return res.rows[0]!.id;
  });

  let result: CancelOrderResult;
  try {
    const r = await p.cancelOrderWithoutInvoice(order.orderId);
    const ok = r.orderStatus === "CANCELLED" && r.shipments.every((s) => s.after === "CANCELLED");
    result = {
      id, state: ok ? "cancelled" : "needs_review", orderNumber: r.orderNumber ?? order.orderNumber, orderStatus: r.orderStatus, shipments: r.shipments,
      error: ok ? undefined : `weclapp meldet Auftrag ${r.orderStatus ?? "ohne Status"}${r.shipments.filter((s) => s.after !== "CANCELLED").map((s) => `, Lieferung ${s.number ?? s.id} ${s.after ?? "ohne Status"}`).join("")}. Bitte in weclapp prüfen.`,
    };
  } catch (e) {
    const uncertain = e instanceof HttpError && e.uncertain;
    result = { id, state: uncertain ? "uncertain" : "failed", orderNumber: order.orderNumber, shipments: [], error: (e as Error).message };
  }
  await finish(ctx, actor, conversationId, result);
  return result;
}

async function finish(ctx: AppContext, actor: Actor, conversationId: string, r: CancelOrderResult): Promise<void> {
  await withTx(ctx.db, async (tx) => {
    await tx.query(
      "UPDATE erp_order_cancellations SET state = $3, order_status = $4, shipments = $5, error = $6, finished_at = now() WHERE workspace_id = $1 AND id = $2",
      [actor.workspaceId, r.id, r.state, r.orderStatus ?? null, JSON.stringify(r.shipments), r.error ?? null],
    );
    if (r.state === "cancelled" || r.state === "needs_review") {
      // On the refund list: the money goes back through the marketplace; ticking "done" stays with the person.
      const note = `${r.orderNumber ? `Auftrag ${r.orderNumber}` : "Auftrag"} in weclapp storniert (keine Rechnung)${actor.type === "user" ? "" : ", automatisch"}`;
      await tx.query(
        `INSERT INTO refund_entries (workspace_id, conversation_id, added_manually, note, created_by) VALUES ($1, $2, true, $3, $4)
         ON CONFLICT (workspace_id, conversation_id) DO UPDATE SET note = CASE WHEN coalesce(refund_entries.note, '') = '' THEN EXCLUDED.note ELSE refund_entries.note END, removed_at = NULL, updated_at = now()`,
        [actor.workspaceId, conversationId, note, actor.type === "user" ? actor.userId : null],
      );
    }
    await audit(tx, actor, `erp.order_cancel_${r.state}`, "conversation", conversationId, { cancelRequestId: r.id, orderNumber: r.orderNumber, orderStatus: r.orderStatus });
  });
}

/** An unclear request: the person looked in weclapp. "cancelled" records it, "not_cancelled" releases the order. */
export async function settleUncertainOrderCancel(ctx: AppContext, actor: Actor, conversationId: string, id: string, input: { confirm: boolean; outcome: "cancelled" | "not_cancelled" }): Promise<void> {
  humanOnly(actor);
  if (input.confirm !== true) throw new ServiceError(400, "CONFIRM_REQUIRED", "Bitte bestätigen, dass du in weclapp nachgesehen hast.");
  await assertCase(ctx.db, actor.workspaceId, conversationId);
  const res = await ctx.db.query(
    "UPDATE erp_order_cancellations SET state = $4, error = coalesce(error, '') || $5, finished_at = now() WHERE workspace_id = $1 AND id = $2 AND conversation_id = $3 AND state = 'uncertain'",
    [actor.workspaceId, id, conversationId, input.outcome === "cancelled" ? "cancelled" : "dismissed", input.outcome === "cancelled" ? " In weclapp storniert." : " In weclapp geprüft: nicht storniert."],
  );
  if (!res.rowCount) throw new ServiceError(409, "NOT_UNCERTAIN", "Dieses Stornieren ist nicht (mehr) unklar.");
  await audit(ctx.db, actor, input.outcome === "cancelled" ? "erp.order_cancel_confirmed_manually" : "erp.order_cancel_dismissed", "conversation", conversationId, { cancelRequestId: id });
}

export async function listCaseOrderCancels(q: Queryable, ws: string, conversationId: string) {
  return many(
    q,
    `SELECT c.id, c.order_id, c.order_number, c.state, c.order_status, c.shipments, c.error, c.created_at, coalesce(u.display_name, CASE WHEN c.automatic THEN 'Automatik' END) AS requested_by, c.automatic
       FROM erp_order_cancellations c LEFT JOIN users u ON u.id = c.requested_by WHERE c.workspace_id = $1 AND c.conversation_id = $2 ORDER BY c.created_at`,
    [ws, conversationId],
  );
}
