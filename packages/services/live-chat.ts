import { createHash, randomBytes, randomUUID } from "node:crypto";
import { OUTBOX_HEADER } from "../connectors/microsoft/graph-mail.ts";
import { chatReplyId } from "../connectors/chat/live-chat.ts";
import type { IngressMessage, ReplyOutcome } from "../core/contracts.ts";
import { many, one, withTx, type Queryable } from "../storage/db.ts";
import { audit } from "./audit.ts";
import { channelFor, insertChannel, isMailKind, type ChannelConnectionRow } from "./connections.ts";
import { requireRole, ServiceError, type Actor, type AppContext } from "./context.ts";
import { applySyncResult } from "./ingestion.ts";
import { enqueue } from "./jobs.ts";
import { pluginEnabled } from "./plugins.ts";

/**
 * Plugin "Live-Chat" (#764F). The merchant embeds one script tag; visitors write in a
 * small window, every conversation becomes a case (platform "chat"). Approved replies
 * appear in the window. The widget talks to /chat/<random key>/… and only answers
 * browsers whose Origin the owner listed. Visitors are not identified: the entered
 * name and e-mail are noted in the case, never used to match orders. The e-mail is
 * used for one thing only: when the visitor has left the window, an approved reply
 * also goes out by mail to that address (sendChatMailNotice), from a connected
 * mailbox, once, with a link back into the chat.
 */

export const CHAT_PLUGIN = "live_chat";
export const CHAT_LIMITS = {
  sessionsPerClientHour: 5,
  sessionsPerWorkspaceHour: 200,
  messagesPerSessionTenMinutes: 20,
  textChars: 4000,
} as const;
/** How long a reply waits for the visitor to see it in the window before it also goes out by mail. */
export const CHAT_MAIL_NOTICE_DELAY_MS = 120_000;
/** How long the "im Chat weiterschreiben" link in a notice mail works. */
const RESUME_DAYS = 14;

interface WidgetRow { workspace_id: string; connection_id: string; public_key: string; title: string; greeting: string; allowed_origins: string[]; mail_notices: boolean }
interface SessionRow { id: string; workspace_id: string; conversation_id: string | null; visitor_name: string; visitor_email: string | null; start_origin: string | null; last_seen_at: Date }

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
  const mailbox = await noticeMailbox(ctx, ws);
  const notices = await one<{ sent: string; skipped: string }>(
    ctx.db,
    "SELECT count(*) FILTER (WHERE state IN ('sent','confirmed')) AS sent, count(*) FILTER (WHERE state IN ('skipped','failed','uncertain')) AS skipped FROM chat_mail_notices WHERE workspace_id = $1 AND created_at > now() - interval '7 days'",
    [ws],
  );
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
    mailNotices: row?.mail_notices ?? true,
    /** The mailbox notice mails go out from, and why it cannot send right now (empty: it can). */
    noticeMailbox: mailbox ? { name: mailbox.display_name, blockers: await mailboxBlockers(ctx, mailbox) } : null,
    mailNoticesLast7Days: Number(notices?.sent ?? 0),
    mailNoticesNotSentLast7Days: Number(notices?.skipped ?? 0),
  };
}

export interface ChatSettingsInput { title?: string; greeting?: string; allowedOrigins?: string[]; mailNotices?: boolean }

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
        "INSERT INTO chat_widgets (workspace_id, connection_id, public_key, title, greeting, allowed_origins, mail_notices) VALUES ($1, $2, $3, $4, $5, $6, $7)",
        [actor.workspaceId, connectionId, newKey(), title ?? "", greeting ?? "", [...new Set(origins)], input.mailNotices ?? true],
      );
    } else {
      if (origins && origins.length === 0) throw new ServiceError(400, "INVALID", "Mindestens eine Shop-Adresse muss bleiben. Zum Abschalten das Plugin ausschalten.");
      await tx.query(
        "UPDATE chat_widgets SET title = coalesce($2, title), greeting = coalesce($3, greeting), allowed_origins = coalesce($4, allowed_origins), mail_notices = coalesce($5, mail_notices), updated_at = now() WHERE workspace_id = $1",
        [actor.workspaceId, title ?? null, greeting ?? null, origins ? [...new Set(origins)] : null, input.mailNotices ?? null],
      );
    }
    await audit(tx, actor, "live_chat.saved", "workspace", actor.workspaceId, { origins: origins?.length, ...(input.mailNotices !== undefined ? { mailNotices: input.mailNotices } : {}) });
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
  return {
    title: w.title || ws?.name || "Chat",
    greeting: w.greeting || "Hallo! Wie können wir helfen? Mit Bestellnummer geht es am schnellsten.",
    // The window asks for an address only when an answer can actually go out by mail.
    mailNotices: w.mail_notices && (await noticeReady(ctx, w.workspace_id)),
  };
}

