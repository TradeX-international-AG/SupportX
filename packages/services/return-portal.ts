import { createHash, randomBytes } from "node:crypto";
import type { CallerCheckData, OrderRecord } from "../core/contracts.ts";
import { callerMatches, maskEmail, normalizeOrderNumber } from "../core/phone.ts";
import {
  CHECK_TOKEN_MINUTES, checkSelection, cleanComment, MAX_FAILED_CHECKS_PER_CLIENT_HOUR, MAX_FAILED_CHECKS_PER_WORKSPACE_HOUR,
  portalLines, returnCaseText, returnWindow, type ChosenItem,
} from "../core/return-portal.ts";
import type { PortalLine, ReturnWindow } from "../core/return-portal-texts.ts";
import { many, one, withTx, type Queryable } from "../storage/db.ts";
import { audit } from "./audit.ts";
import { loadErpConnection, orderProviderFor } from "./connections.ts";
import { requireRole, ServiceError, type Actor, type AppContext } from "./context.ts";
import { ALL_ORDERS, enrichConversation } from "./matching.ts";
import { orderNumberVariants } from "./phone.ts";
import { pluginEnabled } from "./plugins.ts";

/**
 * Plugin "Rückgabeportal" (#764F). A public page per workspace where customers register
 * a return or an exchange of the same article:
 *
 *  1. Order number plus postal code or last name must match the ERP (same check as the
 *     phone hotline). Unknown order and wrong answer get the same reply; misses are
 *     counted per client and per workspace and stop further tries for an hour.
 *  2. The customer picks lines, quantity, reason and wish. For an exchange SupportX
 *     reads the order again and compares with the ERP stock (no reservation).
 *  3. The registration becomes a case in the workspace's mailbox. The customer gets
 *     no mail from here; nothing is refunded, replaced or labelled automatically.
 *
 * The page address carries a random key, not the workspace id. Switching the plugin
 * off makes the page answer "not found" at once.
 */

export const PORTAL_PLUGIN = "return_portal";
export const PORTAL_PATH = "/rueckgabe/";

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const KEY = /^[A-Za-z0-9_-]{16,64}$/;
const TOKEN = /^sxr_[A-Za-z0-9_-]{20,64}$/;

const NO_MATCH = "Wir finden keine Bestellung mit diesen Angaben. Bitte prüfen Sie die Bestellnummer und geben Sie die Postleitzahl oder den Nachnamen aus der Bestellung ein.";
const TOO_MANY = "Zu viele Versuche. Bitte versuchen Sie es in einer Stunde noch einmal oder schreiben Sie uns eine E-Mail mit Ihrer Bestellnummer.";
const NO_ERP = "Die Bestelldaten sind gerade nicht erreichbar. Bitte versuchen Sie es später noch einmal.";

interface PortalRow {
  workspace_id: string;
  public_key: string;
  shop_name: string;
  intro_text: string;
  return_days: number;
  allow_exchange: boolean;
}

async function loadPortal(q: Queryable, workspaceId: string): Promise<PortalRow | null> {
  return one<PortalRow>(q, "SELECT * FROM return_portals WHERE workspace_id = $1", [workspaceId]);
}

/** The portal behind a public key, only while the plugin is on. */
async function portalForKey(ctx: AppContext, key: string): Promise<PortalRow | null> {
  if (!KEY.test(key)) return null;
  const row = await one<PortalRow>(ctx.db, "SELECT * FROM return_portals WHERE public_key = $1", [key]);
  if (!row || !(await pluginEnabled(ctx.db, row.workspace_id, PORTAL_PLUGIN))) return null;
  return row;
}

/** Cases live in the workspace's first Microsoft mailbox; answers go out from there as a new mail. */
async function mailboxConnection(q: Queryable, workspaceId: string): Promise<{ id: string; display_name: string } | null> {
  return one(q, "SELECT id, display_name FROM channel_connections WHERE workspace_id = $1 AND kind IN ('microsoft_graph', 'imap_mail') ORDER BY paused, (kind <> 'microsoft_graph'), created_at LIMIT 1", [workspaceId]);
}

