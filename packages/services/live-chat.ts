import { createHash, randomBytes, randomUUID } from "node:crypto";
import { OUTBOX_HEADER } from "../connectors/microsoft/graph-mail.ts";
import { chatReplyId } from "../connectors/chat/live-chat.ts";
import type { IngressMessage } from "../core/contracts.ts";
import { many, one, withTx, type Queryable } from "../storage/db.ts";
import { audit } from "./audit.ts";
import { insertChannel, type ChannelConnectionRow } from "./connections.ts";
import { requireRole, ServiceError, type Actor, type AppContext } from "./context.ts";
import { applySyncResult } from "./ingestion.ts";
import { pluginEnabled } from "./plugins.ts";

/**
 * Plugin "Live-Chat" (#764F). The merchant embeds one script tag; visitors write in a
 * small window, every conversation becomes a case (platform "chat"). Approved replies
 * appear in the window. The widget talks to /chat/<random key>/… and only answers
 * browsers whose Origin the owner listed. Visitors are not identified: the entered
 * name and e-mail are noted in the case, never used to match or send.
 */

export const CHAT_PLUGIN = "live_chat";
export const CHAT_LIMITS = {
  sessionsPerClientHour: 5,
  sessionsPerWorkspaceHour: 200,
  messagesPerSessionTenMinutes: 20,
  textChars: 4000,
} as const;

interface WidgetRow { workspace_id: string; connection_id: string; public_key: string; title: string; greeting: string; allowed_origins: string[] }
interface SessionRow { id: string; workspace_id: string; conversation_id: string | null; visitor_name: string; visitor_email: string | null }

const sha256 = (v: string) => createHash("sha256").update(v).digest("hex");
const newKey = () => randomBytes(18).toString("base64url");
const scriptUrl = (ctx: AppContext) => `${ctx.config.PUBLIC_BASE_URL.replace(/\/+$/, "")}/chat/widget.js`;
const EMAIL = /^[^\s@<>,;"]{1,64}@[^\s@<>,;"]{1,190}\.[A-Za-z]{2,}$/;

/** Exact origin "https://host[:port]"; http only for localhost in test mode. */
export function normalizeOrigin(raw: string, allowTest: boolean): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new ServiceError(400, "INVALID", `„${raw.trim()}“ ist keine Shop-Adresse. Bitte so eintragen: https://www.mein-shop.de`);
  }
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if (url.protocol !== "https:" && !(allowTest && local && url.protocol === "http:")) throw new ServiceError(400, "INVALID", `${url.origin}: nur https-Adressen.`);
  if (url.username || url.password) throw new ServiceError(400, "INVALID", "Shop-Adresse ohne Benutzername oder Passwort eintragen.");
  return url.origin;
}

function cleanText(raw: string): string {
  // Control characters out (keep line breaks and tabs), collapse long blank runs.
  const text = raw.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "").replace(/\n{4,}/g, "\n\n\n").trim();
  if (!text) throw new ServiceError(400, "INVALID", "Bitte eine Nachricht eingeben.");
  if (text.length > CHAT_LIMITS.textChars) throw new ServiceError(400, "INVALID", `Bitte höchstens ${CHAT_LIMITS.textChars} Zeichen.`);
  return text;
}

async function loadWidget(q: Queryable, workspaceId: string): Promise<WidgetRow | null> {
  return one<WidgetRow>(q, "SELECT * FROM chat_widgets WHERE workspace_id = $1", [workspaceId]);
}

// ---------------------------------------------------------------------------
// Settings (owner)

export async function getChatSettings(ctx: AppContext, actor: Actor) {
  requireRole(actor, ["owner"]);
  const ws = actor.workspaceId;
  const [row, enabled] = await Promise.all([loadWidget(ctx.db, ws), pluginEnabled(ctx.db, ws, CHAT_PLUGIN)]);
  const conn = row ? await one<{ send_enabled: boolean; paused: boolean }>(ctx.db, "SELECT send_enabled, paused FROM channel_connections WHERE workspace_id = $1 AND id = $2", [ws, row.connection_id]) : null;
  const route = row ? await one(ctx.db, "SELECT 1 FROM reply_route_verifications WHERE workspace_id = $1 AND connection_id = $2 AND source_platform = 'chat' AND revoked_at IS NULL", [ws, row.connection_id]) : null;
  const recent = await one<{ n: string }>(ctx.db, "SELECT count(*) AS n FROM chat_sessions WHERE workspace_id = $1 AND created_at > now() - interval '7 days'", [ws]);
  return {
    enabled,
    configured: !!row,
    key: row?.public_key ?? null,
    snippet: row ? `<script src="${scriptUrl(ctx)}" data-supportx-chat="${row.public_key}" async></script>` : null,
    title: row?.title ?? "",
    greeting: row?.greeting ?? "",
    allowedOrigins: row?.allowed_origins ?? [],
    connectionId: row?.connection_id ?? null,
    repliesOn: !!route && !!conn?.send_enabled,
    paused: conn?.paused ?? false,
    chatsLast7Days: Number(recent?.n ?? 0),
  };
}

