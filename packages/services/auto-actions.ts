import { AMAZON_ORDER_ID, formatCents } from "../core/amazon-refund.ts";
import {
  ACTION_AUTOMATIONS, ACTION_MODES, asksToCancel, AUTO_REFUND_DEFAULT_LIMIT_CENTS, AUTO_REFUND_PER_DAY, AUTO_REFUND_TOPICS, parseLimitEuros,
  type ActionMode, type CancelSetting, type RefundSetting,
} from "../core/auto-actions.ts";
import { detectRisks, newestEmailText } from "../core/classify.ts";
import type { CaseRisk, OrderRecord } from "../core/contracts.ts";
import type { DraftIssue } from "../core/draft-check.ts";
import { many, one, withTx } from "../storage/db.ts";
import { autoAmazonRefund } from "./amazon-refunds.ts";
import { audit } from "./audit.ts";
import { requireRole, ServiceError, type Actor, type AppContext } from "./context.ts";
import { autoCancelCaseOrder } from "./order-cancel.ts";
import { approveByRule, queueReply, refundReplyDraft, sendBlockers } from "./replies.ts";

/**
 * Automations that act (owner's switch per workspace, off by default, only for
 * customer messages that arrive after switching on):
 *
 * - "Storno vor Versand": the customer asks to cancel, the order is uniquely
 *   matched and weclapp shows no invoice and no shipped delivery → the order and
 *   its open deliveries are cancelled in weclapp (same path as the click
 *   "Storno in weclapp", needs "Erstattungen aus dem Fall" switched on at weclapp).
 * - "Erstattung unter Betragsgrenze": damage or wrong item (topics chosen by the
 *   owner), an Amazon order with refunds switched on, nothing refunded before and
 *   the order at most the limit → refunded in full at Amazon (same path as the
 *   click "Bei Amazon erstatten"). Amazon is the only marketplace where SupportX
 *   moves money itself; other platforms stay with the person.
 *
 * Never automatic: health, legal or abusive messages, disputed deliveries, unclear
 * identity, an order that is not uniquely matched, a customer with an automatic
 * refund in the last 90 days, more than AUTO_REFUND_PER_DAY refunds a day. Then the
 * case says why and waits for a person. With "act_send" the fixed reply goes out
 * only when every send check passes, like the parcel-status automation.
 */

type Settings = { cancel_before_shipping?: CancelSetting; refund_under_limit?: RefundSetting };

const HAND_OVER: ReadonlyArray<CaseRisk> = ["health", "legal", "abusive", "delivery_disputed", "identity_uncertain"];
const RISK_DE: Partial<Record<CaseRisk, string>> = {
  health: "Gesundheitsthema",
  legal: "rechtliches Thema",
  abusive: "beleidigender Ton",
  delivery_disputed: "Zustellung bestritten",
  identity_uncertain: "Absender unklar",
};
const AUTO_RULE = { cancel: "cancel-v1", refund: "refund-v1" } as const;

export async function loadActionSettings(ctx: AppContext, workspaceId: string): Promise<Settings> {
  const row = await one<{ automations: Settings }>(ctx.db, "SELECT automations FROM workspaces WHERE id = $1", [workspaceId]);
  return row?.automations ?? {};
}

/** The owner switches an acting automation. Switching on starts from now: older mail is never acted on. */
export async function setActionAutomation(ctx: AppContext, actor: Actor, input: { automation: string; mode: string; limitEuros?: string | number; topics?: string[] }): Promise<void> {
  requireRole(actor, ["owner"]);
  if (actor.type !== "user") throw new ServiceError(403, "FORBIDDEN", "Nur ein Mensch schaltet Automatiken ein.");
  if (!(ACTION_AUTOMATIONS as readonly string[]).includes(input.automation)) throw new ServiceError(400, "INVALID", "Unbekannte Automatik.");
  if (!(ACTION_MODES as readonly string[]).includes(input.mode)) throw new ServiceError(400, "INVALID", "Ungültige Einstellung.");
  const mode = input.mode as ActionMode;
  await withTx(ctx.db, async (tx) => {
    const row = await one<{ automations: Settings }>(tx, "SELECT automations FROM workspaces WHERE id = $1 FOR UPDATE", [actor.workspaceId]);
    const current = row?.automations[input.automation as keyof Settings];
    const since = mode === "off" ? null : current && current.mode !== "off" && current.since ? current.since : new Date().toISOString();
    let value: CancelSetting | RefundSetting = { mode, since };
    if (input.automation === "refund_under_limit") {
      const prev = current as RefundSetting | undefined;
      const limitCents = input.limitEuros === undefined ? prev?.limitCents ?? AUTO_REFUND_DEFAULT_LIMIT_CENTS : parseLimitEuros(input.limitEuros);
      if (limitCents === null) throw new ServiceError(400, "INVALID", `Bitte eine Betragsgrenze zwischen 0,01 € und ${formatCents(20_000, "EUR")} eingeben.`);
      const topics = input.topics === undefined ? prev?.topics ?? [...AUTO_REFUND_TOPICS] : input.topics.filter((t): t is RefundSetting["topics"][number] => (AUTO_REFUND_TOPICS as readonly string[]).includes(t));
      if (mode !== "off" && topics.length === 0) throw new ServiceError(400, "INVALID", "Bitte mindestens ein Anliegen wählen (Beschädigt oder Falscher Artikel).");
      value = { mode, since, limitCents, topics: [...new Set(topics)] };
    }
    await tx.query("UPDATE workspaces SET automations = automations || jsonb_build_object($2::text, $3::jsonb) WHERE id = $1", [actor.workspaceId, input.automation, JSON.stringify(value)]);
    await audit(tx, actor, "workspace.automation", "workspace", actor.workspaceId, { automation: input.automation, ...value });
  });
}

