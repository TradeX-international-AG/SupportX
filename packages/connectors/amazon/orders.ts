import { AMAZON_ORDER_ID } from "../../core/amazon-refund.ts";
import { assertAllowedEndpoint } from "../http.ts";
import { isOfficialAmazonHost, LWA_TOKEN_URL, REGION_HOSTS } from "./listings.ts";
import { LwaToken } from "./lwa.ts";
import type { AmazonRefundsConfig } from "./refunds.ts";

export type AmazonShipped = "ja" | "teilweise" | "nein" | "storniert" | "offen (Pending)";
export type AmazonOrdersErrorCode = "FORBIDDEN" | "NOT_FOUND" | "RATE_LIMIT" | "WRONG_ACCOUNT" | "INVALID" | "PAGE_LIMIT" | "INVALID_RESPONSE" | "AMAZON_ERROR";
const messages: Record<AmazonOrdersErrorCode, string> = {
  FORBIDDEN: 'Amazon verweigert den Zugriff (403). Bitte die Rolle „Inventory and Order Tracking“ und die Autorisierung des Kontos prüfen.',
  NOT_FOUND: "Bestellnummer in diesem Amazon-Konto unbekannt.",
  RATE_LIMIT: "Amazon-Ratenlimit erreicht; bitte später erneut versuchen.",
  WRONG_ACCOUNT: "Die Bestellung gehört nicht zum gewählten Amazon-Konto oder dessen freigegebenen Marktplätzen.",
  INVALID: "Ungültige Amazon-Abfrage oder Bestellnummer (Form 123-1234567-1234567).",
  PAGE_LIMIT: "Amazon-Seitenlimit erreicht; Abfrage bitte eingrenzen.",
  INVALID_RESPONSE: "Amazon lieferte eine unvollständige oder ungültige Bestellantwort.",
  AMAZON_ERROR: "Die Bestellabfrage bei Amazon ist fehlgeschlagen.",
};
export class AmazonOrdersError extends Error {
  readonly code: AmazonOrdersErrorCode;
  constructor(code: AmazonOrdersErrorCode) {
    super(messages[code]);
    this.name = "AmazonOrdersError";
    this.code = code;
  }
}
export interface AmazonOrderStatus {
  orderId: string;
  status: string;
  fulfillmentChannel: string;
  marketplaceId: string;
  purchaseDate?: string;
  lastUpdateDate?: string;
  earliestShipDate?: string;
  latestShipDate?: string;
  latestDeliveryDate?: string;
  shipServiceLevel?: string;
  shipped: AmazonShipped;
}
export interface AmazonOrderItem {
  sku?: string;
  asin?: string;
  quantityOrdered: number;
  quantityShipped?: number;
}
export interface AmazonOrdersConfig extends AmazonRefundsConfig {
  wait?: (ms: number) => Promise<void>;
}
export const MAX_ORDER_PAGES = 100;
const rec = (v: unknown): Record<string, unknown> => v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {};
const str = (v: unknown): string | undefined => typeof v === "string" && v ? v : undefined;
const quantity = (v: unknown): number | undefined => typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : undefined;

