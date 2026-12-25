import type { CarrierEvent, CarrierStatusCode, CarrierTrackingResult } from "../../core/carrier-tracking.ts";
import { clientCredentialsToken, forgetToken } from "../carriers/oauth-token.ts";
import { assertAllowedEndpoint, HttpError, requestJson } from "../http.ts";

/**
 * UPS Tracking API (developer.ups.com), read only.
 *
 *   POST {base}/security/v1/oauth/token          Basic client_id:client_secret, grant_type=client_credentials
 *   GET  {base}/api/track/v1/details/{number}?locale=de_DE&returnSignature=false
 *        Authorization: Bearer …, transId (≤ 32 characters), transactionSrc
 *
 * The answer is trackResponse.shipment[0].package[0] with currentStatus and
 * activity[] (newest first), each with status.type: M/MV manifest only, P pickup,
 * I in transit, O out for delivery, D delivered, X exception, RS returned to the
 * sender. date is YYYYMMDD, time HHMMSS (local time of the scan). An unknown number
 * answers a warning TW0001 ("Tracking Information Not Found") or HTTP 404 with
 * response.errors[]. A free UPS developer app may track any UPS number. Field names
 * follow UPS's published OpenAPI and karrio's fixtures (github.com/karrioapi/karrio,
 * connector "ups"); not yet checked against a live UPS app.
 */

export const UPS_URL = "https://onlinetools.ups.com";
const OFFICIAL_HOSTS = new Set(["onlinetools.ups.com", "wwwcie.ups.com"]);

export function isOfficialUpsHost(url: URL): boolean {
  return OFFICIAL_HOSTS.has(url.hostname);
}

/** A UPS parcel number: 1Z + 16 letters/digits. */
export const UPS_FORMAT = /^1Z[0-9A-Z]{16}$/;

export interface UpsConfig {
  clientId: string;
  clientSecret: string;
  apiUrl?: string;
  allowTestEndpoints: boolean;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);

/** UPS status type on DHL's five codes, plus the return flag. */
export function mapUpsStatus(type: string | undefined, code?: string): { statusCode: CarrierStatusCode; returnFlag?: boolean } {
  if (type === "RS" || code === "RS") return { statusCode: "delivered", returnFlag: true };
  switch (type) {
    case "M":
    case "MV":
      return { statusCode: "pre-transit" };
    case "P":
    case "I":
    case "O":
      return { statusCode: "transit" };
    case "D":
      return { statusCode: "delivered" };
    case "X":
      return { statusCode: "failure" };
    default:
      return { statusCode: "unknown" };
  }
}

/** "20261224" + "143000" → ISO without zone (UPS gives local scan time). */
function when(date: string | undefined, time: string | undefined): string | undefined {
  if (!date || !/^\d{8}$/.test(date)) return undefined;
  const d = `${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6, 8)}`;
  return time && /^\d{6}$/.test(time) ? `${d}T${time.slice(0, 2)}:${time.slice(2, 4)}:${time.slice(4, 6)}` : d;
}

function place(v: unknown): string | undefined {
  const a = obj(obj(obj(v).location).address);
  const parts = [str(a.city), str(a.countryCode) ?? str(a.country)].filter(Boolean);
  return parts.length ? parts.join(", ") : undefined;
}

function event(v: unknown): CarrierEvent {
  const e = obj(v);
  const s = obj(e.status);
  const mapped = mapUpsStatus(str(s.type), str(s.code));
  return { at: when(str(e.date), str(e.time)), ...(mapped.statusCode !== "unknown" ? { statusCode: mapped.statusCode } : {}), description: str(s.description), location: place(e) };
}

