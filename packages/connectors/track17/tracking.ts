import type { CarrierEvent, CarrierStatusCode, CarrierTrackingResult } from "../../core/carrier-tracking.ts";
import { assertAllowedEndpoint, HttpError, requestJson } from "../http.ts";

/**
 * 17TRACK Tracking API (api.17track.net, v2.4), read only: the status of parcels of
 * any carrier (DPD, GLS, Hermes, UPS, Post …) through one API. The carrier is
 * detected from the number.
 *
 *   POST {base}/gettrackinfo   [{ "number": "…" }]   → data.accepted[] / data.rejected[]
 *   POST {base}/register       [{ "number": "…" }]   → 17TRACK starts tracking the number
 *   Header: 17token: <security key of the 17TRACK account>
 *
 * A number has to be registered once (costs one unit of the account's quota; later
 * updates are free); until 17TRACK has fetched it from the carrier, gettrackinfo
 * rejects it with -18019909 ("no tracking info yet"). Unregistered numbers are
 * rejected with -18019902. Errors come as HTTP 200 with a negative `code`; a wrong
 * key is -18010002. Statuses: NotFound, InfoReceived, InTransit, Expired,
 * AvailableForPickup, OutForDelivery, DeliveryFailure, Delivered, Exception
 * (sub-status Exception_Returning / Exception_Returned for returns to the sender).
 * Field names follow the published v2.x responses; not yet checked against a live
 * account (only synthetic fixtures, packages/testing/fake-track17.ts).
 */

export const TRACK17_URL = "https://api.17track.net/track/v2.4";
const OFFICIAL_HOSTS = new Set(["api.17track.net"]);

export const TRACK17_NOT_REGISTERED = -18019902;
export const TRACK17_ALREADY_REGISTERED = -18019901;
export const TRACK17_NO_INFO_YET = -18019909;
export const TRACK17_INVALID_KEY = -18010002;
const TRACK17_REFUSED = new Set([TRACK17_INVALID_KEY, -18010001, -18010004, -18010005]);
const TRACK17_QUOTA = new Set([-18019908, -18019907]);

export function isOfficialTrack17Host(url: URL): boolean {
  return OFFICIAL_HOSTS.has(url.hostname);
}

export interface Track17Config {
  apiKey: string;
  /** Default: the official endpoint. Test doubles only with ALLOW_TEST_ENDPOINTS. */
  apiUrl?: string;
  allowTestEndpoints: boolean;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

/** 17TRACK's main status (and sub-status) on DHL's five codes, plus the return flag. */
export function mapTrack17Status(status: string | undefined, subStatus?: string): { statusCode: CarrierStatusCode; returnFlag?: boolean } {
  if (subStatus === "Exception_Returned") return { statusCode: "delivered", returnFlag: true };
  if (subStatus === "Exception_Returning") return { statusCode: "transit", returnFlag: true };
  switch (status) {
    case "InfoReceived":
      return { statusCode: "pre-transit" };
    case "InTransit":
    case "AvailableForPickup":
    case "OutForDelivery":
      return { statusCode: "transit" };
    case "Delivered":
      return { statusCode: "delivered" };
    case "DeliveryFailure":
    case "Exception":
      return { statusCode: "failure" };
    default:
      return { statusCode: "unknown" };
  }
}

function place(e: Json): string | undefined {
  const a = obj(e.address);
  const parts = [str(a.city), str(a.country)].filter(Boolean);
  return parts.length ? parts.join(", ") : str(e.location);
}

function event(v: unknown): CarrierEvent {
  const e = obj(v);
  // sub_status is "<Status>_<Detail>" (e.g. InTransit_PickedUp); stage alone is a finer step.
  const sub = str(e.sub_status);
  const main = sub?.split("_")[0] ?? str(e.stage);
  const mapped = main ? mapTrack17Status(main, sub) : undefined;
  return { at: str(e.time_iso) ?? str(e.time_utc), ...(mapped && mapped.statusCode !== "unknown" ? { statusCode: mapped.statusCode } : {}), description: str(e.description), location: place(e) };
}

/** Map one accepted entry of gettrackinfo. Exported for contract tests with synthetic fixtures. */
export function mapTrack17Entry(trackingNumber: string, entry: unknown, fetchedAt: string): CarrierTrackingResult {
  const info = obj(obj(entry).track_info);
  const latest = obj(info.latest_status);
  const status = str(latest.status);
  if (!status || status === "NotFound") return { carrier: "17track", trackingNumber, state: "not_found", events: [], fetchedAt };
  const providers = arr(obj(info.tracking).providers).map(obj);
  const provider = providers[0] ?? {};
  const events = arr(provider.events).map(event).slice(0, 30);
  const last = obj(info.latest_event);
  const { statusCode, returnFlag } = mapTrack17Status(status, str(latest.sub_status));
  const statusAt = str(last.time_iso) ?? str(last.time_utc) ?? events[0]?.at;
  const eta = obj(obj(info.time_metrics).estimated_delivery_date);
  return {
    carrier: "17track",
    trackingNumber,
    state: "found",
    carrierName: str(obj(provider.provider).name),
    statusCode,
    status: str(latest.sub_status_descr) ?? status,
    description: str(last.description),
    statusAt,
    location: place(last),
    ...(statusCode === "delivered" && statusAt ? { deliveredAt: statusAt } : {}),
    ...(returnFlag ? { returnFlag } : {}),
    estimatedDelivery: str(eta.to) ?? str(eta.from),
    events,
    fetchedAt,
  };
}

/** A top-level or per-number 17TRACK error code as a readable HttpError. */
function apiError(code: number, message: string | undefined): HttpError {
  if (TRACK17_REFUSED.has(code)) return new HttpError(`17TRACK lehnt den Zugang ab (${code}${message ? `: ${message}` : ""}).`, 401, false);
  if (TRACK17_QUOTA.has(code)) return new HttpError(`Das Kontingent bei 17TRACK ist aufgebraucht (${code}).`, 429, false);
  return new HttpError(`17TRACK meldet Fehler ${code}${message ? `: ${message}` : ""}.`, 502, true);
}

interface Track17Answer {
  accepted: Json[];
  rejected: Array<{ number: string; code: number; message?: string }>;
}

export class Track17Client {
  private readonly base: URL;
  private readonly apiKey: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl?: typeof fetch;

