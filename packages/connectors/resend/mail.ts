import { assertAllowedEndpoint, HttpError, requestJson } from "../http.ts";

/**
 * Resend e-mail API (https://resend.com/docs/api-reference), used by SendX to send
 * a shipping label to a logistics partner. Not used for customer replies, which
 * keep going through the connected mailbox.
 *
 *   POST https://api.resend.com/emails
 *     Authorization: Bearer re_…; Idempotency-Key: <key> (same key + same body within
 *     24 h returns the first answer without sending again)
 *     { from: "Name <a@b>", to: [...], subject, text, attachments: [{ filename, content (base64) }] }
 *   200: { id }
 *   GET  /domains: list of domains; a key with "sending access" only gets
 *     401 { name: "restricted_api_key" }, which still means the key is valid.
 */

export const RESEND_URL = "https://api.resend.com";

export interface ResendConfig {
  apiKey: string;
  /** Test doubles only with allowTestEndpoints. */
  apiUrl?: string;
  allowTestEndpoints: boolean;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export interface ResendMail {
  from: string;
  to: string[];
  subject: string;
  text: string;
  attachments: Array<{ filename: string; content: Buffer }>;
}

export function validResendKey(key: string): boolean {
  return /^re_[A-Za-z0-9_]{8,200}$/.test(key.trim());
}

export class ResendClient {
  private readonly base: string;
  private readonly key: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl?: typeof fetch;

  constructor(config: ResendConfig) {
    const key = config.apiKey.trim();
    if (!validResendKey(key)) throw new Error("Der Resend-API-Key hat nicht das erwartete Format (beginnt mit „re_“).");
    const url = assertAllowedEndpoint(config.apiUrl ?? RESEND_URL, config.allowTestEndpoints, (u) => u.hostname === "api.resend.com");
    this.base = url.toString().replace(/\/+$/, "");
    this.key = key;
    this.timeoutMs = config.timeoutMs ?? 30_000;
    this.fetchImpl = config.fetchImpl;
  }

  /** Sends once. An unclear outcome (timeout, 5xx) is HttpError with `uncertain`. */
  async send(mail: ResendMail, idempotencyKey: string): Promise<{ id: string }> {
    const body = {
      from: mail.from,
      to: mail.to,
      subject: mail.subject,
      text: mail.text,
      attachments: mail.attachments.map((a) => ({ filename: a.filename, content: a.content.toString("base64") })),
    };
    let res: { id?: unknown } | null;
    try {
      res = (await requestJson(`${this.base}/emails`, {
        method: "POST",
        headers: { Authorization: `Bearer ${this.key}`, "Idempotency-Key": idempotencyKey, Accept: "application/json" },
        body: JSON.stringify(body),
        timeoutMs: this.timeoutMs,
        fetchImpl: this.fetchImpl,
      })) as { id?: unknown } | null;
    } catch (error) {
      // 409 on an idempotency key: the same key is in use or was used (the first mail may be out).
      if (error instanceof HttpError && error.status === 409) throw new HttpError(error.message, 409, false, true);
      throw error;
    }
    const id = typeof res?.id === "string" ? res.id : "";
    if (!id) throw new HttpError("Resend hat keine Nachrichten-ID zurückgegeben.", 0, false, true);
    return { id };
  }

  /** Key check without sending anything. */
  async checkAccess(): Promise<{ ok: boolean; detail: string }> {
    try {
      const res = (await requestJson(`${this.base}/domains`, { method: "GET", headers: { Authorization: `Bearer ${this.key}`, Accept: "application/json" }, timeoutMs: this.timeoutMs, fetchImpl: this.fetchImpl })) as { data?: Array<{ name?: string; status?: string }> } | null;
      const domains = (res?.data ?? []).map((d) => `${d.name ?? "?"} (${d.status ?? "?"})`);
      return { ok: true, detail: domains.length ? `Key gültig. Domains: ${domains.join(", ")}.` : "Key gültig, aber noch keine Domain bei Resend eingerichtet." };
    } catch (error) {
      const e = error as HttpError;
      if (e instanceof HttpError && e.status === 401 && /restricted/i.test(e.message)) return { ok: true, detail: "Key gültig (nur Senderecht, Domains nicht lesbar)." };
      if (e instanceof HttpError && (e.status === 401 || e.status === 403)) return { ok: false, detail: "Resend lehnt den API-Key ab. Bitte einen gültigen Key eintragen." };
      return { ok: false, detail: e.message };
    }
  }
}