export function shippedFromStatus(status: string): AmazonShipped {
  switch (status) {
    case "Shipped": case "InvoiceUnconfirmed": return "ja";
    case "PartiallyShipped": return "teilweise";
    case "Canceled": return "storniert";
    case "Pending": case "PendingAvailability": return "offen (Pending)";
    case "Unshipped": case "Unfulfillable": return "nein";
    default: throw new AmazonOrdersError("INVALID_RESPONSE");
  }
}
/** Explicit allow-list: never carry through buyer, address, price or raw error data. */
export function parseAmazonOrder(raw: unknown): AmazonOrderStatus {
  const o = rec(raw);
  const orderId = str(o.AmazonOrderId), status = str(o.OrderStatus), marketplaceId = str(o.MarketplaceId);
  if (!orderId || !AMAZON_ORDER_ID.test(orderId) || !status || !marketplaceId) throw new AmazonOrdersError("INVALID_RESPONSE");
  return { orderId, status, marketplaceId, fulfillmentChannel: str(o.FulfillmentChannel) ?? "",
    purchaseDate: str(o.PurchaseDate), lastUpdateDate: str(o.LastUpdateDate), earliestShipDate: str(o.EarliestShipDate),
    latestShipDate: str(o.LatestShipDate), latestDeliveryDate: str(o.LatestDeliveryDate), shipServiceLevel: str(o.ShipServiceLevel), shipped: shippedFromStatus(status) };
}
export function parseAmazonOrderItems(raw: unknown): AmazonOrderItem[] {
  if (!Array.isArray(raw)) throw new AmazonOrdersError("INVALID_RESPONSE");
  return raw.map((v) => {
    const i = rec(v), ordered = quantity(i.QuantityOrdered), shipped = quantity(i.QuantityShipped);
    if (ordered === undefined || (i.QuantityShipped !== undefined && shipped === undefined)) throw new AmazonOrdersError("INVALID_RESPONSE");
    return { sku: str(i.SellerSKU), asin: str(i.ASIN), quantityOrdered: ordered, quantityShipped: shipped };
  });
}
function validId(id: string): void {
  if (!AMAZON_ORDER_ID.test(id)) throw new AmazonOrdersError("INVALID");
}