interface CaseRow {
  category: string;
  status: string;
  topic: string | null;
  order_match_status: string;
  source_platform: string;
  customer_address: string | null;
  order_references: Array<{ value?: string; kind?: string }> | null;
  outcome: string | null;
  latest_inbound_message_id: string | null;
}

/** The case and its newest customer message, when an automation switched on at `since` may act on it. */
async function eligibleCase(ctx: AppContext, ws: string, conversationId: string, since: string): Promise<{ conv: CaseRow; text: string } | null> {
  const conv = await one<CaseRow>(
    ctx.db,
    "SELECT category, status, topic, order_match_status, source_platform, customer_address, order_references, outcome, latest_inbound_message_id FROM conversations WHERE workspace_id = $1 AND id = $2",
    [ws, conversationId],
  );
  if (!conv?.latest_inbound_message_id || conv.category !== "support" || conv.status === "closed") return null;
  const msg = await one<{ body_text: string; subject: string; kind: string; received_at: Date }>(ctx.db, "SELECT body_text, subject, kind, received_at FROM messages WHERE workspace_id = $1 AND id = $2", [ws, conv.latest_inbound_message_id]);
  if (!msg || msg.kind !== "customer" || msg.received_at < new Date(since)) return null;
  return { conv, text: `${msg.subject}\n${newestEmailText(msg.body_text)}` };
}

const note = (ctx: AppContext, ws: string, conversationId: string, text: string | null) =>
  ctx.db.query("UPDATE conversations SET last_error = $3 WHERE workspace_id = $1 AND id = $2", [ws, conversationId, text]);

function blockingRisks(text: string): string[] {
  return detectRisks(text).filter((r) => HAND_OVER.includes(r)).map((r) => RISK_DE[r] ?? r);
}

/**
 * The fixed reply after the action. With act_send it goes out when nothing needs a
 * person; otherwise it waits in the case. Returns "sent" or "drafted".
 */
async function replyAfter(ctx: AppContext, ws: string, conversationId: string, kind: "cancel" | "refund", mode: ActionMode, done: string): Promise<"sent" | "drafted"> {
  const worker: Actor = { type: "worker", workspaceId: ws };
  const { draftId } = await refundReplyDraft(ctx, worker, conversationId, kind);
  await audit(ctx.db, worker, "draft.auto_action", "draft", draftId, { automation: kind, mode });
  if (mode !== "act_send") {
    await note(ctx, ws, conversationId, `${done} Die Antwort liegt fertig im Fall, bitte prüfen und senden.`);
    return "drafted";
  }
  const draft = await one<{ issues: DraftIssue[] }>(ctx.db, "SELECT issues FROM drafts WHERE workspace_id = $1 AND id = $2", [ws, draftId]);
  // "storniert" in the cancel reply is backed by weclapp's confirmed answer just now.
  const backed: DraftIssue["code"][] = kind === "cancel" ? ["COMPLETED_ACTION_CLAIM"] : [];
  const reasons = (draft?.issues ?? []).filter((i) => !(i.severity === "warn" && backed.includes(i.code))).map((i) => i.message);
  if (reasons.length === 0) {
    const blockers = await sendBlockers(ctx, ctx.db, ws, conversationId);
    if (!blockers.allowed) reasons.push(...blockers.blockers);
  }
  if (reasons.length > 0) {
    await note(ctx, ws, conversationId, `${done} Die Antwort wurde nicht automatisch gesendet: ${reasons.join("; ")}. Bitte prüfen und selbst senden.`);
    return "drafted";
  }
  const approvalId = await approveByRule(ctx, ws, draftId, AUTO_RULE[kind], { backedWarnings: backed });
  await queueReply(ctx, worker, approvalId);
  await markAutoResolved(ctx, ws, conversationId, kind);
  await note(ctx, ws, conversationId, null);
  return "sent";
}

