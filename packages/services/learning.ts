import type { ReplyExample, SourcePlatform } from "../core/contracts.ts";
import { newestEmailText } from "../core/classify.ts";
import { meaningfullyEdited, redactForExample } from "../core/redact.ts";
import { many, one, type Queryable, type Tx } from "../storage/db.ts";
import { audit } from "./audit.ts";
import { requireRole, type Actor, type AppContext } from "./context.ts";
import { enqueue } from "./jobs.ts";

/** How many earlier replies go into one draft (each costs a few hundred input tokens). */
export const EXAMPLES_PER_DRAFT = 3;
/** Older examples are not used any more: wording and processes change. */
const EXAMPLE_MAX_AGE_DAYS = 365;
/** Pre-drafts are written for customer messages of the last days only, not for old backlogs. */
const PRE_DRAFT_MAX_AGE_DAYS = 14;

/**
 * Open requests whose latest customer message has no reply draft yet: no draft for
 * that message (in any state), no reply seen or queued, no draft job since it arrived,
 * and the order lookup is done. Used right after the order lookup and as a periodic
 * catch-up (first start, worker restarts), so every open case has its draft.
 */
export async function preDraftCandidates(q: Queryable, opts: { workspaceId?: string; conversationId?: string; limit?: number } = {}): Promise<Array<{ id: string; workspace_id: string }>> {
  return many<{ id: string; workspace_id: string }>(
    q,
    `SELECT c.id, c.workspace_id FROM conversations c
       JOIN workspaces w ON w.id = c.workspace_id
       JOIN messages m ON m.workspace_id = c.workspace_id AND m.id = c.latest_inbound_message_id
      WHERE w.pre_draft AND c.category = 'support' AND c.status = 'open' AND c.order_match_status <> 'pending'
        AND ($1::uuid IS NULL OR c.workspace_id = $1) AND ($2::uuid IS NULL OR c.id = $2)
        AND m.received_at > now() - ($3::int * interval '1 day')
        AND NOT EXISTS (SELECT 1 FROM drafts d WHERE d.workspace_id = c.workspace_id AND d.conversation_id = c.id AND d.inbound_message_id = m.id)
        AND NOT EXISTS (SELECT 1 FROM messages o WHERE o.workspace_id = c.workspace_id AND o.conversation_id = c.id AND o.direction = 'outbound' AND o.received_at > m.received_at)
        AND NOT EXISTS (SELECT 1 FROM outbox x WHERE x.workspace_id = c.workspace_id AND x.conversation_id = c.id AND x.in_reply_to_message_id = m.id AND x.state NOT IN ('failed','suppressed'))
        AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.workspace_id = c.workspace_id AND j.type = 'case.draft' AND j.payload->>'conversationId' = c.id::text AND j.created_at >= m.created_at)
      ORDER BY m.received_at DESC
      LIMIT $4`,
    [opts.workspaceId ?? null, opts.conversationId ?? null, PRE_DRAFT_MAX_AGE_DAYS, opts.limit ?? 20],
  );
}

/** Queue the reply draft for open cases that have none. Without a decision: the writer stays neutral. */
export async function queuePreDrafts(ctx: AppContext, opts: { workspaceId?: string; conversationId?: string; limit?: number } = {}): Promise<number> {
  const due = await preDraftCandidates(ctx.db, opts);
  for (const c of due) {
    await enqueue(ctx.db, { workspaceId: c.workspace_id, type: "case.draft", payload: { conversationId: c.id, auto: true }, dedupeKey: `case.draft:${c.id}:auto`, maxAttempts: 3 });
  }
  return due.length;
}

/**
 * Earlier replies of this workspace for the same topic: first the ones with the same
 * decision, team-corrected ones before untouched ones, newest first.
 */
export async function examplesFor(q: Queryable, workspaceId: string, conversationId: string, topic: string | null, decision: string | null): Promise<Array<ReplyExample & { id: string }>> {
  const ws = await one<{ learn_from_replies: boolean }>(q, "SELECT learn_from_replies FROM workspaces WHERE id = $1", [workspaceId]);
  if (!ws?.learn_from_replies) return [];
  const rows = await many<{ id: string; topic: string | null; decision: string | null; customer_text: string; final_text: string; edited: boolean }>(
    q,
    `SELECT id, topic, decision, customer_text, final_text, edited FROM reply_examples
      WHERE workspace_id = $1 AND conversation_id <> $2 AND topic IS NOT DISTINCT FROM $3
        AND created_at > now() - ($5::int * interval '1 day')
      ORDER BY (decision IS NOT DISTINCT FROM $4) DESC, edited DESC, created_at DESC
      LIMIT $6`,
    [workspaceId, conversationId, topic ?? "other", decision, EXAMPLE_MAX_AGE_DAYS, EXAMPLES_PER_DRAFT],
  );
  return rows.map((r) => ({ id: r.id, topic: r.topic, decision: r.decision, customerText: r.customer_text, finalText: r.final_text, edited: r.edited }));
}