/** Orders v0, GET only. LWA token exchange is the sole POST. */
export class AmazonOrdersClient {
  readonly #config: AmazonOrdersConfig;
  readonly #api: URL;
  readonly #lwa: LwaToken;
  constructor(config: AmazonOrdersConfig) {
    if (!config.sellerId.trim() || !config.clientId.trim() || !config.clientSecret || !config.refreshToken) throw new Error("Amazon-Zugangsdaten unvollständig.");
    if (!REGION_HOSTS[config.region]) throw new Error("Ungültige Amazon-Region.");
    this.#config = config;
    this.#api = assertAllowedEndpoint(config.apiBaseUrl ?? REGION_HOSTS[config.region], config.allowTestEndpoints, isOfficialAmazonHost);
    const tokenUrl = assertAllowedEndpoint(config.tokenUrl ?? LWA_TOKEN_URL, config.allowTestEndpoints, isOfficialAmazonHost);
    this.#lwa = new LwaToken({ ...config, tokenUrl, timeoutMs: config.timeoutMs ?? 15_000 });
  }
  async #get(path: string, params: Record<string, string>): Promise<Record<string, unknown>> {
    const url = new URL(path, this.#api);
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    // Sanitize LWA errors as well: provider messages can contain arbitrary data.
    let token: string;
    try { token = await this.#lwa.get(); } catch { throw new AmazonOrdersError("AMAZON_ERROR"); }
    for (let attempt = 0; attempt < 4; attempt++) {
      let res: Response;
      try {
        res = await (this.#config.fetchImpl ?? fetch)(url, { method: "GET", headers: { "x-amz-access-token": token, accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(this.#config.timeoutMs ?? 15_000) });
      } catch { throw new AmazonOrdersError("AMAZON_ERROR"); }
      if (!res.ok) {
        await res.body?.cancel();
        if (res.status === 429 && attempt < 3) {
          const retry = res.headers.get("retry-after");
          const retryMs = retry === null ? 0 : Number.isFinite(Number(retry)) ? Number(retry) * 1000 : Date.parse(retry) - Date.now();
          const rate = Number(res.headers.get("x-amzn-RateLimit-Limit"));
          const rateMs = rate > 0 && Number.isFinite(rate) ? 1000 / rate : path === "/orders/v0/orders" ? 60_000 : 2000;
          const delay = Math.max(1000 * 2 ** attempt, Number.isFinite(retryMs) ? retryMs : 0, rateMs);
          // Do not retry earlier than requested, nor keep a caller waiting indefinitely.
          if (delay > 120_000) throw new AmazonOrdersError("RATE_LIMIT");
          await (this.#config.wait ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms))))(Math.ceil(delay));
          continue;
        }
        throw new AmazonOrdersError(res.status === 403 ? "FORBIDDEN" : res.status === 404 ? "NOT_FOUND" : res.status === 429 ? "RATE_LIMIT" : "AMAZON_ERROR");
      }
      try {
        const body = rec(await res.json());
        if (!body.payload || typeof body.payload !== "object") throw new Error();
        return rec(body.payload);
      } catch { throw new AmazonOrdersError("INVALID_RESPONSE"); }
    }
    throw new AmazonOrdersError("RATE_LIMIT");
  }
  async #pages<T>(path: string, params: Record<string, string>, field: string, parse: (raw: unknown) => T[], maxPages = MAX_ORDER_PAGES, orderId?: string): Promise<T[]> {
    if (!Number.isInteger(maxPages) || maxPages < 1 || maxPages > MAX_ORDER_PAGES) throw new AmazonOrdersError("INVALID");
    const result: T[] = [], seen = new Set<string>();
    for (let page = 0; page < maxPages; page++) {
      const payload = await this.#get(path, params);
      if (orderId && payload.AmazonOrderId !== orderId) throw new AmazonOrdersError("WRONG_ACCOUNT");
      result.push(...parse(payload[field]));
      const next = str(payload.NextToken);
      if (!next) return result;
      if (seen.has(next)) throw new AmazonOrdersError("PAGE_LIMIT");
      seen.add(next);
      params = { ...params, NextToken: next };
    }
    throw new AmazonOrdersError("PAGE_LIMIT");
  }
  async getOrders(input: { marketplaceIds: string[]; lastUpdatedAfter?: string; createdAfter?: string; orderStatuses?: string[]; amazonOrderIds?: string[]; maxPages?: number }): Promise<AmazonOrderStatus[]> {
    if (!input.marketplaceIds.length || input.marketplaceIds.length > 50 || input.marketplaceIds.some((id) => !id.trim()) ||
      (!input.createdAfter && !input.lastUpdatedAfter && !input.amazonOrderIds?.length) || (input.createdAfter && input.lastUpdatedAfter) || (input.amazonOrderIds && (!input.amazonOrderIds.length || input.amazonOrderIds.length > 50))) throw new AmazonOrdersError("INVALID");
    input.amazonOrderIds?.forEach(validId);
    const params: Record<string, string> = { MarketplaceIds: input.marketplaceIds.join(",") };
    if (input.lastUpdatedAfter) params.LastUpdatedAfter = input.lastUpdatedAfter;
    if (input.createdAfter) params.CreatedAfter = input.createdAfter;
    if (input.orderStatuses?.length) params.OrderStatuses = input.orderStatuses.join(",");
    if (input.amazonOrderIds?.length) params.AmazonOrderIds = input.amazonOrderIds.join(",");
    return this.#pages("/orders/v0/orders", params, "Orders", (raw) => {
      if (!Array.isArray(raw)) throw new AmazonOrdersError("INVALID_RESPONSE");
      return raw.map((o) => {
        const order = parseAmazonOrder(o);
        if (!input.marketplaceIds.includes(order.marketplaceId)) throw new AmazonOrdersError("WRONG_ACCOUNT");
        return order;
      });
    }, input.maxPages);
  }
  async getOrder(id: string): Promise<AmazonOrderStatus | null> {
    validId(id);
    try {
      const order = parseAmazonOrder(await this.#get(`/orders/v0/orders/${encodeURIComponent(id)}`, {}));
      if (order.orderId !== id) throw new AmazonOrdersError("WRONG_ACCOUNT");
      return order;
    } catch (error) {
      if (error instanceof AmazonOrdersError && error.code === "NOT_FOUND") return null;
      throw error;
    }
  }
  async getOrderItems(id: string): Promise<AmazonOrderItem[]> {
    validId(id);
    return this.#pages(`/orders/v0/orders/${encodeURIComponent(id)}/orderItems`, {}, "OrderItems", parseAmazonOrderItems, MAX_ORDER_PAGES, id);
  }
}