export interface ChatSettingsInput { title?: string; greeting?: string; allowedOrigins?: string[] }

export async function saveChatSettings(ctx: AppContext, actor: Actor, input: ChatSettingsInput): Promise<void> {
  requireRole(actor, ["owner"]);
  if (!(await pluginEnabled(ctx.db, actor.workspaceId, CHAT_PLUGIN))) throw new ServiceError(409, "PLUGIN_OFF", "Das Plugin „Live-Chat“ ist ausgeschaltet.");
  const origins = input.allowedOrigins?.map((o) => normalizeOrigin(o, ctx.config.ALLOW_TEST_ENDPOINTS));
  if (origins && origins.length > 10) throw new ServiceError(400, "INVALID", "Höchstens 10 Shop-Adressen.");
  const title = input.title?.trim().slice(0, 80);
  const greeting = input.greeting?.trim().slice(0, 500);
  await withTx(ctx.db, async (tx) => {
    const row = await one<WidgetRow>(tx, "SELECT * FROM chat_widgets WHERE workspace_id = $1 FOR UPDATE", [actor.workspaceId]);
    if (!row) {
      if (!origins?.length) throw new ServiceError(400, "INVALID", "Bitte mindestens eine Shop-Adresse eintragen, auf der das Chat-Fenster erscheinen darf.");
      // A channel row always owns a secret; the chat window has none, a random value keeps the row uniform.
      const connectionId = await insertChannel(tx, actor, { kind: "live_chat", displayName: "Live-Chat", config: {}, secretPurpose: "chat_widget", secret: randomBytes(16).toString("hex"), platform: "chat" }, ctx);
      await tx.query(
        "INSERT INTO chat_widgets (workspace_id, connection_id, public_key, title, greeting, allowed_origins) VALUES ($1, $2, $3, $4, $5, $6)",
        [actor.workspaceId, connectionId, newKey(), title ?? "", greeting ?? "", [...new Set(origins)]],
      );
    } else {
      if (origins && origins.length === 0) throw new ServiceError(400, "INVALID", "Mindestens eine Shop-Adresse muss bleiben. Zum Abschalten das Plugin ausschalten.");
      await tx.query(
        "UPDATE chat_widgets SET title = coalesce($2, title), greeting = coalesce($3, greeting), allowed_origins = coalesce($4, allowed_origins), updated_at = now() WHERE workspace_id = $1",
        [actor.workspaceId, title ?? null, greeting ?? null, origins ? [...new Set(origins)] : null],
      );
    }
    await audit(tx, actor, "live_chat.saved", "workspace", actor.workspaceId, { origins: origins?.length });
  });
}

/** New key: the old script tag stops working at once (open chats in the window end). */
export async function rotateChatKey(ctx: AppContext, actor: Actor): Promise<void> {
  requireRole(actor, ["owner"]);
  const row = await one(ctx.db, "UPDATE chat_widgets SET public_key = $2, updated_at = now() WHERE workspace_id = $1 RETURNING 1", [actor.workspaceId, newKey()]);
  if (!row) throw new ServiceError(404, "NOT_FOUND", "Der Live-Chat ist noch nicht eingerichtet.");
  await audit(ctx.db, actor, "live_chat.key_rotated", "workspace", actor.workspaceId);
}

// ---------------------------------------------------------------------------
// Public window. Every function answers null for an unknown key, a switched-off
// plugin, a paused chat or a foreign origin, so the caller can send one 404.

async function publicWidget(ctx: AppContext, key: string, origin: string | undefined): Promise<WidgetRow | null> {
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(key)) return null;
  const row = await one<WidgetRow & { paused: boolean }>(ctx.db, "SELECT w.*, c.paused FROM chat_widgets w JOIN channel_connections c ON c.workspace_id = w.workspace_id AND c.id = w.connection_id WHERE w.public_key = $1", [key]);
  if (!row || row.paused || !origin || !row.allowed_origins.includes(origin)) return null;
  if (!(await pluginEnabled(ctx.db, row.workspace_id, CHAT_PLUGIN))) return null;
  return row;
}