/** Map one details answer. Exported for contract tests with synthetic fixtures. */
export function mapUpsResponse(trackingNumber: string, body: unknown, fetchedAt: string): CarrierTrackingResult {
  const shipment = obj(arr(obj(obj(body).trackResponse).shipment)[0]);
  const pkg = obj(arr(shipment.package)[0]);
  const activity = arr(pkg.activity);
  if (!activity.length && !str(obj(pkg.currentStatus).type)) return { carrier: "ups", trackingNumber, state: "not_found", events: [], fetchedAt };
  const events = activity.map(event).slice(0, 30);
  const latest = obj(activity[0]);
  const current = obj(pkg.currentStatus);
  const type = str(current.type) ?? str(obj(latest.status).type);
  const { statusCode, returnFlag } = mapUpsStatus(type, str(current.code) ?? str(obj(latest.status).code));
  const statusAt = events[0]?.at;
  const eta = arr(pkg.deliveryDate).map(obj).find((d) => str(d.type) !== "DEL");
  const delivered = arr(pkg.deliveryDate).map(obj).find((d) => str(d.type) === "DEL");
  return {
    carrier: "ups",
    trackingNumber,
    state: "found",
    statusCode,
    status: str(current.simplifiedTextDescription),
    description: str(current.description) ?? events[0]?.description,
    statusAt,
    location: events[0]?.location,
    ...(statusCode === "delivered" ? { deliveredAt: when(str(delivered?.date), undefined) ?? statusAt } : {}),
    ...(returnFlag ? { returnFlag } : {}),
    service: str(obj(pkg.service).description),
    ...(statusCode !== "delivered" && eta ? { estimatedDelivery: when(str(eta.date), undefined) } : {}),
    events,
    fetchedAt,
  };
}

function notFound(body: unknown): boolean {
  const warnings = arr(obj(arr(obj(obj(body).trackResponse).shipment)[0]).warnings).map(obj);
  return warnings.some((w) => str(w.code) === "TW0001");
}

export class UpsTrackingClient {
  private readonly base: URL;
  private readonly clientId: string;
  private readonly clientSecret: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl?: typeof fetch;

  constructor(config: UpsConfig) {
    this.clientId = config.clientId.trim();
    this.clientSecret = config.clientSecret.trim();
    if (!this.clientId || !this.clientSecret) throw new Error("Für UPS fehlen Client ID oder Client Secret.");
    this.base = assertAllowedEndpoint(config.apiUrl ?? UPS_URL, config.allowTestEndpoints, isOfficialUpsHost);
    this.timeoutMs = config.timeoutMs ?? 15_000;
    this.fetchImpl = config.fetchImpl;
  }

  private url(path: string): URL {
    return new URL(`${this.base.pathname.replace(/\/+$/, "")}${path}`, this.base);
  }

  private token(): Promise<string> {
    return clientCredentialsToken({ tokenUrl: this.url("/security/v1/oauth/token"), clientId: this.clientId, clientSecret: this.clientSecret, carrier: "UPS", timeoutMs: this.timeoutMs, fetchImpl: this.fetchImpl });
  }

  /** Status of one parcel. An unknown number is an answer, not an error. */
  async track(trackingNumber: string, opts: { now?: Date } = {}): Promise<CarrierTrackingResult> {
    const fetchedAt = (opts.now ?? new Date()).toISOString();
    const url = this.url(`/api/track/v1/details/${encodeURIComponent(trackingNumber)}`);
    url.searchParams.set("locale", "de_DE");
    url.searchParams.set("returnSignature", "false");
    const token = await this.token();
    try {
      const body = await requestJson(url, {
        method: "GET",
        headers: { Authorization: `Bearer ${token}`, Accept: "application/json", transId: crypto.randomUUID().replace(/-/g, ""), transactionSrc: "supportx" },
        timeoutMs: this.timeoutMs,
        fetchImpl: this.fetchImpl,
      });
      if (notFound(body)) return { carrier: "ups", trackingNumber, state: "not_found", events: [], fetchedAt };
      return mapUpsResponse(trackingNumber, body, fetchedAt);
    } catch (error) {
      if (error instanceof HttpError && error.status === 404) return { carrier: "ups", trackingNumber, state: "not_found", events: [], fetchedAt };
      if (error instanceof HttpError && error.status === 401) forgetToken(this.url("/security/v1/oauth/token"), this.clientId, this.clientSecret);
      throw error;
    }
  }

  /** Access check: only the token request, no parcel. */
  async checkAccess(): Promise<{ ok: boolean; detail: string }> {
    try {
      await this.token();
      return { ok: true, detail: "UPS hat den Zugang angenommen." };
    } catch (error) {
      return { ok: false, detail: (error as Error).message };
    }
  }
}