  constructor(config: Track17Config) {
    const key = config.apiKey.trim();
    if (!/^[A-Za-z0-9_-]{16,128}$/.test(key)) throw new Error("Der 17TRACK-Schlüssel hat nicht das erwartete Format (Security Key aus dem 17TRACK-Konto unter „Settings“).");
    this.base = assertAllowedEndpoint(config.apiUrl ?? TRACK17_URL, config.allowTestEndpoints, isOfficialTrack17Host);
    this.apiKey = key;
    this.timeoutMs = config.timeoutMs ?? 15_000;
    this.fetchImpl = config.fetchImpl;
  }

  private async call(path: "gettrackinfo" | "register", body: unknown): Promise<Track17Answer> {
    const url = new URL(`${this.base.pathname.replace(/\/+$/, "")}/${path}`, this.base);
    const res = obj(await requestJson(url, { method: "POST", headers: { "17token": this.apiKey, "Content-Type": "application/json", Accept: "application/json" }, body: JSON.stringify(body), timeoutMs: this.timeoutMs, fetchImpl: this.fetchImpl }));
    const code = num(res.code) ?? 0;
    const data = obj(res.data);
    if (code !== 0) {
      const first = obj(arr(data.errors)[0]);
      throw apiError(num(first.code) ?? code, str(first.message));
    }
    return {
      accepted: arr(data.accepted).map(obj),
      rejected: arr(data.rejected).map((r) => ({ number: str(obj(r).number) ?? "", code: num(obj(obj(r).error).code) ?? 0, message: str(obj(obj(r).error).message) })),
    };
  }

  /**
   * Status of one parcel. Registers the number at 17TRACK the first time (one unit
   * of quota) and then answers "pending" until 17TRACK has the carrier's data.
   */
  async track(trackingNumber: string, opts: { postalCode?: string; now?: Date } = {}): Promise<CarrierTrackingResult> {
    const fetchedAt = (opts.now ?? new Date()).toISOString();
    const pending: CarrierTrackingResult = { carrier: "17track", trackingNumber, state: "pending", events: [], fetchedAt };
    const answer = await this.call("gettrackinfo", [{ number: trackingNumber }]);
    const hit = answer.accepted.find((a) => str(a.number)?.toUpperCase() === trackingNumber) ?? answer.accepted[0];
    if (hit) return mapTrack17Entry(trackingNumber, hit, fetchedAt);
    const rejected = answer.rejected[0];
    if (!rejected || rejected.code === TRACK17_NO_INFO_YET) return pending;
    if (rejected.code !== TRACK17_NOT_REGISTERED) throw apiError(rejected.code, rejected.message);

    const zip = opts.postalCode?.replace(/\s+/g, "");
    const reg = await this.call("register", [{ number: trackingNumber, ...(zip && /^[A-Za-z0-9]{3,10}$/.test(zip) ? { destination_postal_code: zip } : {}) }]);
    const regRejected = reg.rejected[0];
    if (reg.accepted.length > 0 || !regRejected || regRejected.code === TRACK17_ALREADY_REGISTERED) return pending;
    // 17TRACK cannot tell the carrier from the number: as good as unknown there.
    if (regRejected.code === -18019903) return { carrier: "17track", trackingNumber, state: "not_found", events: [], fetchedAt };
    throw apiError(regRejected.code, regRejected.message);
  }

  /** Key check without registering anything: a made-up number is rejected as not registered when the key is accepted. */
  async checkAccess(): Promise<{ ok: boolean; detail: string }> {
    try {
      await this.call("gettrackinfo", [{ number: "SUPPORTXCHECK0000" }]);
      return { ok: true, detail: "17TRACK hat den Schlüssel angenommen." };
    } catch (error) {
      const e = error as HttpError;
      if (e.status === 401 || e.status === 403) return { ok: false, detail: e.message };
      if (e.status === 429) return { ok: true, detail: `17TRACK hat den Schlüssel angenommen. ${e.message}` };
      return { ok: false, detail: e.message };
    }
  }
}