const portalUrl = (ctx: AppContext, key: string) => `${ctx.config.PUBLIC_BASE_URL.replace(/\/+$/, "")}${PORTAL_PATH}${key}`;
const newKey = () => randomBytes(18).toString("base64url");

// ---------------------------------------------------------------------------
// Settings (owner)

export async function getReturnPortalSettings(ctx: AppContext, actor: Actor) {
  requireRole(actor, ["owner"]);
  const ws = actor.workspaceId;
  const [row, enabled, mailbox, erp] = await Promise.all([loadPortal(ctx.db, ws), pluginEnabled(ctx.db, ws, PORTAL_PLUGIN), mailboxConnection(ctx.db, ws), loadErpConnection(ctx.db, ws)]);
  const route = mailbox
    ? await one(ctx.db, "SELECT 1 FROM reply_route_verifications WHERE workspace_id = $1 AND connection_id = $2 AND source_platform = 'portal' AND revoked_at IS NULL", [ws, mailbox.id])
    : null;
  const recent = await many<{ id: string; order_number: string; items: Array<{ quantity: number; wish: string }>; conversation_id: string | null; inside_window: boolean | null; created_at: Date }>(
    ctx.db,
    "SELECT id, order_number, items, conversation_id, inside_window, created_at FROM return_requests WHERE workspace_id = $1 ORDER BY created_at DESC LIMIT 10",
    [ws],
  );
  return {
    enabled,
    configured: !!row,
    url: row ? portalUrl(ctx, row.public_key) : null,
    shopName: row?.shop_name ?? "",
    introText: row?.intro_text ?? "",
    returnDays: row?.return_days ?? 30,
    allowExchange: row?.allow_exchange ?? true,
    erp: erp?.provider ?? null,
    mailbox: mailbox?.display_name ?? null,
    mailboxConnectionId: mailbox?.id ?? null,
    routeVerified: !!route,
    requests: recent.map((r) => ({
      id: r.id, orderNumber: r.order_number, conversationId: r.conversation_id, insideWindow: r.inside_window, at: r.created_at,
      pieces: r.items.reduce((n, i) => n + i.quantity, 0), exchange: r.items.some((i) => i.wish === "exchange"),
    })),
  };
}

export interface PortalSettingsInput {
  shopName?: string;
  introText?: string;
  returnDays?: number;
  allowExchange?: boolean;
}

export async function saveReturnPortalSettings(ctx: AppContext, actor: Actor, input: PortalSettingsInput): Promise<void> {
  requireRole(actor, ["owner"]);
  const days = input.returnDays;
  if (days !== undefined && (!Number.isInteger(days) || days < 1 || days > 365)) throw new ServiceError(400, "INVALID", "Rückgabefrist: 1 bis 365 Tage.");
  const shop = input.shopName?.trim().slice(0, 120);
  const intro = input.introText?.trim().slice(0, 1000);
  await ctx.db.query(
    `INSERT INTO return_portals (workspace_id, public_key, shop_name, intro_text, return_days, allow_exchange)
     VALUES ($1, $2, coalesce($3, ''), coalesce($4, ''), coalesce($5, 30), coalesce($6, true))
     ON CONFLICT (workspace_id) DO UPDATE SET
       shop_name = coalesce($3, return_portals.shop_name), intro_text = coalesce($4, return_portals.intro_text),
       return_days = coalesce($5, return_portals.return_days), allow_exchange = coalesce($6, return_portals.allow_exchange), updated_at = now()`,
    [actor.workspaceId, newKey(), shop ?? null, intro ?? null, days ?? null, input.allowExchange ?? null],
  );
  await audit(ctx.db, actor, "return_portal.saved", "workspace", actor.workspaceId, { returnDays: days, allowExchange: input.allowExchange });
}

