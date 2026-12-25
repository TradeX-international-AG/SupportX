import type { CarrierEvent, CarrierStatusCode, CarrierTrackingResult } from "../../core/carrier-tracking.ts";
import { clientCredentialsToken, forgetToken } from "../carriers/oauth-token.ts";
import { assertAllowedEndpoint, HttpError, requestJson } from "../http.ts";

/**
 * GLS Track and Trace API V1 (GLS Developer Portal, dev-portal.gls-group.net), read only.
 *
 *   POST {base}/oauth2/v2/token                                 Basic client_id:client_secret, grant_type=client_credentials
 *   GET  {base}/track-and-trace-v1/tracking/simple/trackids/{n}  Authorization: Bearer …
 *
 * The answer is { parcels: [{ requested, unitno, status, statusDateTime, events[] }] }
 * with status PREADVICE/PLANNEDPICKUP/INPICKUP (announced), INTRANSIT/INWAREHOUSE/
 * INDELIVERY, DELIVERED/DELIVEREDPS (parcel shop)/FINAL, NOTDELIVERED/NOTPICKEDUP,
 * CANCELED. An unknown number comes back as a parcel with errorCode (E_404_01). A
 * portal account has 500 calls a day by default; more on request at GLS. Field
 * names follow karrio's fixtures (github.com/karrioapi/karrio, connector "gls");
 * not yet checked against a live GLS app.
 */

export const GLS_URL = "https://api.gls-group.net";
const OFFICIAL_HOSTS = new Set(["api.gls-group.net", "api-sandbox.gls-group.net"]);

export function isOfficialGlsHost(url: URL): boolean {
  return OFFICIAL_HOSTS.has(url.hostname);
}

export interface GlsConfig {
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

export function mapGlsStatus(status: string | undefined): CarrierStatusCode {
  switch (status?.toUpperCase()) {
    case "PREADVICE":
    case "PLANNEDPICKUP":
    case "INPICKUP":
      return "pre-transit";
    case "INTRANSIT":
    case "INWAREHOUSE":
    case "INDELIVERY":
      return "transit";
    case "DELIVERED":
    case "DELIVEREDPS":
    case "FINAL":
      return "delivered";
    case "NOTDELIVERED":
    case "NOTPICKEDUP":
      return "failure";
    default:
      return "unknown";
  }
}

/** "2024-10-11T15:24:57+0200" → "2024-10-11T15:24:57+02:00" (readable by Date). */
function iso(v: unknown): string | undefined {
  const s = str(v);
  return s?.replace(/([+-]\d{2})(\d{2})$/, "$1:$2");
}

function event(v: unknown): CarrierEvent {
  const e = obj(v);
  const parts = [str(e.city), str(e.country)].filter(Boolean);
  return { at: iso(e.eventDateTime), description: str(e.description), location: parts.length ? parts.join(", ") : undefined };
}

/** Map one parcel of the answer. Exported for contract tests with synthetic fixtures. */
export function mapGlsParcel(trackingNumber: string, parcel: unknown, fetchedAt: string): CarrierTrackingResult {
  const p = obj(parcel);
  if (p.errorCode || !str(p.status)) return { carrier: "gls", trackingNumber, state: "not_found", events: [], fetchedAt };
  const events = arr(p.events).map(event).sort((a, b) => (b.at ?? "").localeCompare(a.at ?? "")).slice(0, 30);
  const status = str(p.status)!.toUpperCase();
  const statusCode = mapGlsStatus(status);
  const statusAt = iso(p.statusDateTime) ?? events[0]?.at;
  return {
    carrier: "gls",
    trackingNumber,
    state: "found",
    statusCode,
    status: status === "DELIVEREDPS" ? "im Paketshop zugestellt" : status,
    description: events[0]?.description,
    statusAt,
    location: events[0]?.location,
    ...(statusCode === "delivered" && statusAt ? { deliveredAt: statusAt } : {}),
    events,
    fetchedAt,
  };
}

export class GlsTrackingClient {
  private readonly base: URL;
  private readonly clientId: string;
  private readonly clientSecret: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl?: typeof fetch;

  constructor(config: GlsConfig) {
    this.clientId = config.clientId.trim();
    this.clientSecret = config.clientSecret.trim();
    if (!this.clientId || !this.clientSecret) throw new Error("Für GLS fehlen Client ID oder Client Secret.");
    this.base = assertAllowedEndpoint(config.apiUrl ?? GLS_URL, config.allowTestEndpoints, isOfficialGlsHost);
    this.timeoutMs = config.timeoutMs ?? 15_000;
    this.fetchImpl = config.fetchImpl;
  }

  private url(path: string): URL {
    return new URL(`${this.base.pathname.replace(/\/+$/, "")}${path}`, this.base);
  }

  private token(): Promise<string> {
    return clientCredentialsToken({ tokenUrl: this.url("/oauth2/v2/token"), clientId: this.clientId, clientSecret: this.clientSecret, carrier: "GLS", timeoutMs: this.timeoutMs, fetchImpl: this.fetchImpl });
  }

  async track(trackingNumber: string, opts: { now?: Date } = {}): Promise<CarrierTrackingResult> {
    const fetchedAt = (opts.now ?? new Date()).toISOString();
    const token = await this.token();
    try {
      const body = await requestJson(this.url(`/track-and-trace-v1/tracking/simple/trackids/${encodeURIComponent(trackingNumber)}`), {
        method: "GET",
        headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
        timeoutMs: this.timeoutMs,
        fetchImpl: this.fetchImpl,
      });
      const parcels = arr(obj(body).parcels).map(obj);
      const hit = parcels.find((p) => str(p.requested)?.toUpperCase() === trackingNumber || str(p.unitno)?.toUpperCase() === trackingNumber) ?? parcels[0];
      return mapGlsParcel(trackingNumber, hit, fetchedAt);
    } catch (error) {
      if (error instanceof HttpError && error.status === 404) return { carrier: "gls", trackingNumber, state: "not_found", events: [], fetchedAt };
      if (error instanceof HttpError && error.status === 401) forgetToken(this.url("/oauth2/v2/token"), this.clientId, this.clientSecret);
      throw error;
    }
  }

  async checkAccess(): Promise<{ ok: boolean; detail: string }> {
    try {
      await this.token();
      return { ok: true, detail: "GLS hat den Zugang angenommen." };
    } catch (error) {
      return { ok: false, detail: (error as Error).message };
    }
  }
}