/** Whether a browser on this origin may use the window (for the CORS answer). */
export async function chatOriginAllowed(ctx: AppContext, key: string, origin: string | undefined): Promise<boolean> {
  return !!(await publicWidget(ctx, key, origin));
}

export async function chatWidgetInfo(ctx: AppContext, key: string, origin: string | undefined) {
  const w = await publicWidget(ctx, key, origin);
  if (!w) return null;
  const ws = await one<{ name: string }>(ctx.db, "SELECT name FROM workspaces WHERE id = $1", [w.workspace_id]);
  return { title: w.title || ws?.name || "Chat", greeting: w.greeting || "Hallo! Wie können wir helfen? Mit Bestellnummer geht es am schnellsten." };
}

async function sessionFor(ctx: AppContext, w: WidgetRow, token: string): Promise<SessionRow | null> {
  if (!/^sxc_[A-Za-z0-9_-]{20,60}$/.test(token)) return null;
  return one<SessionRow>(ctx.db, "SELECT * FROM chat_sessions WHERE workspace_id = $1 AND token_sha256 = $2", [w.workspace_id, sha256(token)]);
}

async function connectionRow(ctx: AppContext, w: WidgetRow): Promise<ChannelConnectionRow> {
  return (await one<ChannelConnectionRow>(ctx.db, "SELECT * FROM channel_connections WHERE workspace_id = $1 AND id = $2", [w.workspace_id, w.connection_id]))!;
}

async function storeVisitorMessage(ctx: AppContext, w: WidgetRow, s: SessionRow, text: string, first: boolean): Promise<void> {
  const note = first ? [`Live-Chat von ${s.visitor_name || "Besucher"}${s.visitor_email ? ` (angegebene E-Mail, nicht geprüft: ${s.visitor_email})` : ""}. Wer im Chat schreibt, ist nicht geprüft: Bestelldaten nur nennen, wenn die Angaben zur Bestellung passen.`, ""] : [];
  const message: IngressMessage = {
    externalMessageId: `chat:${s.id}:${randomUUID()}`,
    externalThreadKey: `chat:${s.id}`,
    resource: "chat",
    direction: "inbound",
    from: { address: `besucher-${s.id.slice(0, 8)}@chat.invalid`, ...(s.visitor_name ? { name: s.visitor_name } : {}) },
    to: [],
    replyTo: [],
    subject: `Chat: ${text.replace(/\s+/g, " ").slice(0, 60)}`,
    bodyText: [...note, text].join("\n"),
    receivedAt: ctx.now(),
    headers: {},
    hasAttachments: false,
    aliasKeys: [],
  };
  await applySyncResult(ctx, await connectionRow(ctx, w), { messages: [message], removedExternalIds: [], cursors: {}, cursorReset: false });
  if (!s.conversation_id) {
    await ctx.db.query(
      "UPDATE chat_sessions SET conversation_id = (SELECT id FROM conversations WHERE workspace_id = $1 AND connection_id = $2 AND external_thread_key = $3 LIMIT 1) WHERE workspace_id = $1 AND id = $4",
      [w.workspace_id, w.connection_id, message.externalThreadKey, s.id],
    );
  }
}

export async function chatStart(ctx: AppContext, key: string, origin: string | undefined, client: string, input: { name?: string; email?: string; text: string }) {
  const w = await publicWidget(ctx, key, origin);
  if (!w) return null;
  const text = cleanText(input.text);
  const email = input.email?.trim().toLowerCase() || null;
  if (email && !EMAIL.test(email)) throw new ServiceError(400, "INVALID", "Die E-Mail-Adresse sieht nicht richtig aus.");
  const name = (input.name ?? "").replace(/[\u0000-\u001F\u007F<>]/g, "").trim().slice(0, 80);
  const counts = await one<{ client: string; workspace: string }>(
    ctx.db,
    `SELECT count(*) FILTER (WHERE client_hash = $2) AS client, count(*) AS workspace
       FROM chat_sessions WHERE workspace_id = $1 AND created_at > now() - interval '1 hour'`,
    [w.workspace_id, client],
  );
  if (Number(counts!.client) >= CHAT_LIMITS.sessionsPerClientHour || Number(counts!.workspace) >= CHAT_LIMITS.sessionsPerWorkspaceHour) {
    throw new ServiceError(429, "RATE_LIMITED", "Gerade kommen zu viele Chats an. Bitte später noch einmal versuchen oder uns per E-Mail schreiben.");
  }
  const token = `sxc_${randomBytes(24).toString("base64url")}`;
  const s = (await one<SessionRow>(
    ctx.db,
    "INSERT INTO chat_sessions (workspace_id, token_sha256, visitor_name, visitor_email, client_hash) VALUES ($1, $2, $3, $4, $5) RETURNING *",
    [w.workspace_id, sha256(token), name, email, client],
  ))!;
  await storeVisitorMessage(ctx, w, s, text, true);
  return { token, messages: await visibleMessages(ctx, w, s.id) };
}