/** New page address; the old one stops working at once. */
export async function rotateReturnPortalKey(ctx: AppContext, actor: Actor): Promise<{ url: string }> {
  requireRole(actor, ["owner"]);
  const key = newKey();
  const row = await one(ctx.db, "UPDATE return_portals SET public_key = $2, updated_at = now() WHERE workspace_id = $1 RETURNING 1", [actor.workspaceId, key]);
  if (!row) throw new ServiceError(404, "NOT_FOUND", "Das Rückgabeportal ist noch nicht eingerichtet.");
  await audit(ctx.db, actor, "return_portal.key_rotated", "workspace", actor.workspaceId);
  return { url: portalUrl(ctx, key) };
}

// ---------------------------------------------------------------------------
// Public page

export interface PortalInfo {
  shopName: string;
  introText: string;
  returnDays: number;
  allowExchange: boolean;
}

export async function publicPortalInfo(ctx: AppContext, key: string): Promise<PortalInfo | null> {
  const row = await portalForKey(ctx, key);
  if (!row) return null;
  const name = row.shop_name || (await one<{ name: string }>(ctx.db, "SELECT name FROM workspaces WHERE id = $1", [row.workspace_id]))?.name || "";
  return { shopName: name, introText: row.intro_text, returnDays: row.return_days, allowExchange: row.allow_exchange };
}

export type PortalCheckAnswer =
  | { ok: true; token: string; orderNumber: string; lines: PortalLine[]; window: ReturnWindow | null; allowExchange: boolean; returnDays: number }
  | { ok: false; message: string };

/** Hash of the client's address and the day: enough to count misses, nothing to identify a person. */
export function clientHash(ip: string, now: Date): string {
  return sha256(`${ip}|${now.toISOString().slice(0, 10)}`);
}

async function provider(ctx: AppContext, ws: string) {
  const erp = await loadErpConnection(ctx.db, ws);
  if (!erp) return null;
  const p = await orderProviderFor(ctx, ctx.db, erp);
  return p.callerCheck ? p : null;
}

/** Step 1: order number + postal code or last name. On success a token for one registration. */
export async function portalCheck(ctx: AppContext, key: string, client: string, input: { orderNumber: string; check: string }): Promise<PortalCheckAnswer | null> {
  const portal = await portalForKey(ctx, key);
  if (!portal) return null;
  const ws = portal.workspace_id;
  const counts = await one<{ client: string; total: string }>(
    ctx.db,
    `SELECT count(*) FILTER (WHERE client_hash = $2) AS client, count(*) AS total
       FROM return_portal_checks WHERE workspace_id = $1 AND NOT ok AND created_at > now() - interval '1 hour'`,
    [ws, client],
  );
  if (Number(counts?.client ?? 0) >= MAX_FAILED_CHECKS_PER_CLIENT_HOUR || Number(counts?.total ?? 0) >= MAX_FAILED_CHECKS_PER_WORKSPACE_HOUR) return { ok: false, message: TOO_MANY };

  const orderNumber = input.orderNumber.trim().slice(0, 60);
  const answer = input.check.trim().slice(0, 100);
  if (normalizeOrderNumber(orderNumber).length < 3 || !answer) return { ok: false, message: NO_MATCH };
  const fail = async (): Promise<PortalCheckAnswer> => {
    await ctx.db.query("INSERT INTO return_portal_checks (workspace_id, client_hash, ok) VALUES ($1, $2, false)", [ws, client]);
    return { ok: false, message: NO_MATCH };
  };

  const p = await provider(ctx, ws);
  if (!p) return { ok: false, message: NO_ERP };
  let found: OrderRecord | null = null;
  for (const value of orderNumberVariants(orderNumber)) {
    const result = await p.findOrders([{ value, kind: "order" }], ALL_ORDERS);
    if (result.status === "error") return { ok: false, message: NO_ERP };
    if (result.status === "ambiguous") return fail();
    if (result.status === "unique") {
      found = result.order;
      break;
    }
  }
  if (!found) return fail();
  let check: CallerCheckData;
  try {
    check = await p.callerCheck!(found.id);
  } catch {
    return { ok: false, message: NO_ERP };
  }
  if (!callerMatches(answer, check)) return fail();

  const token = `sxr_${randomBytes(24).toString("base64url")}`;
  const number = found.orderNumber ?? found.orderNumberAtCustomer ?? found.id;
  await ctx.db.query(
    `INSERT INTO return_portal_checks (workspace_id, client_hash, ok, token_sha256, order_id, order_number, expires_at)
     VALUES ($1, $2, true, $3, $4, $5, $6)`,
    [ws, client, sha256(token), found.id, number, new Date(ctx.now().getTime() + CHECK_TOKEN_MINUTES * 60_000)],
  );
  return { ok: true, token, orderNumber: number, lines: portalLines(found), window: returnWindow(found, portal.return_days, ctx.now()), allowExchange: portal.allow_exchange, returnDays: portal.return_days };
}

