import { newestEmailText } from "../core/classify.ts";
import type { Digest, DigestInput } from "../core/contracts.ts";
import { cleanDigest, ruleDigest } from "../core/digest.ts";
import { many, one, withTx } from "../storage/db.ts";
import { audit } from "./audit.ts";
import { INFO_OPEN, ORDERS_OPEN } from "./cases.ts";
import { actorId, requireRole, ServiceError, type Actor, type AppContext } from "./context.ts";
import { providerFor } from "./replies.ts";

/** At most this many mails per run; the newest stay for the next run. */
export const DIGEST_MAX_MAILS = 150;
const TEXT_CHARS = 700;

export interface TabDigest {
  id: string;
  tab: "info" | "orders";
  writtenBy: "claude" | "rules";
  overview: string;
  groups: Array<{ title: string; summary: string; important: boolean; reason: string; cases: Array<{ id: string; subject: string }> }>;
  mailCount: number;
  closedCount: number;
  keptOpenCount: number;
  /** Mails of the tab that did not fit into this run and are still open. */
  leftOver: number;
  createdAt: string;
}

/**
 * "Zusammenfassung erstellen und schließen": one overview of the open mails of the tab
 * (what was reported, grouped), then the unimportant ones are closed. What needs a person
 * stays open. Only mails that had arrived when the list was shown (`upTo`).
 * With Claude (workspace key or installation) Claude writes it; otherwise the rules do.
 * If Claude fails, the rules take over, so the button always works.
 */
