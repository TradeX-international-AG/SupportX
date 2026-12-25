import { createHash } from "node:crypto";
import { HttpError, requestJson } from "../http.ts";

/**
 * OAuth 2.0 client-credentials token for the parcel services (UPS, GLS), kept in
 * memory per endpoint and client id until shortly before it runs out. Nothing is
 * stored in the database; a restart simply asks for a new token.
 */

interface Cached {
  token: string;
  expiresAt: number;
}

const cache = new Map<string, Cached>();
/** Ask for a new token this long before the old one runs out. */
const MARGIN_MS = 5 * 60_000;

export interface TokenRequest {
  tokenUrl: URL;
  clientId: string;
  clientSecret: string;
  /** Name for messages, e.g. "UPS". */
  carrier: string;
  timeoutMs: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

export async function clientCredentialsToken(req: TokenRequest): Promise<string> {
  const now = (req.now ?? Date.now)();
  // A changed secret must not reuse the old token (only a hash of it is kept).
  const key = cacheKey(req.tokenUrl, req.clientId, req.clientSecret);
  const hit = cache.get(key);
  if (hit && hit.expiresAt - MARGIN_MS > now) return hit.token;
  let body: unknown;
  try {
    body = await requestJson(req.tokenUrl, {
      method: "POST",
      headers: {
        Authorization: `Basic ${Buffer.from(`${req.clientId}:${req.clientSecret}`).toString("base64")}`,
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: "grant_type=client_credentials",
      timeoutMs: req.timeoutMs,
      fetchImpl: req.fetchImpl,
    });
  } catch (error) {
    // 400 invalid_client / 401: the client id or secret is not accepted.
    if (error instanceof HttpError && (error.status === 400 || error.status === 401 || error.status === 403)) {
      throw new HttpError(`${req.carrier} lehnt die Zugangsdaten ab (${error.message}).`, 401, false);
    }
    throw error;
  }
  const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const token = typeof b.access_token === "string" ? b.access_token : "";
  if (!token) throw new HttpError(`${req.carrier} hat kein Zugangstoken geliefert.`, 502, true);
  const seconds = Number(b.expires_in);
  cache.set(key, { token, expiresAt: now + (Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 30 * 60_000) });
  return token;
}

function cacheKey(tokenUrl: URL, clientId: string, clientSecret: string): string {
  return `${tokenUrl.href}|${clientId}|${createHash("sha256").update(clientSecret).digest("hex")}`;
}

/** Forget a token (after the carrier refused it). */
export function forgetToken(tokenUrl: URL, clientId: string, clientSecret: string): void {
  cache.delete(cacheKey(tokenUrl, clientId, clientSecret));
}
