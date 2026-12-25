import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { ImapFlow } from "imapflow";
import { simpleParser, type AddressObject, type ParsedMail } from "mailparser";
import nodemailer from "nodemailer";
import MailComposer from "nodemailer/lib/mail-composer/index.js";
import type {
  AttachmentFile,
  AttachmentInfo,
  ConnectorCapabilities,
  ForwardRequest,
  IngressMessage,
  MessageAddress,
  MessageChannel,
  ReconcileOutcome,
  ReplyOutcome,
  ReplyRequest,
  SyncResult,
} from "../../core/contracts.ts";

/**
 * IMAP/SMTP mailbox (plugin "imap_mail", #764F). Any provider with IMAP and SMTP:
 * hosting mailboxes (IONOS, Strato, all-inkl …), GMX/Web.de, and private Gmail
 * accounts with an app password. Google Workspace accounts no longer accept
 * passwords for IMAP since 01.05.2025 and need OAuth, which is not built here.
 *
 * Standards used: IMAP4rev1 UID/UIDVALIDITY (RFC 3501), SPECIAL-USE \Sent
 * (RFC 6154), threading headers In-Reply-To/References (RFC 5322 §3.6.4).
 *
 * - Receive: INBOX and the Sent folder, cursor per folder "<uidvalidity>:<last uid>".
 *   A changed UIDVALIDITY restarts the folder from initialSyncDays (cursorReset);
 *   ingestion drops repeats by Message-ID.
 * - Reply: SMTP to Reply-To (else From) of the answered mail, with In-Reply-To,
 *   References and the outbox marker header; a copy is appended to the Sent folder
 *   unless the provider files sent mail itself (Gmail).
 * - Reconcile: search the Sent folder for the marker header.
 * - SMTP accepting the mail is not a delivery receipt.
 *
 * The host is the merchant's own entry, so it must resolve to a public address and
 * use TLS (implicit or STARTTLS); internal addresses are refused outside test mode.
 */

export const OUTBOX_HEADER = "x-supportx-outbox-id";
const KEEP_HEADERS = ["message-id", "in-reply-to", "references", "reply-to", "return-path", "authentication-results", "auto-submitted", "list-unsubscribe", "list-id", "precedence", "feedback-id", OUTBOX_HEADER];
const MAX_SOURCE_BYTES = 25_000_000;
const MAX_PER_SYNC = 200;

export interface ImapMailConfig {
  /** The mailbox address (sender of replies). */
  address: string;
  ownAddresses?: ReadonlyArray<string>;
  username: string;
  password: string;
  imapHost: string;
  imapPort: number;
  /** true: TLS from the start (993); false: STARTTLS required (143). */
  imapSecure: boolean;
  smtpHost: string;
  smtpPort: number;
  smtpSecure: boolean;
  /** Folder with sent mail; detected from SPECIAL-USE when empty. */
  sentFolder?: string;
  /** Put a copy of each sent mail into the Sent folder (off for providers that do it themselves). */
  appendSent?: boolean;
  initialSyncDays?: number;
  allowTestEndpoints?: boolean;
  timeoutMs?: number;
  /** Test doubles only. */
  transport?: MailTransport;
}

// ---------------------------------------------------------------------------
// Transport: the small part of IMAP and SMTP this adapter uses. The real one wraps
// imapflow and nodemailer; tests use an in-memory one.

export interface FolderState { uidValidity: string; uidNext: number }

export interface ImapSession {
  open(folder: string): Promise<FolderState>;
  /** UIDs in the open folder: received since a date, or above a UID. */
  search(query: { since?: Date; uidAbove?: number; header?: [string, string] }): Promise<number[]>;
  source(uid: number): Promise<Buffer | null>;
  append(folder: string, raw: Buffer): Promise<void>;
  /** Folder with the \Sent special use, or null. */
  sentFolder(): Promise<string | null>;
  close(): Promise<void>;
}