export async function digestAndCloseTab(ctx: AppContext, actor: Actor, tab: "info" | "orders", upTo: string): Promise<TabDigest> {
  requireRole(actor, ["owner", "agent"]);
  if (tab !== "info" && tab !== "orders") throw new ServiceError(400, "INVALID", "Nur für Werbung & Infos und Systemmails.");
  const until = new Date(upTo);
  if (Number.isNaN(until.getTime())) throw new ServiceError(400, "INVALID", "Ungültiger Zeitpunkt.");
  const where = tab === "info" ? INFO_OPEN : ORDERS_OPEN;
  const params = [actor.workspaceId, until];
  const cutoff = `c.workspace_id = $1 AND ${where} AND (c.last_message_at IS NULL OR date_trunc('milliseconds', c.last_message_at) <= $2)`;
  const rows = await many<{ id: string; subject: string | null; last_message_at: string | null; from_address: string | null; from_name: string | null; body_text: string | null }>(
    ctx.db,
    `SELECT c.id, c.subject, c.last_message_at, m.from_address, m.from_name, m.body_text
       FROM conversations c
       LEFT JOIN LATERAL (SELECT from_address, from_name, body_text FROM messages
                           WHERE workspace_id = c.workspace_id AND conversation_id = c.id AND direction = 'inbound'
                           ORDER BY received_at DESC LIMIT 1) m ON true
      WHERE ${cutoff}
      ORDER BY c.last_message_at ASC NULLS FIRST
      LIMIT ${DIGEST_MAX_MAILS}`,
    params,
  );
  if (rows.length === 0) throw new ServiceError(409, "NOTHING_OPEN", "Hier ist nichts Offenes zum Zusammenfassen.");
  const total = (await one<{ n: number }>(ctx.db, `SELECT count(*)::int AS n FROM conversations c WHERE ${cutoff}`, params))!.n;

  const input: DigestInput = {
    tab: tab === "orders" ? "system" : "info",
    mails: rows.map((r, i) => ({
      ref: `m${i + 1}`,
      from: r.from_name ? `${r.from_name} <${r.from_address ?? ""}>` : (r.from_address ?? ""),
      subject: r.subject ?? "",
      receivedAt: r.last_message_at ? new Date(r.last_message_at).toISOString() : "",
      text: newestEmailText(r.body_text ?? "").replace(/\s+/g, " ").slice(0, TEXT_CHARS),
    })),
  };
  const ws = (await one<{ ai_enabled: boolean; ai_secret_id: string | null }>(ctx.db, "SELECT ai_enabled, ai_secret_id FROM workspaces WHERE id = $1", [actor.workspaceId]))!;
  const provider = await providerFor(ctx, ws, actor.workspaceId);
  let digest: Digest;
  let writtenBy: TabDigest["writtenBy"] = "rules";
  if (provider.digest) {
    try {
      digest = cleanDigest(input, await provider.digest(input));
      writtenBy = "claude";
    } catch {
      digest = ruleDigest(input);
    }
  } else {
    digest = ruleDigest(input);
  }

  const byRef = new Map(input.mails.map((m, i) => [m.ref, rows[i]!]));
  const keep = new Set(digest.groups.filter((g) => g.important).flatMap((g) => g.refs).map((r) => byRef.get(r)!.id));
  const close = rows.map((r) => r.id).filter((id) => !keep.has(id));
  const groups = digest.groups.map((g) => ({
    title: g.title, summary: g.summary, important: g.important, reason: g.reason,
    cases: g.refs.map((r) => ({ id: byRef.get(r)!.id, subject: byRef.get(r)!.subject ?? "" })),
  }));

  return withTx(ctx.db, async (tx) => {
    // Closes only those still open and unchanged since they were read: a new mail meanwhile reopens nothing by accident.
    const closed = close.length === 0 ? [] : await many<{ id: string }>(
      tx,
      `UPDATE conversations c SET status = 'closed', snooze_until = NULL, updated_at = now()
        WHERE c.workspace_id = $1 AND c.id = ANY($3::uuid[]) AND ${where}
          AND (c.last_message_at IS NULL OR date_trunc('milliseconds', c.last_message_at) <= $2)
        RETURNING c.id`,
      [actor.workspaceId, until, close],
    );
    const row = (await one<{ id: string; created_at: string }>(
      tx,
      `INSERT INTO tab_digests (workspace_id, tab, written_by, overview, groups, mail_count, closed_count, kept_open_count, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id, created_at`,
      [actor.workspaceId, tab, writtenBy, digest.overview, JSON.stringify(groups), rows.length, closed.length, keep.size, actorId(actor)],
    ))!;
    for (const r of closed) await audit(tx, actor, "conversation.status", "conversation", r.id, { status: "closed", bulk: tab, digest: row.id });
    await audit(tx, actor, "tab.digest", "tab_digest", row.id, { tab, mails: rows.length, closed: closed.length, keptOpen: keep.size, writtenBy });
    return {
      id: row.id, tab, writtenBy, overview: digest.overview, groups, mailCount: rows.length,
      closedCount: closed.length, keptOpenCount: keep.size, leftOver: Math.max(0, total - rows.length), createdAt: new Date(row.created_at).toISOString(),
    };
  });
}

/** The latest overviews of a tab, newest first. */
export async function listTabDigests(ctx: AppContext, actor: Actor, tab: "info" | "orders", limit = 5): Promise<TabDigest[]> {
  if (tab !== "info" && tab !== "orders") throw new ServiceError(400, "INVALID", "Unbekannter Reiter.");
  const rows = await many<{ id: string; tab: "info" | "orders"; written_by: TabDigest["writtenBy"]; overview: string; groups: TabDigest["groups"]; mail_count: number; closed_count: number; kept_open_count: number; created_at: string }>(
    ctx.db,
    "SELECT id, tab, written_by, overview, groups, mail_count, closed_count, kept_open_count, created_at FROM tab_digests WHERE workspace_id = $1 AND tab = $2 ORDER BY created_at DESC LIMIT $3",
    [actor.workspaceId, tab, Math.min(Math.max(limit, 1), 20)],
  );
  return rows.map((r) => ({
    id: r.id, tab: r.tab, writtenBy: r.written_by, overview: r.overview, groups: r.groups, mailCount: r.mail_count,
    closedCount: r.closed_count, keptOpenCount: r.kept_open_count, leftOver: 0, createdAt: new Date(r.created_at).toISOString(),
  }));
}