/** The case counts as solved without a person (report "automatisch gelöst"), until a person answers it. */
export async function markAutoResolved(ctx: AppContext, ws: string, conversationId: string, by: "parcel_status" | "invoice" | "cancel" | "refund"): Promise<void> {
  await ctx.db.query("UPDATE conversations SET auto_resolved_at = now(), auto_resolved_by = $3 WHERE workspace_id = $1 AND id = $2", [ws, conversationId, by]);
}

export type ActionOutcome = "off" | "skipped" | "handed_over" | "done" | "sent";

/** "Storno vor Versand" for one case (called by the worker after matching). */
export async function autoCancelBeforeShipping(ctx: AppContext, ws: string, conversationId: string): Promise<ActionOutcome> {
  const setting = (await loadActionSettings(ctx, ws)).cancel_before_shipping;
  if (!setting || setting.mode === "off" || !setting.since) return "off";
  const found = await eligibleCase(ctx, ws, conversationId, setting.since);
  if (!found || !asksToCancel(found.text)) return "skipped";
  const { conv, text } = found;
  // Once per case: a cancellation from SupportX (any state) or a cancel reply for this message ends it.
  if (await one(ctx.db, "SELECT 1 FROM erp_order_cancellations WHERE workspace_id = $1 AND conversation_id = $2", [ws, conversationId])) return "skipped";
  if (await one(ctx.db, "SELECT 1 FROM drafts WHERE workspace_id = $1 AND conversation_id = $2 AND inbound_message_id = $3 AND decision = 'cancel'", [ws, conversationId, conv.latest_inbound_message_id])) return "skipped";

  const handOver = async (why: string) => {
    await note(ctx, ws, conversationId, `Storno-Wunsch erkannt, nicht automatisch storniert: ${why}. Bitte selbst prüfen.`);
    await audit(ctx.db, { type: "worker", workspaceId: ws }, "auto.cancel_handed_over", "conversation", conversationId, { why });
    return "handed_over" as const;
  };
  const risks = blockingRisks(text);
  if (risks.length) return handOver(`die Nachricht enthält ein heikles Thema (${risks.join(", ")})`);
  if (conv.order_match_status !== "unique") return handOver("die Bestellung ist nicht eindeutig zugeordnet");

  let result;
  try {
    result = await autoCancelCaseOrder(ctx, ws, conversationId);
  } catch (error) {
    if (!(error instanceof ServiceError)) throw error;
    return handOver(error.message.replace(/\.$/, ""));
  }
  if (result.state !== "cancelled") {
    await note(ctx, ws, conversationId, `Storno-Wunsch automatisch an weclapp gegeben, Ergebnis unklar: ${result.error ?? result.state}. Bitte in weclapp prüfen.`);
    return "handed_over";
  }
  if (!conv.outcome) {
    await ctx.db.query("UPDATE conversations SET outcome = 'other', outcome_note = $3, outcome_at = now(), outcome_by = NULL WHERE workspace_id = $1 AND id = $2 AND outcome IS NULL", [ws, conversationId, `Automatisch storniert vor Versand${result.orderNumber ? ` (Auftrag ${result.orderNumber})` : ""}`]);
  }
  const outcome = await replyAfter(ctx, ws, conversationId, "cancel", setting.mode, `Automatisch storniert${result.orderNumber ? `: Auftrag ${result.orderNumber}` : ""} in weclapp.`);
  return outcome === "sent" ? "sent" : "done";
}

/** The Amazon order id of the case: from the matched weclapp order, else the one the customer's mail names. */
async function amazonOrderIdOf(ctx: AppContext, ws: string, conversationId: string, conv: CaseRow): Promise<string | null> {
  const link = await one<{ snapshot: OrderRecord | null }>(ctx.db, "SELECT snapshot FROM order_links WHERE workspace_id = $1 AND conversation_id = $2 AND is_current AND status = 'unique'", [ws, conversationId]);
  const fromErp = [link?.snapshot?.orderNumberAtCustomer, link?.snapshot?.orderNumber].find((v) => v && AMAZON_ORDER_ID.test(v));
  if (fromErp) return fromErp;
  const named = [...new Set((conv.order_references ?? []).filter((r) => r.kind === "amazon_order_id" && r.value && AMAZON_ORDER_ID.test(r.value)).map((r) => r.value!))];
  return named.length === 1 ? named[0]! : null;
}