export interface PortalSubmitInput {
  token: string;
  items: ChosenItem[];
  comment?: string;
  email?: string;
}

export type PortalSubmitAnswer = { ok: true; reference: string; exchange: Array<{ title: string; state: string }> } | { ok: false; message: string };

const EMAIL = /^[^\s@<>,;"]{1,64}@[^\s@<>,;"]{1,190}\.[A-Za-z]{2,}$/;

/** Step 2: the chosen lines become a case. One registration per successful check. */
export async function portalSubmit(ctx: AppContext, key: string, input: PortalSubmitInput): Promise<PortalSubmitAnswer | null> {
  const portal = await portalForKey(ctx, key);
  if (!portal) return null;
  const ws = portal.workspace_id;
  if (!TOKEN.test(input.token)) return { ok: false, message: "Die Prüfung ist abgelaufen. Bitte geben Sie Ihre Bestellnummer noch einmal ein." };
  const entered = input.email?.trim().slice(0, 254) ?? "";
  if (entered && !EMAIL.test(entered)) return { ok: false, message: "Bitte eine gültige E-Mail-Adresse eingeben." };

  const pending = await one<{ id: string; order_id: string; order_number: string }>(
    ctx.db,
    "SELECT id, order_id, order_number FROM return_portal_checks WHERE workspace_id = $1 AND token_sha256 = $2 AND ok AND used_at IS NULL AND expires_at > $3",
    [ws, sha256(input.token), ctx.now()],
  );
  if (!pending) return { ok: false, message: "Die Prüfung ist abgelaufen oder wurde schon verwendet. Bitte geben Sie Ihre Bestellnummer noch einmal ein." };

  // Read the order again: stock and returned quantities may have changed since step 1.
  const p = await provider(ctx, ws);
  if (!p) return { ok: false, message: NO_ERP };
  const fresh = await p.getOrder(pending.order_id, ALL_ORDERS);
  if (fresh.status !== "unique") return { ok: false, message: NO_ERP };
  const order = fresh.order;
  const selection = checkSelection(order, input.items, { allowExchange: portal.allow_exchange });
  if (!selection.ok) return { ok: false, message: selection.error };
  let check: CallerCheckData;
  try {
    check = await p.callerCheck!(order.id);
  } catch {
    return { ok: false, message: NO_ERP };
  }

  // The answer goes to the address the ERP keeps for the order; a different entered address is only noted.
  const erpMail = check.invoiceEmails.find((e) => EMAIL.test(e)) ?? null;
  const sameAsErp = !!erpMail && !!entered && check.invoiceEmails.some((e) => e.toLowerCase() === entered.toLowerCase());
  const to = sameAsErp ? entered : erpMail ?? (entered || null);
  const contactNote = !to
    ? "Keine E-Mail-Adresse: weder in der Warenwirtschaft hinterlegt noch angegeben. Bitte den Kunden auf anderem Weg kontaktieren."
    : erpMail
      ? entered && !sameAsErp
        ? `Antwort geht an die Adresse aus der Warenwirtschaft (${maskEmail(erpMail)}). Der Kunde hat zusätzlich ${entered} angegeben; diese Adresse ist nicht bestätigt.`
        : `Antwort geht an die Adresse aus der Warenwirtschaft (${maskEmail(erpMail)}).`
      : `In der Warenwirtschaft ist keine E-Mail-Adresse hinterlegt. Der Kunde hat ${entered} angegeben; diese Adresse ist nicht bestätigt.`;
  const window = returnWindow(order, portal.return_days, ctx.now());
  const comment = cleanComment(input.comment);
  const text = returnCaseText({ orderNumber: pending.order_number, items: selection.items, comment, window, returnDays: portal.return_days, contactNote });

  const created = await withTx(ctx.db, async (tx) => {
    const mailbox = await mailboxConnection(tx, ws);
    if (!mailbox) return "no_mailbox" as const;
    const claimed = await one(tx, "UPDATE return_portal_checks SET used_at = now() WHERE id = $1 AND used_at IS NULL RETURNING 1", [pending.id]);
    if (!claimed) return "used" as const;
    const exchange = selection.items.some((i) => i.wish === "exchange");
    const subject = `${exchange ? "Umtausch" : "Rücksendung"} angemeldet · Bestellung ${pending.order_number}`;
    const now = ctx.now();
    const request = (await one<{ id: string }>(
      tx,
      `INSERT INTO return_requests (workspace_id, order_id, order_number, items, comment, contact_email, inside_window)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
      [ws, order.id, pending.order_number, JSON.stringify(selection.items), comment, to, window ? window.inside : null],
    ))!;
    const conv = (await one<{ id: string }>(
      tx,
      `INSERT INTO conversations (workspace_id, connection_id, external_thread_key, source_platform, subject, customer_address, last_message_at, order_references, category, category_source, category_reason)
       VALUES ($1, $2, $3, 'portal', $4, $5, $6, $7, 'support', 'rule', 'Anmeldung über das Rückgabeportal') RETURNING id`,
      [ws, mailbox.id, `portal:${request.id}`, subject, to, now, JSON.stringify([{ kind: "labelled", value: pending.order_number, foundIn: "body" }])],
    ))!;
    const msg = (await one<{ id: string }>(
      tx,
      `INSERT INTO messages (workspace_id, conversation_id, connection_id, external_message_id, direction, kind, from_address, from_name, subject, body_text, received_at)
       VALUES ($1, $2, $3, $4, 'inbound', 'customer', $5, 'Rückgabeportal', $6, $7, $8) RETURNING id`,
      [ws, conv.id, mailbox.id, `portal:${request.id}`, to ?? "", subject, text, now],
    ))!;
    await tx.query("UPDATE conversations SET latest_inbound_message_id = $3 WHERE workspace_id = $1 AND id = $2", [ws, conv.id, msg.id]);
    await tx.query("UPDATE return_requests SET conversation_id = $3 WHERE workspace_id = $1 AND id = $2", [ws, request.id, conv.id]);
    await audit(tx, { type: "worker", workspaceId: ws }, "return_portal.registered", "conversation", conv.id, { order: pending.order_number, pieces: selection.items.reduce((n, i) => n + i.quantity, 0), exchange });
    return { conversationId: conv.id, requestId: request.id };
  });
  if (created === "used") return { ok: false, message: "Diese Anmeldung ist schon eingegangen." };
  if (created === "no_mailbox") return { ok: false, message: "Das Rückgabeportal ist gerade nicht erreichbar. Bitte schreiben Sie uns eine E-Mail mit Ihrer Bestellnummer." };
  await enrichConversation(ctx, ws, created.conversationId).catch(() => undefined);
  return {
    ok: true,
    reference: created.requestId.slice(0, 8).toUpperCase(),
    exchange: selection.items.filter((i) => i.exchange).map((i) => ({ title: i.title, state: i.exchange! })),
  };
}