export interface MailTransport {
  imap(): Promise<ImapSession>;
  /** Hands a finished message to SMTP. Throws SmtpError. */
  send(envelope: { from: string; to: string[] }, raw: Buffer): Promise<void>;
  verifySmtp(): Promise<void>;
}

export class SmtpError extends Error {
  /** true: the server may have taken the mail (timeout, reset after DATA). */
  readonly uncertain: boolean;
  readonly permanent: boolean;
  constructor(message: string, opts: { uncertain: boolean; permanent: boolean }) {
    super(message);
    this.uncertain = opts.uncertain;
    this.permanent = opts.permanent;
  }
}

const PRIVATE = [/^10\./, /^127\./, /^169\.254\./, /^172\.(1[6-9]|2\d|3[01])\./, /^192\.168\./, /^0\./, /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./, /^::1$/, /^f[cd]/i, /^fe80/i, /^::ffff:(10|127|192\.168|169\.254)\./i];

/** The merchant's host must be a public name; no internal addresses, no raw IPs outside test mode. */
export async function assertPublicMailHost(host: string, allowTestEndpoints: boolean): Promise<void> {
  const h = host.trim().toLowerCase();
  if (allowTestEndpoints && (h === "localhost" || h === "127.0.0.1")) return;
  if (!/^[a-z0-9.-]{3,253}$/.test(h) || isIP(h) || !h.includes(".")) throw new Error(`Ungültiger Server: ${host}. Bitte den Namen des Mailservers eintragen (z. B. imap.ionos.de).`);
  const addrs = await lookup(h, { all: true }).catch(() => []);
  if (addrs.length === 0) throw new Error(`Server ${host} ist nicht auffindbar.`);
  if (addrs.some((a) => PRIVATE.some((re) => re.test(a.address)))) throw new Error(`Server ${host} zeigt auf eine interne Adresse und ist nicht erlaubt.`);
}

/** Gmail files sent SMTP mail into "Gesendet" itself; appending would store it twice. */
export function providerFilesSent(smtpHost: string): boolean {
  return /(^|\.)(gmail|googlemail)\.com$/i.test(smtpHost.trim());
}