async function sessionFor(ctx: AppContext, w: WidgetRow, token: string): Promise<SessionRow | null> {
  if (!/^sxc_[A-Za-z0-9_-]{20,60}$/.test(token)) return null;
  // The browser's own token, or the one from the latest notice mail while it is valid.
  return one<SessionRow>(
    ctx.db,
    "SELECT * FROM chat_sessions WHERE workspace_id = $1 AND (token_sha256 = $2 OR (resume_sha256 = $2 AND resume_expires_at > now()))",
    [w.workspace_id, sha256(token)],
  );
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
    "INSERT INTO chat_sessions (workspace_id, token_sha256, visitor_name, visitor_email, client_hash, start_origin) VALUES ($1, $2, $3, $4, $5, $6) RETURNING *",
    [w.workspace_id, sha256(token), name, email, client, origin],
  ))!;
  await storeVisitorMessage(ctx, w, s, text, true);
  return { token, emailSet: !!s.visitor_email, messages: await visibleMessages(ctx, w, s.id) };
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
  return { emailSet: !!s.visitor_email, messages: await visibleMessages(ctx, w, s.id) };
}

export async function chatMessages(ctx: AppContext, key: string, origin: string | undefined, token: string) {
  const w = await publicWidget(ctx, key, origin);
  const s = w ? await sessionFor(ctx, w, token) : null;
  if (!w || !s) return null;
  await ctx.db.query("UPDATE chat_sessions SET last_seen_at = now() WHERE id = $1", [s.id]);
  return { emailSet: !!s.visitor_email, messages: await visibleMessages(ctx, w, s.id) };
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
  // If the visitor does not see it in the window soon, it also goes out by mail (once).
  await enqueue(ctx.db, { workspaceId: connection.workspace_id, type: "chat.mail_notice", payload: { outboxId }, dedupeKey: `chat.mail_notice:${outboxId}`, delayMs: CHAT_MAIL_NOTICE_DELAY_MS, maxAttempts: 3 });
}

/** Visitors may add an address after the first message ("Antwort per Mail"). Only while none is noted. */
export async function chatSetEmail(ctx: AppContext, key: string, origin: string | undefined, token: string, rawEmail: string) {
  const w = await publicWidget(ctx, key, origin);
  const s = w ? await sessionFor(ctx, w, token) : null;
  if (!w || !s) return null;
  const email = rawEmail.trim().toLowerCase();
  if (!EMAIL.test(email)) throw new ServiceError(400, "INVALID", "Die E-Mail-Adresse sieht nicht richtig aus.");
  if (s.visitor_email && s.visitor_email !== email) throw new ServiceError(409, "EMAIL_SET", "Für diesen Chat ist schon eine E-Mail-Adresse hinterlegt.");
  if (!s.visitor_email) {
    await ctx.db.query("UPDATE chat_sessions SET visitor_email = $3, last_seen_at = now() WHERE workspace_id = $1 AND id = $2", [w.workspace_id, s.id, email]);
    // Shows in the case history; like the address at the start: noted, not checked.
    if (s.conversation_id) await audit(ctx.db, { type: "worker", workspaceId: w.workspace_id }, "live_chat.email_added", "conversation", s.conversation_id, { email, checked: false });
  }
  return { emailSet: true, messages: await visibleMessages(ctx, w, s.id) };
}

// ---------------------------------------------------------------------------
// Notice by mail when the visitor has left the window.

type MailboxRow = ChannelConnectionRow;

/** The mailbox notices go out from: a connected mailbox of the workspace, preferably one allowed to send. */
async function noticeMailbox(ctx: AppContext, workspaceId: string): Promise<MailboxRow | null> {
  return one<MailboxRow>(
    ctx.db,
    "SELECT * FROM channel_connections WHERE workspace_id = $1 AND kind IN ('microsoft_graph', 'imap_mail') ORDER BY send_enabled DESC, paused ASC, created_at LIMIT 1",
    [workspaceId],
  );
}