interface SentDraft {
  id: string;
  conversation_id: string;
  inbound_message_id: string;
  body: string;
  original_body?: string | null;
  generated_by: string;
  decision?: string | null;
  intent: string;
}

/** Writers whose sent text is worth learning from: Claude, the template and the person's own text. Text blocks are already fixed. */
const LEARN_FROM: ReadonlySet<string> = new Set(["claude", "rules", "person"]);

/**
 * When a person sends a reply, keep it (anonymised) with the topic and decision of the
 * case, and whether the person changed the proposal. Later drafts for similar cases see
 * it as an example. Runs in the send transaction; a send by an automation rule is not kept.
 */
export async function recordReplyExample(tx: Tx, workspaceId: string, draft: SentDraft): Promise<void> {
  if (!LEARN_FROM.has(draft.generated_by)) return;
  // Invoice and refund replies are fixed templates; an unchanged template teaches nothing.
  if (draft.decision === "invoice" || draft.decision === "refund") return;
  if (draft.generated_by === "rules" && !meaningfullyEdited(draft.original_body ?? draft.body, draft.body)) return;
  const ws = await one<{ learn_from_replies: boolean; reply_signature: string }>(tx, "SELECT learn_from_replies, reply_signature FROM workspaces WHERE id = $1", [workspaceId]);
  if (!ws?.learn_from_replies) return;
  const conv = await one<{ topic: string | null; source_platform: SourcePlatform; customer_name: string | null }>(
    tx, "SELECT topic, source_platform, customer_name FROM conversations WHERE workspace_id = $1 AND id = $2", [workspaceId, draft.conversation_id],
  );
  const inbound = await one<{ body_text: string }>(tx, "SELECT body_text FROM messages WHERE workspace_id = $1 AND id = $2", [workspaceId, draft.inbound_message_id]);
  if (!conv || !inbound) return;
  const redact = (text: string) => redactForExample({ text, customerName: conv.customer_name, signature: ws.reply_signature });
  const customerText = redact(newestEmailText(inbound.body_text)).slice(0, 2000);
  const finalText = redact(draft.body).slice(0, 4000);
  if (!customerText || !finalText) return;
  // A person's own text ("Individuell") counts as written by the team.
  const proposed = draft.generated_by === "person" ? null : draft.original_body ?? null;
  await tx.query(
    `INSERT INTO reply_examples (workspace_id, conversation_id, draft_id, topic, decision, source_platform, generated_by, customer_text, proposed_text, final_text, edited)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
     ON CONFLICT (workspace_id, draft_id) DO UPDATE SET final_text = EXCLUDED.final_text, edited = EXCLUDED.edited, created_at = now()`,
    [workspaceId, draft.conversation_id, draft.id, conv.topic ?? draft.intent ?? "other", draft.decision ?? null, conv.source_platform, draft.generated_by,
      customerText, proposed == null ? null : redact(proposed).slice(0, 4000), finalText, meaningfullyEdited(proposed, draft.body)],
  );
}

/** For the settings: how much was learned, per topic. */
export async function learningSummary(ctx: AppContext, actor: Actor): Promise<{ total: number; edited: number; byTopic: Array<{ topic: string; count: number }> }> {
  const rows = await many<{ topic: string | null; count: number; edited: number }>(
    ctx.db,
    "SELECT topic, count(*)::int AS count, count(*) FILTER (WHERE edited)::int AS edited FROM reply_examples WHERE workspace_id = $1 GROUP BY topic ORDER BY count(*) DESC",
    [actor.workspaceId],
  );
  return {
    total: rows.reduce((n, r) => n + r.count, 0),
    edited: rows.reduce((n, r) => n + r.edited, 0),
    byTopic: rows.map((r) => ({ topic: r.topic ?? "other", count: r.count })),
  };
}

/** "Gelerntes löschen": later drafts start again without examples. */
export async function forgetReplyExamples(ctx: AppContext, actor: Actor): Promise<number> {
  requireRole(actor, ["owner"]);
  const res = await ctx.db.query("DELETE FROM reply_examples WHERE workspace_id = $1", [actor.workspaceId]);
  await audit(ctx.db, actor, "reply_examples.deleted", "workspace", actor.workspaceId, { count: res.rowCount ?? 0 });
  return res.rowCount ?? 0;
}