function realTransport(cfg: ImapMailConfig): MailTransport {
  const timeout = cfg.timeoutMs ?? 20_000;
  const allowTest = cfg.allowTestEndpoints ?? false;
  return {
    async imap() {
      await assertPublicMailHost(cfg.imapHost, allowTest);
      const client = new ImapFlow({
        host: cfg.imapHost, port: cfg.imapPort, secure: cfg.imapSecure, doSTARTTLS: cfg.imapSecure ? undefined : true,
        auth: { user: cfg.username, pass: cfg.password }, logger: false, connectionTimeout: timeout, socketTimeout: timeout * 3,
      });
      await client.connect();
      return {
        async open(folder) {
          const box = await client.mailboxOpen(folder, { readOnly: true });
          return { uidValidity: String(box.uidValidity), uidNext: box.uidNext };
        },
        async search(q) {
          const query: Record<string, unknown> = {};
          if (q.since) query.since = q.since;
          if (q.uidAbove !== undefined) query.uid = `${q.uidAbove + 1}:*`;
          if (q.header) query.header = { [q.header[0]]: q.header[1] };
          const found = await client.search(query, { uid: true });
          // "n:*" always matches the last message, even below n.
          return (found || []).filter((u) => q.uidAbove === undefined || u > q.uidAbove).sort((a, b) => a - b);
        },
        async source(uid) {
          const msg = await client.fetchOne(String(uid), { source: true, size: true }, { uid: true });
          if (!msg || !msg.source || (msg.size ?? 0) > MAX_SOURCE_BYTES) return null;
          return msg.source;
        },
        async append(folder, raw) {
          await client.append(folder, raw, ["\\Seen"]);
        },
        async sentFolder() {
          const list = await client.list();
          return list.find((f) => f.specialUse === "\\Sent")?.path ?? null;
        },
        async close() {
          await client.logout().catch(() => client.close());
        },
      };
    },
    async send(envelope, raw) {
      await assertPublicMailHost(cfg.smtpHost, allowTest);
      const t = nodemailer.createTransport({
        host: cfg.smtpHost, port: cfg.smtpPort, secure: cfg.smtpSecure, requireTLS: !cfg.smtpSecure,
        auth: { user: cfg.username, pass: cfg.password }, connectionTimeout: timeout, greetingTimeout: timeout, socketTimeout: timeout * 3,
      });
      try {
        const info = await t.sendMail({ envelope, raw });
        if (info.rejected?.length) throw new SmtpError(`Der Mailserver hat den Empfänger abgelehnt: ${info.rejected.join(", ")}`, { uncertain: false, permanent: true });
      } catch (error) {
        if (error instanceof SmtpError) throw error;
        const e = error as { responseCode?: number; code?: string; command?: string; message: string };
        // Rejected before or at DATA with a reply code: nothing was taken. Timeouts and resets after DATA may have been.
        if (e.responseCode) throw new SmtpError(`Mailserver lehnt ab (${e.responseCode}): ${e.message}`, { uncertain: false, permanent: e.responseCode >= 500 });
        if (e.code === "EAUTH") throw new SmtpError("Anmeldung am SMTP-Server fehlgeschlagen. Bitte Benutzer und Passwort prüfen.", { uncertain: false, permanent: true });
        if (e.code === "ECONNECTION" || e.code === "EDNS" || e.command === "CONN") throw new SmtpError(`SMTP-Server nicht erreichbar: ${e.message}`, { uncertain: false, permanent: false });
        throw new SmtpError(`Versand unklar: ${e.message}`, { uncertain: true, permanent: false });
      } finally {
        t.close();
      }
    },
    async verifySmtp() {
      await assertPublicMailHost(cfg.smtpHost, allowTest);
      const t = nodemailer.createTransport({ host: cfg.smtpHost, port: cfg.smtpPort, secure: cfg.smtpSecure, requireTLS: !cfg.smtpSecure, auth: { user: cfg.username, pass: cfg.password }, connectionTimeout: timeout, greetingTimeout: timeout });
      try {
        await t.verify();
      } finally {
        t.close();
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Mapping

const lower = (a: string) => a.trim().toLowerCase();

function addrs(value: AddressObject | AddressObject[] | undefined): MessageAddress[] {
  const list = Array.isArray(value) ? value : value ? [value] : [];
  return list.flatMap((o) => o.value).filter((v) => v.address).map((v) => ({ address: lower(v.address!), name: v.name || undefined }));
}

function ids(value: string | string[] | undefined): string[] {
  const raw = Array.isArray(value) ? value.join(" ") : value ?? "";
  return raw.match(/<[^<>\s]+>/g) ?? [];
}

/** Thread = first Message-ID of References, else In-Reply-To, else the mail's own Message-ID. */
export function threadKeyOf(parsed: Pick<ParsedMail, "references" | "inReplyTo" | "messageId">, fallback: string): string {
  const root = ids(parsed.references)[0] ?? ids(parsed.inReplyTo)[0] ?? ids(parsed.messageId)[0];
  return root ? `mail:${root.toLowerCase()}` : `mail:${fallback}`;
}

function htmlToText(html: string): string {
  return html.replace(/<style[\s\S]*?<\/style>/gi, "").replace(/<br\s*\/?>/gi, "\n").replace(/<\/p>/gi, "\n").replace(/<[^>]+>/g, "").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">");
}

/** Message id in SupportX: folder, UIDVALIDITY and UID, so a reply can find the mail again. */
export function externalId(folder: string, uidValidity: string, uid: number): string {
  return `imap:${encodeURIComponent(folder)}:${uidValidity}:${uid}`;
}

export function parseExternalId(id: string): { folder: string; uidValidity: string; uid: number } | null {
  const m = /^imap:([^:]+):(\d+):(\d+)$/.exec(id);
  return m ? { folder: decodeURIComponent(m[1]!), uidValidity: m[2]!, uid: Number(m[3]) } : null;
}

export async function mapImapMessage(raw: Buffer, id: string, resource: "inbox" | "sent", own: ReadonlyArray<string>): Promise<IngressMessage> {
  const parsed = await simpleParser(raw, { skipImageLinks: true, skipTextToHtml: true });
  const headers: Record<string, string> = {};
  for (const name of KEEP_HEADERS) {
    const line = parsed.headerLines.find((h) => h.key === name);
    if (line) headers[name] = line.line.slice(name.length + 1).trim().slice(0, 2000);
  }
  const from = addrs(parsed.from)[0] ?? { address: "unbekannt@invalid" };
  const outbound = resource === "sent" || own.includes(from.address);
  return {
    externalMessageId: id,
    internetMessageId: parsed.messageId || undefined,
    externalThreadKey: threadKeyOf(parsed, id),
    resource,
    direction: outbound ? "outbound" : "inbound",
    from,
    to: addrs(parsed.to),
    replyTo: addrs(parsed.replyTo),
    subject: parsed.subject ?? "",
    bodyText: (parsed.text || (parsed.html ? htmlToText(parsed.html) : "")).slice(0, 200_000),
    receivedAt: parsed.date ?? new Date(),
    headers,
    hasAttachments: parsed.attachments.some((a) => a.contentDisposition !== "inline"),
    aliasKeys: [],
  };
}

async function compose(mail: ConstructorParameters<typeof MailComposer>[0]): Promise<Buffer> {
  return new MailComposer(mail).compile().build();
}

// ---------------------------------------------------------------------------

export class ImapMailChannel implements MessageChannel {
  readonly kind = "imap_mail";
  readonly capabilities: ConnectorCapabilities = { receive: "configured", reply: "configured", attachments: "configured", pushNotifications: "not_implemented", sendReconciliation: "configured" };
  readonly ownAddresses: ReadonlyArray<string>;
  readonly #cfg: ImapMailConfig;
  readonly #t: MailTransport;

  constructor(cfg: ImapMailConfig) {
    for (const [k, v] of Object.entries({ address: cfg.address, username: cfg.username, imapHost: cfg.imapHost, smtpHost: cfg.smtpHost })) {
      if (!v?.trim()) throw new Error(`${k} fehlt.`);
    }
    for (const p of [cfg.imapPort, cfg.smtpPort]) if (!Number.isInteger(p) || p < 1 || p > 65535) throw new Error("Ungültiger Port.");
    if (!cfg.allowTestEndpoints && cfg.transport) throw new Error("Test-Transport nur im Testmodus.");
    this.#cfg = cfg;
    this.#t = cfg.transport ?? realTransport(cfg);
    this.ownAddresses = [cfg.address, ...(cfg.ownAddresses ?? [])].map(lower);
  }

  async #session<T>(fn: (s: ImapSession) => Promise<T>): Promise<T> {
    const s = await this.#t.imap();
    try {
      return await fn(s);
    } finally {
      await s.close().catch(() => undefined);
    }
  }

  async #sent(s: ImapSession): Promise<string | null> {
    return this.#cfg.sentFolder?.trim() || (await s.sentFolder());
  }

  async sync(cursors: Readonly<Record<string, string>>): Promise<SyncResult> {
    return this.#session(async (s) => {
      const messages: IngressMessage[] = [];
      const next: Record<string, string> = {};
      let reset = false;
      const sent = await this.#sent(s);
      const folders: Array<[string, "inbox" | "sent"]> = [["INBOX", "inbox"], ...(sent ? [[sent, "sent"] as [string, "sent"]] : [])];
      for (const [folder, resource] of folders) {
        const state = await s.open(folder);
        const [validity, last] = (cursors[folder] ?? "").split(":");
        let uids: number[];
        if (validity === state.uidValidity && last) uids = await s.search({ uidAbove: Number(last) });
        else {
          if (validity && validity !== state.uidValidity) reset = true;
          uids = await s.search({ since: new Date(Date.now() - (this.#cfg.initialSyncDays ?? 14) * 86_400_000) });
        }
        uids = uids.slice(0, MAX_PER_SYNC);
        let highest = validity === state.uidValidity && last ? Number(last) : 0;
        for (const uid of uids) {
          const raw = await s.source(uid);
          if (raw) messages.push(await mapImapMessage(raw, externalId(folder, state.uidValidity, uid), resource, this.ownAddresses));
          highest = Math.max(highest, uid);
        }
        // Nothing new on a first round: start after the newest existing UID.
        if (highest === 0) highest = Math.max(0, state.uidNext - 1);
        next[folder] = `${state.uidValidity}:${highest}`;
      }
      return { messages, removedExternalIds: [], cursors: next, cursorReset: reset };
    });
  }

  async #original(s: ImapSession, externalMessageId: string): Promise<ParsedMail | null> {
    const ref = parseExternalId(externalMessageId);
    if (!ref) return null;
    const state = await s.open(ref.folder);
    if (state.uidValidity !== ref.uidValidity) return null;
    const raw = await s.source(ref.uid);
    return raw ? simpleParser(raw, { skipImageLinks: true, skipTextToHtml: true }) : null;
  }

  async #deliver(s: ImapSession, mail: ConstructorParameters<typeof MailComposer>[0], to: string[]): Promise<ReplyOutcome> {
    const raw = await compose(mail);
    try {
      await this.#t.send({ from: this.#cfg.address, to }, raw);
    } catch (error) {
      if (error instanceof SmtpError) return error.uncertain ? { state: "uncertain", error: error.message } : { state: "rejected", error: error.message, retryable: !error.permanent };
      return { state: "uncertain", error: (error as Error).message };
    }
    // The mail is out; a failed copy into "Gesendet" must not turn it into a failure.
    const append = this.#cfg.appendSent ?? !providerFilesSent(this.#cfg.smtpHost);
    if (append) {
      const sent = await this.#sent(s).catch(() => null);
      if (sent) await s.append(sent, raw).catch(() => undefined);
    }
    return { state: "provider_accepted" };
  }

  async sendReply(request: ReplyRequest): Promise<ReplyOutcome> {
    let session: ImapSession;
    try {
      session = await this.#t.imap();
    } catch (error) {
      return { state: "rejected", error: `Postfach nicht erreichbar: ${(error as Error).message}. Es wurde nichts verschickt.`, retryable: true };
    }
    try {
      const attachments = request.attachments?.map((a) => ({ filename: a.name, contentType: a.contentType, content: a.data }));
      const base = { from: this.#cfg.address, text: request.bodyText, headers: { [OUTBOX_HEADER]: request.outboxMarker }, ...(attachments?.length ? { attachments } : {}) };
      if (request.newMail) return await this.#deliver(session, { ...base, to: request.newMail.to, subject: request.newMail.subject }, [request.newMail.to]);
      const original = await this.#original(session, request.inReplyToExternalId).catch(() => null);
      if (!original) return { state: "rejected", error: "Die Kundenmail ist im Postfach nicht mehr zu finden (verschoben oder gelöscht). Es wurde nichts verschickt.", retryable: false };
      const to = addrs(original.replyTo)[0] ?? addrs(original.from)[0];
      if (!to || this.ownAddresses.includes(to.address)) return { state: "rejected", error: "Die Kundenmail hat keine Absenderadresse, an die geantwortet werden kann.", retryable: false };
      const subject = /^re:/i.test(original.subject ?? "") ? original.subject! : `Re: ${original.subject ?? ""}`.trim();
      const refs = [...ids(original.references), ...ids(original.messageId)].slice(-20);
      return await this.#deliver(session, { ...base, to: to.address, subject, inReplyTo: original.messageId, references: refs.join(" ") }, [to.address]);
    } finally {
      await session.close().catch(() => undefined);
    }
  }

  async forwardMessage(request: ForwardRequest): Promise<ReplyOutcome> {
    let session: ImapSession;
    try {
      session = await this.#t.imap();
    } catch (error) {
      return { state: "rejected", error: `Postfach nicht erreichbar: ${(error as Error).message}`, retryable: true };
    }
    try {
      const headers = { [OUTBOX_HEADER]: request.marker };
      if (request.mode === "text") {
        const attachments = request.attachments?.map((a) => ({ filename: a.name, contentType: a.contentType, content: a.data }));
        return await this.#deliver(session, { from: this.#cfg.address, to: [...request.to], subject: request.subject, text: request.bodyText, headers, ...(attachments?.length ? { attachments } : {}) }, [...request.to]);
      }
      const ref = parseExternalId(request.externalMessageId);
      if (!ref) return { state: "rejected", error: "Mail nicht gefunden.", retryable: false };
      const state = await session.open(ref.folder);
      const raw = state.uidValidity === ref.uidValidity ? await session.source(ref.uid) : null;
      if (!raw) return { state: "rejected", error: "Die Mail ist im Postfach nicht mehr zu finden.", retryable: false };
      const parsed = await simpleParser(raw, { skipImageLinks: true, skipTextToHtml: true });
      // The original goes along unchanged as an attached .eml (keeps body and files).
      return await this.#deliver(session, {
        from: this.#cfg.address, to: [...request.to], subject: `Fwd: ${parsed.subject ?? ""}`.trim(), text: request.comment || "Weitergeleitete Nachricht im Anhang.", headers,
        attachments: [{ filename: "weitergeleitete-nachricht.eml", contentType: "message/rfc822", content: raw }],
      }, [...request.to]);
    } finally {
      await session.close().catch(() => undefined);
    }
  }

  async reconcileReply(marker: string): Promise<ReconcileOutcome> {
    try {
      return await this.#session(async (s) => {
        const sent = await this.#sent(s);
        if (!sent) return { state: "unknown", error: "Kein Gesendet-Ordner gefunden." } as const;
        const state = await s.open(sent);
        const found = await s.search({ header: [OUTBOX_HEADER, marker] });
        const uid = found.at(-1);
        return uid ? ({ state: "found", externalMessageId: externalId(sent, state.uidValidity, uid) } as const) : ({ state: "not_found" } as const);
      });
    } catch (error) {
      return { state: "unknown", error: (error as Error).message };
    }
  }

  async #attachments(externalMessageId: string) {
    return this.#session(async (s) => (await this.#original(s, externalMessageId))?.attachments.filter((a) => a.contentDisposition !== "inline") ?? []);
  }

  async listAttachments(externalMessageId: string): Promise<AttachmentInfo[]> {
    return (await this.#attachments(externalMessageId)).map((a, i) => ({ id: String(i), name: a.filename ?? "Anhang", contentType: a.contentType.toLowerCase(), size: a.size }));
  }

  async getAttachment(externalMessageId: string, _threadKey: string, attachmentId: string): Promise<AttachmentFile> {
    const a = (await this.#attachments(externalMessageId))[Number(attachmentId)];
    if (!a) throw new Error("Anhang nicht gefunden.");
    return { id: attachmentId, name: a.filename ?? "Anhang", contentType: a.contentType.toLowerCase(), size: a.content.length, data: a.content };
  }

  async checkAccess(): Promise<{ ok: boolean; detail: string }> {
    try {
      const sent = await this.#session(async (s) => {
        await s.open("INBOX");
        return this.#sent(s);
      });
      await this.#t.verifySmtp();
      return { ok: true, detail: `IMAP und SMTP erreichbar, Anmeldung in Ordnung. Gesendet-Ordner: ${sent ?? "nicht gefunden (gesendete Mails werden dann nicht abgeglichen)"}.` };
    } catch (error) {
      return { ok: false, detail: (error as Error).message };
    }
  }
}
