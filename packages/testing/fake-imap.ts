import type { FolderState, ImapSession, MailTransport } from "../connectors/imap/imap-mail.ts";
import { SmtpError } from "../connectors/imap/imap-mail.ts";

/**
 * In-memory IMAP/SMTP mailbox for tests. Not a live integration: it only models the
 * parts the adapter uses (UIDs, UIDVALIDITY, SINCE/UID/HEADER search, append, send).
 */
export interface FakeMailbox extends MailTransport {
  readonly sent: Array<{ from: string; to: string[]; raw: string }>;
  folders: Map<string, { uidValidity: string; next: number; messages: Map<number, { raw: Buffer; date: Date }> }>;
  /** Deliver a raw RFC 5322 mail into a folder; returns its UID. */
  deliver(folder: string, raw: string, date?: Date): number;
  /** Simulate a server that renumbered the folder. */
  resetValidity(folder: string): void;
  /** Next SMTP send fails like this. */
  failNextSend: null | { uncertain: boolean; permanent: boolean };
  /** Simulate a provider that files sent mail itself (like Gmail). */
  serverFilesSent: boolean;
  sessions: number;
}

export function fakeMailbox(opts: { sentFolder?: string | null } = {}): FakeMailbox {
  const sentName = opts.sentFolder === undefined ? "Gesendet" : opts.sentFolder;
  let validity = 1000;
  const folder = () => ({ uidValidity: String(++validity), next: 1, messages: new Map<number, { raw: Buffer; date: Date }>() });
  const folders = new Map([["INBOX", folder()], ...(sentName ? [[sentName, folder()] as const] : [])]);
  const put = (name: string, raw: Buffer, date = new Date()) => {
    const f = folders.get(name);
    if (!f) throw new Error(`Ordner ${name} fehlt.`);
    const uid = f.next++;
    f.messages.set(uid, { raw, date });
    return uid;
  };
  const box: FakeMailbox = {
    sent: [],
    folders,
    failNextSend: null,
    serverFilesSent: false,
    sessions: 0,
    deliver: (name, raw, date) => put(name, Buffer.from(raw.replace(/\r?\n/g, "\r\n")), date),
    resetValidity(name) {
      const old = folders.get(name)!;
      const f = folder();
      for (const m of old.messages.values()) f.messages.set(f.next++, m);
      folders.set(name, f);
    },
    async imap(): Promise<ImapSession> {
      box.sessions++;
      let current: string | null = null;
      const cur = () => {
        const f = current ? folders.get(current) : undefined;
        if (!f) throw new Error("Kein Ordner geöffnet.");
        return f;
      };
      return {
        async open(name): Promise<FolderState> {
          const f = folders.get(name);
          if (!f) throw new Error(`Ordner ${name} nicht gefunden.`);
          current = name;
          return { uidValidity: f.uidValidity, uidNext: f.next };
        },
        async search(q) {
          const f = cur();
          return [...f.messages.entries()].filter(([uid, m]) => {
            if (q.uidAbove !== undefined && uid <= q.uidAbove) return false;
            if (q.since && m.date < q.since) return false;
            if (q.header) {
              const head = m.raw.toString("utf8").split("\r\n\r\n")[0]!.toLowerCase();
              if (!head.includes(`${q.header[0].toLowerCase()}: ${q.header[1].toLowerCase()}`)) return false;
            }
            return true;
          }).map(([uid]) => uid).sort((a, b) => a - b);
        },
        async source(uid) {
          return cur().messages.get(uid)?.raw ?? null;
        },
        async append(name, raw) {
          put(name, raw);
        },
        async sentFolder() {
          return sentName;
        },
        async close() {},
      };
    },
    async send(envelope, raw) {
      const fail = box.failNextSend;
      box.failNextSend = null;
      if (fail) {
        // An uncertain failure means the server may have taken the mail anyway.
        if (fail.uncertain && sentName && box.serverFilesSent) put(sentName, raw);
        throw new SmtpError(fail.uncertain ? "Verbindung nach dem Senden abgebrochen" : "550 Empfänger abgelehnt", fail);
      }
      box.sent.push({ from: envelope.from, to: envelope.to, raw: raw.toString("utf8") });
      if (box.serverFilesSent && sentName) put(sentName, raw);
    },
    async verifySmtp() {},
  };
  return box;
}

/** A plain customer mail as the raw source an IMAP server returns. */
export function rawMail(m: { from: string; to: string; subject: string; body: string; messageId: string; inReplyTo?: string; references?: string; replyTo?: string; date?: Date; headers?: Record<string, string> }): string {
  return [
    `From: ${m.from}`,
    `To: ${m.to}`,
    ...(m.replyTo ? [`Reply-To: ${m.replyTo}`] : []),
    `Subject: ${m.subject}`,
    `Message-ID: ${m.messageId}`,
    ...(m.inReplyTo ? [`In-Reply-To: ${m.inReplyTo}`] : []),
    ...(m.references ? [`References: ${m.references}`] : []),
    ...Object.entries(m.headers ?? {}).map(([k, v]) => `${k}: ${v}`),
    `Date: ${(m.date ?? new Date()).toUTCString()}`,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    "",
    m.body,
    "",
  ].join("\n");
}