export async function chatSend(ctx: AppContext, key: string, origin: string | undefined, token: string, rawText: string) {
  const w = await publicWidget(ctx, key, origin);
  const s = w ? await sessionFor(ctx, w, token) : null;
  if (!w || !s) return null;
  const text = cleanText(rawText);
  const n = await one<{ n: string }>(
    ctx.db,
    `SELECT count(*) AS n FROM messages m JOIN conversations c ON c.workspace_id = m.workspace_id AND c.id = m.conversation_id
      WHERE m.workspace_id = $1 AND c.connection_id = $2 AND c.external_thread_key = $3 AND m.direction = 'inbound' AND m.received_at > now() - interval '10 minutes'`,
    [w.workspace_id, w.connection_id, `chat:${s.id}`],
  );
  if (Number(n!.n) >= CHAT_LIMITS.messagesPerSessionTenMinutes) throw new ServiceError(429, "RATE_LIMITED", "Bitte kurz warten, wir lesen schon mit.");
  await storeVisitorMessage(ctx, w, s, text, false);
  await ctx.db.query("UPDATE chat_sessions SET last_seen_at = now() WHERE id = $1", [s.id]);
  return { messages: await visibleMessages(ctx, w, s.id) };
}

export async function chatMessages(ctx: AppContext, key: string, origin: string | undefined, token: string) {
  const w = await publicWidget(ctx, key, origin);
  const s = w ? await sessionFor(ctx, w, token) : null;
  if (!w || !s) return null;
  await ctx.db.query("UPDATE chat_sessions SET last_seen_at = now() WHERE id = $1", [s.id]);
  return { messages: await visibleMessages(ctx, w, s.id) };
}

/** Only what the visitor wrote and the replies sent to them: no notes, drafts or other cases. */
async function visibleMessages(ctx: AppContext, w: WidgetRow, sessionId: string) {
  const rows = await many<{ id: string; direction: string; body_text: string; received_at: Date }>(
    ctx.db,
    `SELECT m.id, m.direction, m.body_text, m.received_at FROM messages m JOIN conversations c ON c.workspace_id = m.workspace_id AND c.id = m.conversation_id
      WHERE m.workspace_id = $1 AND c.connection_id = $2 AND c.external_thread_key = $3
        AND ((m.direction = 'inbound' AND m.kind = 'customer') OR (m.direction = 'outbound' AND m.kind = 'echo'))
      ORDER BY m.received_at, m.id LIMIT 200`,
    [w.workspace_id, w.connection_id, `chat:${sessionId}`],
  );
  return rows.map((r) => ({
    id: r.id,
    from: r.direction === "inbound" ? ("visitor" as const) : ("shop" as const),
    // The first visitor message carries the internal note above a blank line; the visitor sees only their text.
    text: r.direction === "inbound" && r.body_text.startsWith("Live-Chat von ") ? r.body_text.split("\n").slice(2).join("\n") : r.body_text,
    at: r.received_at,
  }));
}

/**
 * Called by the dispatcher after the chat "channel" accepted an approved reply: stores
 * the reply as our own message in the thread, which also confirms the outbox entry.
 */
export async function recordChatReply(ctx: AppContext, connection: ChannelConnectionRow, outboxId: string): Promise<void> {
  const row = await one<{ body: string; external_thread_key: string }>(
    ctx.db,
    "SELECT o.body, c.external_thread_key FROM outbox o JOIN conversations c ON c.workspace_id = o.workspace_id AND c.id = o.conversation_id WHERE o.workspace_id = $1 AND o.id = $2",
    [connection.workspace_id, outboxId],
  );
  if (!row) return;
  await applySyncResult(ctx, connection, {
    messages: [{
      externalMessageId: chatReplyId(outboxId), externalThreadKey: row.external_thread_key, resource: "chat", direction: "outbound",
      from: { address: "shop@chat.invalid" }, to: [], replyTo: [], subject: "", bodyText: row.body, receivedAt: ctx.now(),
      headers: { [OUTBOX_HEADER]: outboxId }, hasAttachments: false, aliasKeys: [],
    }],
    removedExternalIds: [], cursors: {}, cursorReset: false,
  });
}