/** "Erstattung unter Betragsgrenze" for one case (called by the worker after matching and sorting). */
export async function autoRefundUnderLimit(ctx: AppContext, ws: string, conversationId: string): Promise<ActionOutcome> {
  const setting = (await loadActionSettings(ctx, ws)).refund_under_limit;
  if (!setting || setting.mode === "off" || !setting.since) return "off";
  const found = await eligibleCase(ctx, ws, conversationId, setting.since);
  if (!found || !found.conv.topic || !(setting.topics as readonly string[]).includes(found.conv.topic)) return "skipped";
  const { conv, text } = found;
  if (await one(ctx.db, "SELECT 1 FROM marketplace_refunds WHERE workspace_id = $1 AND conversation_id = $2", [ws, conversationId])) return "skipped";
  if (conv.outcome) return "skipped";

  const handOver = async (why: string) => {
    await note(ctx, ws, conversationId, `Automatische Erstattung nicht ausgeführt: ${why}. Bitte selbst entscheiden.`);
    await audit(ctx.db, { type: "worker", workspaceId: ws }, "auto.refund_handed_over", "conversation", conversationId, { why });
    return "handed_over" as const;
  };
  if (conv.source_platform !== "amazon") return "skipped"; // only Amazon refunds can be made from SupportX
  const risks = blockingRisks(text);
  if (risks.length) return handOver(`die Nachricht enthält ein heikles Thema (${risks.join(", ")})`);
  if (conv.order_match_status !== "unique") return handOver("die Bestellung ist nicht eindeutig zugeordnet");
  const orderId = await amazonOrderIdOf(ctx, ws, conversationId, conv);
  if (!orderId) return handOver("keine eindeutige Amazon-Bestellnummer im Fall");
  const today = await one<{ n: number }>(ctx.db, "SELECT count(*)::int AS n FROM marketplace_refunds WHERE workspace_id = $1 AND automatic AND created_at > now() - interval '1 day'", [ws]);
  if ((today?.n ?? 0) >= AUTO_REFUND_PER_DAY) return handOver(`heute gab es schon ${AUTO_REFUND_PER_DAY} automatische Erstattungen`);

  let result;
  try {
    result = await autoAmazonRefund(ctx, ws, conversationId, { orderId, limitCents: setting.limitCents, reason: conv.topic === "wrong_item" ? "DifferentItem" : "GeneralAdjustment", customerAddress: conv.customer_address });
  } catch (error) {
    if (!(error instanceof ServiceError)) throw error;
    return handOver(error.message.replace(/\.$/, ""));
  }
  if (result.state !== "submitted") {
    await note(ctx, ws, conversationId, `Automatische Erstattung bei Amazon ${result.state === "uncertain" ? "unklar" : "fehlgeschlagen"}: ${result.error ?? result.state}. Bitte in Seller Central prüfen.`);
    return "handed_over";
  }
  const amount = formatCents(result.totalCents, result.currency);
  await withTx(ctx.db, async (tx) => {
    await tx.query("UPDATE conversations SET outcome = 'refund', outcome_note = $3, outcome_at = now(), outcome_by = NULL WHERE workspace_id = $1 AND id = $2 AND outcome IS NULL", [ws, conversationId, `Automatisch bei Amazon erstattet: ${amount} (Grenze ${formatCents(setting.limitCents, result.currency)})`]);
    await tx.query(
      `INSERT INTO refund_entries (workspace_id, conversation_id, added_manually, amount_cents, currency, note) VALUES ($1, $2, true, $3, $4, $5)
       ON CONFLICT (workspace_id, conversation_id) DO UPDATE SET removed_at = NULL, amount_cents = coalesce(refund_entries.amount_cents, EXCLUDED.amount_cents), currency = coalesce(refund_entries.currency, EXCLUDED.currency), note = coalesce(refund_entries.note, EXCLUDED.note), updated_at = now()`,
      [ws, conversationId, result.totalCents, result.currency, `Automatisch bei Amazon erstattet (${amount}).`],
    );
  });
  const outcome = await replyAfter(ctx, ws, conversationId, "refund", setting.mode, `Automatisch bei Amazon erstattet: ${amount}.`);
  return outcome === "sent" ? "sent" : "done";
}

/** For the settings view and tests: how often the automations acted in the last days. */
export async function actionCounts(ctx: AppContext, ws: string, days = 30): Promise<{ cancelled: number; refunded: number }> {
  const since = new Date(ctx.now().getTime() - days * 86_400_000);
  const [c, r] = await Promise.all([
    many(ctx.db, "SELECT 1 FROM erp_order_cancellations WHERE workspace_id = $1 AND automatic AND state = 'cancelled' AND created_at >= $2", [ws, since]),
    many(ctx.db, "SELECT 1 FROM marketplace_refunds WHERE workspace_id = $1 AND automatic AND state IN ('submitted','accepted') AND created_at >= $2", [ws, since]),
  ]);
  return { cancelled: c.length, refunded: r.length };
}