async function mailboxBlockers(ctx: AppContext, mailbox: MailboxRow): Promise<string[]> {
  const blockers: string[] = [];
  if (ctx.config.SEND_MODE !== "enabled") blockers.push("Versand ist für diese Installation deaktiviert (SEND_MODE=drafts_only).");
  if (!mailbox.send_enabled) blockers.push(`Versand ist für das Postfach „${mailbox.display_name}“ nicht aktiviert.`);
  if (mailbox.paused) blockers.push(`Das Postfach „${mailbox.display_name}“ ist pausiert.`);
  if (mailbox.kind === "imap_mail" && !(await pluginEnabled(ctx.db, mailbox.workspace_id, "imap_mail"))) blockers.push("Das Plugin „IMAP-Postfächer (auch Gmail)“ ist ausgeschaltet.");
  return blockers;
}

async function noticeReady(ctx: AppContext, workspaceId: string): Promise<boolean> {
  const mailbox = await noticeMailbox(ctx, workspaceId);
  return !!mailbox && (await mailboxBlockers(ctx, mailbox)).length === 0;
}

export function chatNoticeSubject(title: string): string {
  return `${title ? `${title}: ` : ""}Antwort auf Ihre Chat-Nachricht`;
}

export function chatNoticeText(input: { visitorName: string; reply: string; resumeUrl: string | null; days: number }): string {
  return [
    input.visitorName ? `Hallo ${input.visitorName},` : "Hallo,",
    "",
    "Sie haben uns im Chat auf unserer Website geschrieben. Weil das Chat-Fenster nicht mehr offen war, kommt unsere Antwort auch per Mail:",
    "",
    input.reply,
    "",
    ...(input.resumeUrl ? ["Im Chat weiterschreiben:", input.resumeUrl, `(Der Link öffnet das Chat-Fenster auf unserer Website und gilt ${input.days} Tage.)`, ""] : []),
    "Sie können auch einfach auf diese Mail antworten.",
    "",
    "Sie bekommen diese Mail, weil diese Adresse im Chat angegeben wurde.",
  ].join("\n");
}

/**
 * Worker step (job "chat.mail_notice", queued when a reply was stored for the window).
 * Sends the reply by mail when the visitor named an address and has not looked at
 * the window since the reply arrived. One row per reply in chat_mail_notices:
 * an unclear send is never repeated, a person checks the mailbox's sent items.
 */
