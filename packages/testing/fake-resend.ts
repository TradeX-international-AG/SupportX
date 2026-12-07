import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * Local stand-in for the Resend e-mail API (POST /emails, GET /domains), built from
 * the documented shapes: Bearer key, Idempotency-Key (same key = same answer, no
 * second mail), answer { id }. Synthetic data only; nothing is delivered.
 */
export interface FakeResendMail {
  id: string;
  from: string;
  to: string[];
  subject: string;
  text: string;
  attachments: Array<{ filename: string; content: string }>;
  idempotencyKey: string | null;
}

export interface FakeResend {
  url: string;
  /** Mails actually "sent" (an idempotent repeat adds nothing). */
  sent: FakeResendMail[];
  posts: number;
  /** The next POST records the mail, then answers 502 (an unclear answer). */
  failAfterSend: boolean;
  /** The key only has sending access: GET /domains answers 401 restricted_api_key. */
  restricted: boolean;
  /** The next POST /emails is accepted (counted as sent) but answered with this raw response. */
  answerNext: { status: number; body: string; contentType?: string } | null;
  close(): Promise<void>;
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

export async function startFakeResend(opts: { apiKey: string }): Promise<FakeResend> {
  const sent: FakeResendMail[] = [];
  const byKey = new Map<string, { id: string; body: string }>();
  const state: { posts: number; failAfterSend: boolean; restricted: boolean; answerNext: FakeResend["answerNext"] } = { posts: 0, failAfterSend: false, restricted: false, answerNext: null };
  let n = 1;
  const server = createServer(async (req, res) => {
    const body = await readBody(req);
    const send = (status: number, b: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(b));
    };
    const url = new URL(req.url ?? "/", "http://localhost");
    if (req.headers.authorization !== `Bearer ${opts.apiKey}`) return send(401, { statusCode: 401, name: "validation_error", message: "API key is invalid" });
    if (req.method === "GET" && url.pathname === "/domains") {
      if (state.restricted) return send(401, { statusCode: 401, name: "restricted_api_key", message: "This API key is restricted to only send emails" });
      return send(200, { object: "list", data: [{ id: "d1", name: "example.invalid", status: "verified" }] });
    }
    if (req.method === "POST" && url.pathname === "/emails") {
      state.posts++;
      const key = (req.headers["idempotency-key"] as string | undefined) ?? null;
      if (key && byKey.has(key)) {
        const prev = byKey.get(key)!;
        if (prev.body !== body) return send(409, { statusCode: 409, name: "invalid_idempotent_request", message: "Same idempotency key used with a different request payload." });
        return send(200, { id: prev.id });
      }
      const b = JSON.parse(body || "{}") as Omit<FakeResendMail, "id" | "idempotencyKey">;
      if (!b.from || !Array.isArray(b.to) || !b.to.length || !b.subject) return send(422, { statusCode: 422, name: "validation_error", message: "Missing from, to or subject" });
      const id = `fake-mail-${n++}`;
      sent.push({ id, from: b.from, to: b.to, subject: b.subject, text: b.text, attachments: b.attachments ?? [], idempotencyKey: key });
      if (key) byKey.set(key, { id, body });
      if (state.answerNext) {
        const a = state.answerNext;
        state.answerNext = null;
        res.writeHead(a.status, { "content-type": a.contentType ?? "application/json" });
        return res.end(a.body);
      }
      if (state.failAfterSend) {
        state.failAfterSend = false;
        return send(502, { statusCode: 502, name: "internal_server_error", message: "Bad gateway" });
      }
      return send(200, { id });
    }
    return send(404, { statusCode: 404, name: "not_found", message: "Not found" });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    sent,
    get posts() { return state.posts; },
    get failAfterSend() { return state.failAfterSend; },
    set failAfterSend(v: boolean) { state.failAfterSend = v; },
    get restricted() { return state.restricted; },
    set restricted(v: boolean) { state.restricted = v; },
    get answerNext() { return state.answerNext; },
    set answerNext(v) { state.answerNext = v; },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