export async function sendChatMailNotice(ctx: AppContext, workspaceId: string, outboxId: string): Promise<string> {
  const info = await one<{ session_id: string; visitor_name: string; visitor_email: string | null; start_origin: string | null; last_seen_at: Date; reply_at: Date | null; body: string; mail_notices: boolean; title: string; ws_name: string; allowed_origins: string[] }>(
    ctx.db,
    `SELECT s.id AS session_id, s.visitor_name, s.visitor_email, s.start_origin, s.last_seen_at, o.body, w.mail_notices, w.title, w.allowed_origins, ws.name AS ws_name,
            (SELECT m.received_at FROM messages m WHERE m.workspace_id = o.workspace_id AND m.connection_id = o.connection_id AND m.external_message_id = $3) AS reply_at
       FROM outbox o
       JOIN chat_widgets w ON w.workspace_id = o.workspace_id AND w.connection_id = o.connection_id
       JOIN chat_sessions s ON s.workspace_id = o.workspace_id AND s.conversation_id = o.conversation_id
       JOIN workspaces ws ON ws.id = o.workspace_id
      WHERE o.workspace_id = $1 AND o.id = $2`,
    [workspaceId, outboxId, chatReplyId(outboxId)],
  );
  // Not a chat reply, the visitor left no address, or the reply was never stored for the window.
  if (!info || !info.visitor_email || !info.reply_at) return "nothing_to_do";
  const existing = await one<{ state: string }>(ctx.db, "SELECT state FROM chat_mail_notices WHERE workspace_id = $1 AND outbox_id = $2", [workspaceId, outboxId]);
  if (existing) return existing.state;
  const skip = async (reason: string) => {
    await ctx.db.query(
      "INSERT INTO chat_mail_notices (workspace_id, outbox_id, session_id, recipient, state, reason) VALUES ($1, $2, $3, $4, 'skipped', $5) ON CONFLICT (workspace_id, outbox_id) DO NOTHING",
      [workspaceId, outboxId, info.session_id, info.visitor_email, reason],
    );
    await audit(ctx.db, { type: "worker", workspaceId }, "live_chat.mail_notice_skipped", "outbox", outboxId, { reason });
    return "skipped";
  };
  // The window asks for new messages every few seconds while open: a request after the reply means it was seen.
  if (info.last_seen_at.getTime() >= info.reply_at.getTime()) return skip("Im Chat-Fenster gelesen.");
  if (!info.mail_notices) return skip("Antworten per Mail sind im Live-Chat ausgeschaltet.");
  if (!(await pluginEnabled(ctx.db, workspaceId, CHAT_PLUGIN))) return skip("Das Plugin „Live-Chat“ ist ausgeschaltet.");
  const mailbox = await noticeMailbox(ctx, workspaceId);
  if (!mailbox) return skip("Kein Postfach verbunden, über das die Mail gehen könnte.");
  const blockers = await mailboxBlockers(ctx, mailbox);
  if (blockers.length) return skip(blockers.join(" "));

  // A fresh link back into the chat (replaces the one from an earlier notice).
  const origin = info.start_origin && info.allowed_origins.includes(info.start_origin) ? info.start_origin : null;
  const resume = origin ? `sxc_${randomBytes(24).toString("base64url")}` : null;
  const notice = await withTx(ctx.db, async (tx) => {
    const row = await one<{ id: string }>(
      tx,
      "INSERT INTO chat_mail_notices (workspace_id, outbox_id, session_id, connection_id, recipient, state) VALUES ($1, $2, $3, $4, $5, 'sending') ON CONFLICT (workspace_id, outbox_id) DO NOTHING RETURNING id",
      [workspaceId, outboxId, info.session_id, mailbox.id, info.visitor_email],
    );
    if (row && resume) {
      await tx.query("UPDATE chat_sessions SET resume_sha256 = $3, resume_expires_at = now() + make_interval(days => $4) WHERE workspace_id = $1 AND id = $2", [workspaceId, info.session_id, sha256(resume), RESUME_DAYS]);
    }
    return row;
  });
  if (!notice) return "nothing_to_do";

  const channel = await channelFor(ctx, ctx.db, mailbox);
  let outcome: ReplyOutcome;
  if (!isMailKind(mailbox.kind) || !channel.forwardMessage) {
    outcome = { state: "rejected", error: "Dieses Postfach kann keine neue Mail schicken.", retryable: false };
  } else {
    try {
      outcome = await channel.forwardMessage({
        mode: "text",
        to: [info.visitor_email],
        subject: chatNoticeSubject(info.title || info.ws_name),
        bodyText: chatNoticeText({ visitorName: info.visitor_name, reply: info.body, resumeUrl: resume && origin ? `${origin}/#supportx-chat=${resume}` : null, days: RESUME_DAYS }),
        marker: notice.id,
      });
    } catch (error) {
      outcome = { state: "uncertain", error: (error as Error).message };
    }
  }
  if (outcome.state === "rejected" && outcome.retryable) {
    // Definitely not sent (mailbox unreachable, 429): the job tries again later.
    await ctx.db.query("DELETE FROM chat_mail_notices WHERE workspace_id = $1 AND id = $2 AND state = 'sending'", [workspaceId, notice.id]);
    throw new Error(outcome.error);
  }
  const state = outcome.state === "provider_accepted" ? "sent" : outcome.state === "uncertain" ? "uncertain" : "failed";
  const reason = outcome.state === "provider_accepted" ? null : outcome.error;
  await ctx.db.query("UPDATE chat_mail_notices SET state = $3, reason = $4, updated_at = now() WHERE workspace_id = $1 AND id = $2 AND state = 'sending'", [workspaceId, notice.id, state, reason]);
  await audit(ctx.db, { type: "worker", workspaceId }, `live_chat.mail_notice_${state}`, "outbox", outboxId, { mailbox: mailbox.id, ...(reason ? { error: reason } : {}) });
  return state;
}
