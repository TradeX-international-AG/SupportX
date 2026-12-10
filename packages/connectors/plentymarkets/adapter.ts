import { addressNames, countryAlpha2, splitStreet, type ReturnAddress } from "../../core/return-label.ts";
import { createHash } from "node:crypto";
import { PLENTY_RETURN_STATUS_PREFIX, type ReturnFact } from "../../core/returns.ts";
import type {
  ErpShippingApi,
  InvoiceFact,
  OrderLineFact,
  OrderLookupResult,
  OrderProvider,
  OrderRecord,
  OrderScopeRule,
  ParcelFact,
  ReferenceQuery,
  ShipmentFact,
  ShippingOption,
  ShippingOrderFacts,
  ShippingPackageFact,
  ShippingRegistration,
} from "../../core/contracts.ts";
import { assertAllowedEndpoint, HttpError, requestJson } from "../http.ts";

/**
 * plentymarkets (PlentyONE) REST adapter, the second OrderProvider next to weclapp.
 * Reading orders uses only GET requests besides the login. The only writes are the
 * SendX shipping calls in `shipping()` (shipping profile, package, register_shipment,
 * order status), each made once on a person's click by packages/services/sendx.ts.
 *
 * Login and order fields follow the plenty connection of ASEIO, which reads
 * orders from real plenty systems (POST /rest/login → access_token/expires_in,
 * GET /rest/orders with embedded orderItems, property typeId 7 = external order
 * number, status ranges, /rest/orders/referrers). Relations loaded per order
 * (`with[]=relations|documents|shippingPackages|tags`), /rest/orders/statuses and
 * /rest/orders/{id}/packagenumbers come from the plenty REST reference and are
 * not yet checked against a live system; every one of them is optional here: a
 * refused relation only drops that part of the order, never the lookup.
 *
 * Every hit is compared exactly on the returned record (plenty ignores unknown
 * query parameters silently, so a filter alone proves nothing).
 */
export interface PlentyConfig {
  /** e.g. https://p12345.my.plentysystems.com (with or without /rest). */
  baseUrl: string;
  username: string;
  password: string;
  /** Searched for a customer's order reference, in order: externalOrderId, orderId. */
  searchFields: ReadonlyArray<string>;
  timeoutMs?: number;
  /** Writes (SendX) wait longer: a carrier registration can take a while. */
  writeTimeoutMs?: number;
  allowTestEndpoints?: boolean;
  fetchImpl?: typeof fetch;
}

type Json = Record<string, unknown>;

export const PLENTY_SEARCH_FIELDS = ["externalOrderId", "orderId"] as const;
/** Order property type 2: shipping profile (official list in the plenty REST reference). */
const PROPERTY_SHIPPING_PROFILE = 2;
/** Order property type 7: external order number (e.g. the Amazon or eBay order number). */
const PROPERTY_EXTERNAL_ORDER_ID = 7;
/** Order item type 6: shipping costs. */
const ITEM_TYPE_SHIPPING = 6;
/**
 * Order item types that are goods (1 variation, 2 bundle, 3 bundle component,
 * 9 unassigned variation, 13 set, 14 set component). Coupons (4), gift cards (5),
 * payment surcharge (7), gift wrap (8), deposit (10), dunning charge (12) and
 * order properties (15) are no articles and stay out of the lines. Missing type = goods.
 */
const GOODS_ITEM_TYPES = new Set([1, 2, 3, 9, 13, 14]);
/**
 * Order types (plenty developer guide "Order data"; ASEIO reads 1, 4 and 5 from live
 * systems): 1 sales order, 3 return, 4 credit note, 5 warranty. Returns and credit
 * notes are own orders that carry the marketplace number of the sales order and
 * point to it through `orderReferences` (originOrderId / referenceOrderId).
 */
const ORDER_TYPE_SALES = 1;
const ORDER_TYPE_RETURN = 3;
const ORDER_TYPE_CREDIT_NOTE = 4;
const ORDER_TYPE_WARRANTY = 5;
/** Orders a customer's reference may point to. Returns and credit notes are attached to these instead. */
const CUSTOMER_ORDER_TYPES = new Set([ORDER_TYPE_SALES, ORDER_TYPE_WARRANTY]);
const ORDER_RELATIONS = ["relations", "documents", "shippingPackages", "tags"];

/** plenty country ids (system list) → ISO alpha-2, for the EU countries a return label can come from. */
const PLENTY_COUNTRIES: Record<number, string> = { 1: "DE", 2: "AT", 3: "BE", 5: "CY", 6: "CZ", 7: "DK", 8: "ES", 9: "EE", 10: "FR", 11: "FI", 13: "GR", 14: "HU", 15: "IT", 16: "IE", 17: "LU", 18: "LV", 19: "MT", 21: "NL", 22: "PT", 23: "PL", 24: "SE" };

/**
 * The customer's address for a return label from GET /rest/orders/{id}?with[]=addresses:
 * the delivery address (addressRelations typeId 2), else the invoice address (typeId 1).
 * plenty fields: name1 company, name2 first name, name3 last name, name4 c/o,
 * address1 street, address2 house number, address3 extra line, postalCode, town, countryId.
 */
export function mapPlentyReturnAddress(order: Json): ReturnAddress | null {
  const addresses = Array.isArray(order.addresses) ? (order.addresses as Json[]) : [];
  const relations = Array.isArray(order.addressRelations) ? (order.addressRelations as Json[]) : [];
  const byType = (type: number) => {
    const rel = relations.find((r) => num(r.typeId) === type);
    return rel ? addresses.find((a) => str(a.id) === str(rel.addressId)) : undefined;
  };
  for (const a of [byType(2), byType(1), ...addresses]) {
    if (!a) continue;
    const street1 = str(a.address1)?.trim();
    const city = str(a.town)?.trim();
    if (!street1 || !city) continue;
    const names = addressNames({ company: str(a.name1), firstName: str(a.name2), lastName: str(a.name3) });
    const split = str(a.address2)?.trim() ? { street: street1, houseNumber: str(a.address2)!.trim() } : splitStreet(street1);
    const extra = [str(a.name4) ? `c/o ${str(a.name4)}` : undefined, str(a.address3)].filter(Boolean).join(", ");
    const countryId = num(a.countryId);
    return {
      name1: names.name1 ?? "",
      ...(names.name2 ? { name2: names.name2 } : {}),
      street: split.street,
      ...(split.houseNumber ? { houseNumber: split.houseNumber } : {}),
      ...(extra ? { addressExtra: extra } : {}),
      postalCode: str(a.postalCode)?.trim() ?? "",
      city,
      countryCode: (countryId !== undefined ? PLENTY_COUNTRIES[countryId] : undefined) ?? countryAlpha2(str(a.countryIso2) ?? str(a.country)) ?? "",
    };
  }
  return null;
}

/** Official plenty hosts. A merchant's own shop domain is not accepted (credentials go there). */
const OFFICIAL_SUFFIXES = [".plentymarkets-cloud01.com", ".plentymarkets-cloud02.com", ".plentymarkets-cloud-de.com", ".plentymarkets-cloud-ie.com", ".plentysystems.com", ".plentyone.com"];

export function validatePlentyBaseUrl(baseUrl: string, allowTestEndpoints: boolean): string {
  const url = assertAllowedEndpoint(baseUrl.trim(), allowTestEndpoints, (u) => OFFICIAL_SUFFIXES.some((s) => u.hostname.endsWith(s)));
  if (url.username || url.password) throw new Error("Die plentymarkets-Adresse darf keine Zugangsdaten enthalten.");
  return `${url.origin}${url.pathname}`.replace(/\/+$/, "").replace(/\/rest$/, "");
}

function str(value: unknown): string | undefined {
  if (value === null || value === undefined || value === "") return undefined;
  return String(value);
}

function num(value: unknown): number | undefined {
  if (value === null || value === undefined || value === "") return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

function arr(value: unknown): Json[] {
  return Array.isArray(value) ? (value.filter((v) => v && typeof v === "object") as Json[]) : [];
}

/** A list answer is an array or a page ({ entries: [...] }). */
function entries(body: unknown): Json[] {
  if (Array.isArray(body)) return arr(body);
  if (body && typeof body === "object") return arr((body as Json).entries);
  return [];
}

export function externalOrderNumber(order: Json): string | undefined {
  const prop = arr(order.properties).find((p) => num(p.typeId) === PROPERTY_EXTERNAL_ORDER_ID);
  return str(prop?.value)?.trim() || undefined;
}

/** Contact id of the receiver (the customer), from `relations`. */
function receiverContactId(order: Json): string | undefined {
  const rel = arr(order.relations).find((r) => str(r.referenceType) === "contact" && str(r.relation) === "receiver");
  return str(rel?.referenceId);
}

function tagKeys(order: Json): string[] {
  const keys: string[] = [];
  for (const raw of arr(order.tags)) {
    const nested = raw.tag && typeof raw.tag === "object" ? (raw.tag as Json) : null;
    for (const v of [raw.tagId ?? raw.id ?? nested?.id, nested?.tagName ?? raw.tagName ?? nested?.name ?? raw.name]) {
      const s = str(v)?.trim();
      if (s) keys.push(s);
    }
  }
  return keys;
}

/**
 * A merchant account's orders in plenty: salesChannel = referrer id (e.g. "4.01"),
 * customerId = contact id, ecommerceConnectionId = client (plentyId), tag = tag id or name.
 */
export function plentyScopeMatches(order: Json, scope: OrderScopeRule): boolean {
  switch (scope.field) {
    case "none":
      return true;
    case "salesChannel":
      return num(order.referrerId) !== undefined && num(order.referrerId) === num(scope.value);
    case "customerId":
      return receiverContactId(order) === scope.value;
    case "ecommerceConnectionId":
      return str(order.plentyId) === scope.value;
    case "tag":
      return tagKeys(order).includes(scope.value);
  }
}

/** Fixed plenty status ranges (system meaning; own statuses are decimals inside them). Names are a fallback for /rest/orders/statuses. */
export function plentyStatusFallback(statusId: number | undefined): string | undefined {
  if (statusId === undefined) return undefined;
  const band = Math.floor(statusId);
  const names: Record<number, string> = {
    1: "unvollständige Daten", 2: "Auftragseingang", 3: "wartet auf Zahlung", 4: "in Vorbereitung für Versand", 5: "freigegeben für Versand",
    6: "gerade im Versand", 7: "Warenausgang gebucht", 8: "storniert", 9: "Retoure", 10: "Gewährleistung", 11: "Gutschrift",
  };
  return names[band] ?? "offen";
}

function amountIn(amounts: unknown, currency: string | undefined): Json | undefined {
  const list = arr(amounts);
  return (currency ? list.find((a) => str(a.currency) === currency) : undefined) ?? list.find((a) => a.isSystemCurrency === false) ?? list[0];
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

interface Extras {
  statusName?: string;
  referrerName?: string;
  packageNumbers?: ReadonlyArray<string>;
  /** Status names by status id, for the returns. */
  statusNames?: ReadonlyMap<string, string>;
  /**
   * Returns (type 3) and credit notes (type 4) of this order. Undefined: not read
   * (the snapshot says "nicht geprüft"); with childrenError: the search was incomplete.
   */
  children?: ReadonlyArray<Json>;
  childrenError?: string;
  /** Variations of the order lines with item id and stock (GET /rest/items/variations with=stock), or "failed". */
  variations?: VariationsRead;
  /** Address of the plentymarkets system, for links to the items. */
  baseUrl?: string;
}

export interface VariationFact {
  itemId?: string;
  /** Sum over all warehouses: netStock (available) and physicalStock. Undefined when plenty sent no stock rows. */
  net?: number;
  physical?: number;
}
export type VariationsRead = ReadonlyMap<string, VariationFact> | "failed";

/** Item page in the plentymarkets back end ({itemId}, {variationId}). Not yet confirmed on a live system. */
export const PLENTY_ITEM_PATH = "/plenty/terra/item/item/{itemId}/variation/{variationId}";

export function plentyItemUrl(baseUrl: string | undefined, itemId: string | undefined, variationId: string | undefined): string | undefined {
  if (!baseUrl || !itemId || !variationId || !/^\d{1,20}$/.test(itemId) || !/^\d{1,20}$/.test(variationId)) return undefined;
  try {
    return new URL(baseUrl).origin + PLENTY_ITEM_PATH.replace("{itemId}", itemId).replace("{variationId}", variationId);
  } catch {
    return undefined;
  }
}

/** Stock rows of one variation (one per warehouse), summed. */
export function variationFact(variation: Json): VariationFact {
  const rows = arr(variation.stock);
  const sum = (key: "netStock" | "physicalStock", old: "stockNet" | "stockPhysical") => {
    const values = rows.map((r) => num(r[key] ?? r[old])).filter((v): v is number => v !== undefined);
    return values.length ? Math.round(values.reduce((a, b) => a + b, 0) * 1000) / 1000 : undefined;
  };
  const itemId = str(variation.itemId);
  const net = sum("netStock", "stockNet");
  const physical = sum("physicalStock", "stockPhysical");
  return { ...(itemId ? { itemId } : {}), ...(net !== undefined ? { net } : {}), ...(physical !== undefined ? { physical } : {}) };
}

function lineStock(variationId: string | undefined, variations: VariationsRead | undefined): OrderLineFact["stock"] {
  if (!variationId || variations === undefined) return undefined;
  if (variations === "failed") return { state: "failed" };
  const v = variations.get(variationId);
  if (!v) return { state: "failed" };
  // A variation without stock rows has never been booked into a warehouse.
  return { state: "read", quantity: v.net ?? 0, ...(v.physical !== undefined ? { physical: v.physical } : {}) };
}

/** The order item a component belongs to (item `references`, referenceType bundle/set/parent). */
function itemReference(item: Json, types: ReadonlyArray<string>): string | undefined {
  const ref = arr(item.references).find((r) => types.includes(str(r.referenceType) ?? ""));
  return str(ref?.referenceOrderItemId);
}

/** Does this return or credit note belong to the order? Exact on `orderReferences`; without them on the marketplace number. */
export function isChildOf(child: Json, parent: Json): boolean {
  const type = num(child.typeId);
  if (type !== ORDER_TYPE_RETURN && type !== ORDER_TYPE_CREDIT_NOTE) return false;
  if (String(child.id) === String(parent.id)) return false;
  const parentId = String(parent.id);
  const refs = arr(child.orderReferences);
  if (refs.length > 0) return refs.some((r) => str(r.originOrderId) === parentId || str(r.referenceOrderId) === parentId);
  const own = externalOrderNumber(parent);
  return !!own && externalOrderNumber(child) === own && num(child.referrerId) === num(parent.referrerId);
}

/** The sales order a return or credit note was made from (first order of the chain). */
export function originOrderId(order: Json): string | undefined {
  const refs = arr(order.orderReferences);
  return str(refs.find((r) => str(r.originOrderId))?.originOrderId) ?? str(refs.find((r) => str(r.referenceType) === "parent")?.referenceOrderId);
}

function statusText(statusId: number | undefined, names?: ReadonlyMap<string, string>, given?: string): string | undefined {
  const name = (statusId !== undefined ? names?.get(String(statusId)) : undefined) ?? given ?? plentyStatusFallback(statusId);
  return statusId !== undefined ? `[${statusId}] ${name ?? ""}`.trim() : name;
}

function creditNoteFromOrder(child: Json): InvoiceFact {
  const doc = arr(child.documents).find((d) => ["credit_note", "reversal_document"].includes(str(d.type) ?? ""));
  const amount = amountIn(child.amounts, undefined);
  const gross = num(amount?.invoiceTotal) ?? num(amount?.grossTotal);
  return {
    id: `auftrag-${String(child.id)}`,
    invoiceNumber: str(doc?.numberWithPrefix) ?? str(doc?.number) ?? `Gutschrift-Auftrag ${String(child.id)}`,
    invoiceDate: str(doc?.displayDate) ?? str(child.createdAt),
    type: "CREDIT_NOTE",
    ...(gross !== undefined ? { grossAmount: Math.abs(gross) } : {}),
  };
}

function returnFromOrder(child: Json, names?: ReadonlyMap<string, string>): ReturnFact {
  const statusId = num(child.statusId);
  const text = statusText(statusId, names, str(child.statusName));
  const at = str(child.updatedAt) ?? str(child.createdAt);
  return {
    id: String(child.id),
    returnNumber: String(child.id),
    erpStatus: `${PLENTY_RETURN_STATUS_PREFIX}${text ?? ""}`,
    ...(at ? { erpStatusAt: at } : {}),
    ...(str(child.createdAt) ? { createdAt: str(child.createdAt) } : {}),
    statusHistory: text ? [{ status: `${PLENTY_RETURN_STATUS_PREFIX}${text}`, ...(at ? { at } : {}) }] : [],
    items: arr(child.orderItems)
      .filter((it) => { const t = num(it.typeId); return t === undefined || GOODS_ITEM_TYPES.has(t); })
      .map((it) => {
        const parentLine = itemReference(it, ["parent"]);
        return {
          ...(parentLine ? { orderLineId: parentLine } : {}),
          ...(str(it.itemVariationId) ? { articleId: str(it.itemVariationId) } : {}),
          title: str(it.orderItemName) ?? "Position",
          quantity: Math.abs(num(it.quantity) ?? 0),
        };
      }),
  };
}

export function mapPlentyOrder(order: Json, retrievedAt: string, extras: Extras = {}): OrderRecord {
  const id = String(order.id);
  const orderAmount = amountIn(order.amounts, undefined);
  const currency = str(orderAmount?.currency);
  const items = arr(order.orderItems);
  let shipping = 0;
  let anyAmount = false;
  const lines: OrderLineFact[] = [];
  items.forEach((item, index) => {
    const quantity = num(item.quantity) ?? 0;
    const unit = num(amountIn(item.amounts, currency)?.priceGross);
    if (unit !== undefined) anyAmount = true;
    const type = num(item.typeId);
    if (type === ITEM_TYPE_SHIPPING) {
      shipping += (unit ?? 0) * (quantity || 1);
      return;
    }
    if (type !== undefined && !GOODS_ITEM_TYPES.has(type)) return;
    const parent = itemReference(item, ["bundle", "set"]);
    const variationId = str(item.itemVariationId);
    const stock = lineStock(variationId, extras.variations);
    const variation = variationId && extras.variations && extras.variations !== "failed" ? extras.variations.get(variationId) : undefined;
    const articleUrl = plentyItemUrl(extras.baseUrl, variation?.itemId, variationId);
    lines.push({
      id: str(item.id) ?? `${id}-${index + 1}`,
      position: index + 1,
      title: str(item.orderItemName) ?? "Position",
      ...(variationId ? { articleId: variationId } : {}),
      quantity,
      ...(unit !== undefined ? { grossAmount: round2(unit * quantity) } : {}),
      ...(parent ? { parentLineId: parent } : {}),
      ...(stock ? { stock } : {}),
      ...(articleUrl ? { articleUrl } : {}),
    });
  });

  const statusId = num(order.statusId);
  const orderStatus = statusText(statusId, undefined, extras.statusName ?? str(order.statusName));
  const packages = extras.packageNumbers ?? [];
  const parcels: ParcelFact[] = packages.map((n) => ({ trackingId: n, source: "parcels" as const }));
  const shipments: ShipmentFact[] =
    parcels.length || (statusId !== undefined && statusId >= 7 && statusId < 8)
      ? [{
          id: `${id}-versand`,
          shipmentNumber: id,
          erpStatus: orderStatus,
          statusHistory: orderStatus ? [{ status: orderStatus }] : [],
          items: lines.map((l) => ({ orderLineId: l.id, title: l.title, quantity: l.quantity })),
          parcels,
        }]
      : [];

  const invoices: InvoiceFact[] = arr(order.documents)
    .filter((d) => ["invoice", "invoice_external", "correction", "credit_note", "reversal_document"].includes(str(d.type) ?? ""))
    .map((d) => ({
      id: String(d.id),
      invoiceNumber: str(d.numberWithPrefix) ?? str(d.number),
      invoiceDate: str(d.displayDate) ?? str(d.createdAt),
      type: str(d.type) === "invoice" || str(d.type) === "invoice_external" ? "STANDARD_INVOICE" : "CREDIT_NOTE",
    }));

  const children = extras.children ?? [];
  for (const child of children.filter((c) => num(c.typeId) === ORDER_TYPE_CREDIT_NOTE)) invoices.push(creditNoteFromOrder(child));
  const returns = children.filter((c) => num(c.typeId) === ORDER_TYPE_RETURN).map((c) => returnFromOrder(c, extras.statusNames));
  const childrenRead = extras.children !== undefined;

  const gross = num(orderAmount?.invoiceTotal) ?? num(orderAmount?.grossTotal);
  const external = externalOrderNumber(order);
  return {
    provider: "plentymarkets",
    id,
    orderNumber: id,
    ...(external ? { orderNumberAtCustomer: external } : {}),
    orderDate: str(order.createdAt),
    status: orderStatus,
    ...(str(order.referrerId) ? { salesChannel: str(order.referrerId) } : {}),
    ...(extras.referrerName ? { salesChannelName: extras.referrerName } : {}),
    ...(str(order.plentyId) ? { ecommerceConnectionId: str(order.plentyId) } : {}),
    ...(receiverContactId(order) ? { customerId: receiverContactId(order) } : {}),
    tags: tagKeys(order),
    lines,
    shipments,
    invoices,
    ...(childrenRead ? { returns } : {}),
    ...(childrenRead && extras.childrenError ? { returnsError: extras.childrenError } : {}),
    ...(gross !== undefined ? { grossAmount: gross } : {}),
    ...(anyAmount ? { shippingGrossAmount: round2(shipping) } : {}),
    ...(currency ? { currency } : {}),
    amountsRead: gross !== undefined,
    retrievedAt,
  };
}

/** Access tokens per system and user; plenty tokens last about a day. */
const TOKENS = new Map<string, { token: string; until: number }>();
/** Status and referrer names per system (10 minutes). */
const NAMES = new Map<string, { until: number; statuses: Map<string, string>; referrers: Map<string, string> }>();

export class PlentyOrderProvider implements OrderProvider {
  readonly kind = "plentymarkets" as const;
  readonly #config: PlentyConfig;
  readonly #baseUrl: string;
  readonly #cacheKey: string;

  constructor(config: PlentyConfig) {
    this.#config = config;
    this.#baseUrl = validatePlentyBaseUrl(config.baseUrl, config.allowTestEndpoints ?? false);
    const unsupported = config.searchFields.filter((f) => !(PLENTY_SEARCH_FIELDS as ReadonlyArray<string>).includes(f));
    if (unsupported.length > 0) throw new Error(`Nicht unterstützte plentymarkets-Suchfelder: ${unsupported.join(", ")}`);
    this.#cacheKey = `${this.#baseUrl}|${config.username}|${createHash("sha256").update(config.password).digest("hex")}`;
  }

  async #token(): Promise<string> {
    const cached = TOKENS.get(this.#cacheKey);
    if (cached && cached.until > Date.now()) return cached.token;
    const body = (await requestJson(`${this.#baseUrl}/rest/login`, {
      method: "POST",
      headers: { Accept: "application/json" },
      body: JSON.stringify({ username: this.#config.username, password: this.#config.password }),
      timeoutMs: this.#config.timeoutMs ?? 15_000,
      fetchImpl: this.#config.fetchImpl,
    })) as Json | null;
    const token = str(body?.access_token ?? body?.accessToken);
    if (!token) throw new HttpError("plentymarkets hat beim Anmelden kein Zugriffstoken geliefert.", 0, false);
    const seconds = num(body?.expires_in ?? body?.expiresIn) ?? 3600;
    // Five minutes early, so a token never runs out in the middle of a lookup.
    TOKENS.set(this.#cacheKey, { token, until: Date.now() + Math.max(60, seconds - 300) * 1000 });
    return token;
  }

  async #get(path: string, params: Array<[string, string]> = []): Promise<unknown> {
    const url = new URL(`${this.#baseUrl}/rest/${path}`);
    for (const [key, value] of params) url.searchParams.append(key, value);
    const call = async () =>
      requestJson(url, {
        method: "GET",
        headers: { Authorization: `Bearer ${await this.#token()}`, Accept: "application/json" },
        timeoutMs: this.#config.timeoutMs ?? 15_000,
        fetchImpl: this.#config.fetchImpl,
      });
    try {
      return await call();
    } catch (error) {
      // An expired or revoked token: log in again once.
      if (error instanceof HttpError && error.status === 401 && TOKENS.has(this.#cacheKey)) {
        TOKENS.delete(this.#cacheKey);
        return call();
      }
      throw error;
    }
  }

  /** null when plenty does not know the order (404). */
  async #order(orderId: string): Promise<Json | null> {
    try {
      const body = await this.#get(`orders/${encodeURIComponent(orderId)}`, ORDER_RELATIONS.map((r) => ["with[]", r] as [string, string]));
      return body && typeof body === "object" ? (body as Json) : null;
    } catch (error) {
      if (error instanceof HttpError && error.status === 404) return null;
      // A system that refuses one of the relations still gives the plain order.
      if (error instanceof HttpError && (error.status === 400 || error.status === 422)) {
        try {
          const body = await this.#get(`orders/${encodeURIComponent(orderId)}`);
          return body && typeof body === "object" ? (body as Json) : null;
        } catch (inner) {
          if (inner instanceof HttpError && inner.status === 404) return null;
          throw inner;
        }
      }
      throw error;
    }
  }

  async #names(): Promise<{ statuses: Map<string, string>; referrers: Map<string, string> }> {
    const cached = NAMES.get(this.#cacheKey);
    if (cached && cached.until > Date.now()) return cached;
    const read = async (path: string, pick: (row: Json) => [string | undefined, string | undefined]) => {
      try {
        const map = new Map<string, string>();
        for (const row of entries(await this.#get(path))) {
          const [k, v] = pick(row);
          if (k !== undefined && v) map.set(String(num(k) ?? k), v);
        }
        return { map, ok: true };
      } catch {
        return { map: new Map<string, string>(), ok: false };
      }
    };
    const [statuses, referrers] = await Promise.all([
      read("orders/statuses", (r) => {
        const names = r.names && typeof r.names === "object" ? (r.names as Json) : {};
        return [str(r.statusId ?? r.id), str(names.de) ?? str(names.en) ?? str(r.name)];
      }),
      read("orders/referrers", (r) => [str(r.id), str(r.name) ?? str(r.backendName)]),
    ]);
    const entry = { until: Date.now() + (statuses.ok && referrers.ok ? 10 * 60_000 : 60_000), statuses: statuses.map, referrers: referrers.map };
    NAMES.set(this.#cacheKey, entry);
    return entry;
  }

  async #packageNumbers(order: Json): Promise<string[]> {
    const fromRelation = arr(order.shippingPackages).map((p) => str(p.packageNumber)).filter((v): v is string => !!v);
    if (fromRelation.length) return [...new Set(fromRelation)];
    try {
      const body = await this.#get(`orders/${encodeURIComponent(String(order.id))}/packagenumbers`);
      const list = Array.isArray(body) ? body : entries(body).map((p) => p.packageNumber);
      return [...new Set(list.map((v) => str(typeof v === "object" && v ? (v as Json).packageNumber : v)).filter((v): v is string => !!v))];
    } catch {
      return [];
    }
  }

  /**
   * Returns and credit notes of the order. Searched by the marketplace number (they
   * carry the one of the sales order), else by the customer contact; every hit is
   * checked on the record (`orderReferences`), because plenty ignores unknown filters.
   */
  async #children(order: Json): Promise<{ children: Json[]; error?: string }> {
    const external = externalOrderNumber(order);
    const contact = receiverContactId(order);
    if (!external && !contact) {
      return { children: [], error: "Der Auftrag hat weder Marktplatz-Bestellnummer noch Kundenkontakt, darüber sucht SupportX Retouren und Gutschriften in plentymarkets." };
    }
    try {
      const rows = entries(await this.#get("orders", external ? [["externalOrderId", external], ["itemsPerPage", "50"]] : [["contactId", contact!], ["itemsPerPage", "50"]]));
      const children: Json[] = [];
      let unchecked = 0;
      for (const row of rows) {
        const type = num(row.typeId);
        if (type !== ORDER_TYPE_RETURN && type !== ORDER_TYPE_CREDIT_NOTE) continue;
        // A list row may come without orderReferences: read that order on its own (at most 10).
        let full = row;
        if (!Array.isArray(row.orderReferences) && unchecked < 10) {
          unchecked++;
          full = (await this.#order(String(row.id))) ?? row;
        }
        if (!external && arr(full.orderReferences).length === 0) continue;
        if (isChildOf(full, order)) children.push(full);
      }
      return { children };
    } catch (error) {
      return { children: [], error: `Retouren und Gutschriften konnten in plentymarkets nicht gelesen werden (${(error as Error).message}).` };
    }
  }

  async #record(order: Json): Promise<OrderRecord> {
    const [names, packageNumbers, related, variations] = await Promise.all([this.#names(), this.#packageNumbers(order), this.#children(order), this.#variations(order)]);
    const statusKey = num(order.statusId);
    return mapPlentyOrder(order, new Date().toISOString(), {
      statusName: statusKey !== undefined ? names.statuses.get(String(statusKey)) : undefined,
      referrerName: num(order.referrerId) !== undefined ? names.referrers.get(String(num(order.referrerId))) : undefined,
      packageNumbers,
      statusNames: names.statuses,
      children: related.children,
      ...(related.error ? { childrenError: related.error } : {}),
      variations,
      baseUrl: this.#baseUrl,
    });
  }

  /**
   * Item id and current stock of the ordered variations, one call per variation
   * (at most 20). plenty ignores unknown filters, so only a returned variation with
   * the asked id counts. Best effort: a failure only hides stock and link.
   */
  async #variations(order: Json): Promise<VariationsRead> {
    const ids = [...new Set(arr(order.orderItems)
      .filter((it) => { const t = num(it.typeId); return t === undefined || GOODS_ITEM_TYPES.has(t); })
      .map((it) => str(it.itemVariationId))
      .filter((v): v is string => !!v && /^\d{1,20}$/.test(v)))].slice(0, 20);
    if (ids.length === 0) return new Map();
    try {
      const found = new Map<string, VariationFact>();
      await Promise.all(ids.map(async (variationId) => {
        const rows = entries(await this.#get("items/variations", [["id", variationId], ["with", "stock"], ["itemsPerPage", "5"]]));
        const row = rows.find((r) => str(r.id) === variationId);
        if (row) found.set(variationId, variationFact(row));
      }));
      return found;
    } catch {
      return "failed";
    }
  }

  /** A return or credit note leads to its sales order; any other order type stays as it is. */
  async #customerOrder(row: Json): Promise<{ order: Json; via?: string } | null> {
    const type = num(row.typeId);
    if (type === undefined || CUSTOMER_ORDER_TYPES.has(type)) return { order: row };
    if (type !== ORDER_TYPE_RETURN && type !== ORDER_TYPE_CREDIT_NOTE) return null;
    const origin = originOrderId(row);
    if (!origin || !/^\d{1,12}$/.test(origin)) return null;
    const parent = await this.#order(origin);
    if (!parent || String(parent.id) !== origin) return null;
    return { order: parent, via: `${type === ORDER_TYPE_RETURN ? "Retoure" : "Gutschrift"} ${String(row.id)}` };
  }

  async findOrders(references: ReadonlyArray<ReferenceQuery>, scope: OrderScopeRule): Promise<OrderLookupResult> {
    const orderRefs = references.filter((r) => r.kind === "order");
    if (orderRefs.length === 0) return { status: "missing", triedReferences: [...new Set(references.map((r) => r.value))] };
    try {
      const found = new Map<string, { order: Json; matchedBy: string }>();
      let outOfScope = 0;
      const consider = (row: Json, matchedBy: string) => {
        if (!plentyScopeMatches(row, scope)) {
          outOfScope++;
          return;
        }
        const id = String(row.id);
        if (!found.has(id)) found.set(id, { order: row, matchedBy });
      };
      for (const { value } of orderRefs) {
        for (const field of this.#config.searchFields) {
          if (field === "orderId") {
            if (!/^\d{1,12}$/.test(value)) continue;
            const row = await this.#order(value);
            if (!row || String(row.id) !== value) continue;
            const hit = await this.#customerOrder(row);
            if (hit) consider(hit.order, `Auftrags-ID=${value}${hit.via ? ` (${hit.via})` : ""}`);
          } else {
            const rows = entries(await this.#get("orders", [["externalOrderId", value], ["itemsPerPage", "20"]]));
            // Exact comparison on the record: plenty ignores unknown filters silently.
            // Returns and credit notes carry the same number; they belong to the sales order, not next to it.
            for (const row of rows) {
              if (externalOrderNumber(row) !== value) continue;
              const type = num(row.typeId);
              if (type !== undefined && !CUSTOMER_ORDER_TYPES.has(type)) continue;
              const full = (await this.#order(String(row.id))) ?? row;
              consider(full, `Externe Auftragsnummer=${value}`);
            }
          }
        }
      }
      if (found.size === 0) {
        return { status: "missing", triedReferences: [...new Set(references.map((r) => r.value))], ...(outOfScope > 0 ? { outOfScopeMatches: outOfScope } : {}) };
      }
      if (found.size > 1) {
        return { status: "ambiguous", candidates: [...found.values()].map(({ order, matchedBy }) => ({ id: String(order.id), orderNumber: String(order.id), matchedBy })) };
      }
      const [{ order, matchedBy }] = [...found.values()] as [{ order: Json; matchedBy: string }];
      return { status: "unique", order: await this.#record(order), matchedBy };
    } catch (error) {
      return toLookupError(error);
    }
  }

  async getOrder(orderId: string, scope: OrderScopeRule): Promise<OrderLookupResult> {
    try {
      if (!/^\d{1,12}$/.test(orderId)) return { status: "missing", triedReferences: [orderId] };
      const row = await this.#order(orderId);
      if (!row || String(row.id) !== orderId || !plentyScopeMatches(row, scope)) return { status: "missing", triedReferences: [orderId] };
      return { status: "unique", order: await this.#record(row), matchedBy: `Auftrags-ID=${orderId}` };
    } catch (error) {
      return toLookupError(error);
    }
  }

  /** GET only: the order's delivery address for a return label. */
  async returnAddress(orderId: string): Promise<ReturnAddress | null> {
    if (!/^\d{1,12}$/.test(orderId)) throw new Error("Ungültige Auftrags-ID.");
    const body = await this.#get(`orders/${encodeURIComponent(orderId)}`, [["with[]", "addresses"]]);
    if (!body || typeof body !== "object") throw new Error("Auftrag nicht gefunden.");
    return mapPlentyReturnAddress(body as Json);
  }

  /**
   * A write (PUT/POST). Never repeated after it was sent: only a refused login
   * (401, nothing executed) logs in again once. Timeouts and 5xx come back as
   * HttpError with `uncertain` (requestJson), for the caller to reconcile.
   */
  async #write(method: "PUT" | "POST", path: string, body: unknown, params: Array<[string, string]> = []): Promise<unknown> {
    const url = new URL(`${this.#baseUrl}/rest/${path}`);
    for (const [key, value] of params) url.searchParams.append(key, value);
    const call = async () =>
      requestJson(url, {
        method,
        headers: { Authorization: `Bearer ${await this.#token()}`, Accept: "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
        timeoutMs: this.#config.writeTimeoutMs ?? 60_000,
        fetchImpl: this.#config.fetchImpl,
      });
    try {
      return await call();
    } catch (error) {
      if (error instanceof HttpError && error.status === 401 && TOKENS.has(this.#cacheKey)) {
        TOKENS.delete(this.#cacheKey);
        return call();
      }
      throw error;
    }
  }

  async #shippingFacts(order: Json): Promise<ShippingOrderFacts> {
    const [names, weights] = await Promise.all([this.#names(), this.#variationWeights(order)]);
    const statusId = num(order.statusId);
    const lines = arr(order.orderItems)
      .filter((it) => { const t = num(it.typeId); return t === undefined || (GOODS_ITEM_TYPES.has(t) && t !== 3 && t !== 14); })
      .map((it) => {
        const variationId = str(it.itemVariationId);
        const weightG = variationId ? weights.get(variationId) : undefined;
        return { title: str(it.orderItemName) ?? "Position", quantity: num(it.quantity) ?? 0, ...(variationId ? { variationId } : {}), ...(weightG !== undefined ? { weightG } : {}) };
      });
    const known = lines.length > 0 && lines.every((l) => l.weightG !== undefined);
    const profile = arr(order.properties).find((p) => num(p.typeId) === PROPERTY_SHIPPING_PROFILE);
    const referrer = num(order.referrerId) !== undefined ? names.referrers.get(String(num(order.referrerId))) : undefined;
    const external = externalOrderNumber(order);
    return {
      orderId: String(order.id),
      ...(external ? { externalOrderId: external } : {}),
      ...(num(order.typeId) !== undefined ? { typeId: num(order.typeId) } : {}),
      ...(statusId !== undefined ? { statusId, status: statusText(statusId, names.statuses, str(order.statusName)) } : {}),
      ...(referrer ? { salesChannelName: referrer } : {}),
      ...(str(profile?.value) ? { shippingProfileId: str(profile?.value) } : {}),
      address: mapPlentyReturnAddress(order),
      lines,
      ...(known ? { weightG: Math.round(lines.reduce((sum, l) => sum + (l.weightG ?? 0) * l.quantity, 0)) } : {}),
    };
  }

  /** Gross weight in grams per ordered variation (weightG); best effort, a failure leaves the weight open. */
  async #variationWeights(order: Json): Promise<Map<string, number>> {
    const ids = [...new Set(arr(order.orderItems).map((it) => str(it.itemVariationId)).filter((v): v is string => !!v && /^\d{1,20}$/.test(v)))].slice(0, 20);
    const found = new Map<string, number>();
    try {
      await Promise.all(ids.map(async (variationId) => {
        const rows = entries(await this.#get("items/variations", [["id", variationId], ["itemsPerPage", "5"]]));
        const row = rows.find((r) => str(r.id) === variationId);
        const w = num(row?.weightG);
        if (w !== undefined && w > 0) found.set(variationId, w);
      }));
    } catch {
      // weight stays open; the person enters it
    }
    return found;
  }

  async #shippingOrder(orderId: string): Promise<Json | null> {
    if (!/^\d{1,12}$/.test(orderId)) return null;
    try {
      const body = await this.#get(`orders/${encodeURIComponent(orderId)}`, [["with[]", "addresses"]]);
      return body && typeof body === "object" && String((body as Json).id) === orderId ? (body as Json) : null;
    } catch (error) {
      if (error instanceof HttpError && error.status === 404) return null;
      throw error;
    }
  }

  /**
   * SendX: outbound shipping for an order. Routes from the official plentymarkets
   * OpenAPI file (openApiV2WithExamples, read 07.12.2026):
   *   GET  /rest/orders/shipping/presets                       shipping profiles (ParcelServicePreset: id, backendName)
   *   GET  /rest/orders/shipping/active_shipping_service_providers   (array of "mixed")
   *   GET  /rest/orders/shipping/package_types                 (ShippingPackageType: id, name)
   *   PUT  /rest/orders/{orderId}  { properties: [{ typeId: 2, value }] }   shipping profile (type 2 = SHIPPING_PROFILE)
   *   POST /rest/orders/{orderId}/shipping/packages  { packageId, weight }   packageId = package type, weight in grams
   *   GET  /rest/orders/{orderId}/shipping/shipping_information        { shippingStatus, shippingServiceProvider, registrationAt }
   *   POST /rest/orders/{orderId}/shipping/register_shipment?shippingProviderCode=…   SimpleRestResponse
   *   GET  /rest/orders/{orderId}/shipping/packages?with=labelBase64   OrderShippingPackage (packageNumber, labelBase64)
   *   PUT  /rest/orders/{orderId}  { statusId }
   * Not yet run against a live system; tested only with the local test double.
   */
  shipping(): ErpShippingApi {
    return {
      findByExternalOrderId: async (externalOrderId) => {
        const rows = entries(await this.#get("orders", [["externalOrderId", externalOrderId], ["itemsPerPage", "20"]]));
        const out: ShippingOrderFacts[] = [];
        for (const row of rows) {
          // Exact on the record: plenty ignores unknown filters. Returns and credit notes carry the same number.
          if (externalOrderNumber(row) !== externalOrderId) continue;
          const type = num(row.typeId);
          if (type !== undefined && type !== ORDER_TYPE_SALES) continue;
          const full = await this.#shippingOrder(String(row.id));
          if (full) out.push(await this.#shippingFacts(full));
        }
        return out;
      },
      getForShipping: async (orderId) => {
        const order = await this.#shippingOrder(orderId);
        return order ? this.#shippingFacts(order) : null;
      },
      shippingProfiles: async () =>
        entries(await this.#get("orders/shipping/presets", [["itemsPerPage", "250"]]))
          .map((p) => ({ id: str(p.id) ?? "", name: str(p.backendName) ?? str(p.name) ?? str(p.parcelServicePresetName) ?? `Profil ${str(p.id) ?? ""}` }))
          .filter((p) => p.id),
      shippingProviders: async () => mapProviders(await this.#get("orders/shipping/active_shipping_service_providers")),
      packageTypes: async () =>
        entries(await this.#get("orders/shipping/package_types"))
          .map((p) => ({ id: str(p.id) ?? "", name: str(p.name) ?? `Pakettyp ${str(p.id) ?? ""}` }))
          .filter((p) => p.id),
      shippingInformation: async (orderId) => {
        try {
          return mapShippingInformation(await this.#get(`orders/${encodeURIComponent(orderId)}/shipping/shipping_information`));
        } catch (error) {
          // No shipping information yet: not registered.
          if (error instanceof HttpError && error.status === 404) return { registered: false };
          throw error;
        }
      },
      packages: async (orderId, withLabel) => {
        const body = await this.#get(`orders/${encodeURIComponent(orderId)}/shipping/packages`, withLabel ? [["with", "labelBase64"]] : []);
        return entries(body).map(mapShippingPackage);
      },
      setShippingProfile: async (orderId, profileId) => {
        if (!/^\d{1,9}$/.test(profileId)) throw new Error("Ungültige Versandprofil-ID.");
        await this.#write("PUT", `orders/${encodeURIComponent(orderId)}`, { properties: [{ typeId: PROPERTY_SHIPPING_PROFILE, value: profileId }] });
      },
      createPackage: async (orderId, input) => {
        if (!/^\d{1,9}$/.test(input.packageTypeId)) throw new Error("Ungültige Pakettyp-ID.");
        const body = await this.#write("POST", `orders/${encodeURIComponent(orderId)}/shipping/packages`, { packageId: Number(input.packageTypeId), weight: Math.round(input.weightG), ...(input.packageNumber ? { packageNumber: input.packageNumber } : {}) });
        const pkg = mapShippingPackage(body && typeof body === "object" ? (body as Json) : {});
        if (!pkg.id) throw new HttpError("plentymarkets hat das Paket ohne ID zurückgegeben.", 0, false, true);
        return pkg;
      },
      registerShipment: async (orderId, providerCode) => {
        const body = await this.#write("POST", `orders/${encodeURIComponent(orderId)}/shipping/register_shipment`, undefined, [["shippingProviderCode", providerCode]]);
        return { messages: restMessages(body) };
      },
      setStatus: async (orderId, statusId) => {
        if (!Number.isFinite(statusId) || statusId <= 0 || statusId >= 100) throw new Error("Ungültiger Auftragsstatus.");
        await this.#write("PUT", `orders/${encodeURIComponent(orderId)}`, { statusId });
      },
    };
  }

  async checkAccess(): Promise<{ ok: boolean; detail: string }> {
    try {
      await this.#get("orders", [["itemsPerPage", "1"]]);
      return { ok: true, detail: "Anmeldung und lesender Zugriff auf Aufträge erfolgreich." };
    } catch (error) {
      const detail = error instanceof HttpError && error.status === 401
        ? "plentymarkets lehnt die Anmeldung ab (401): Benutzername oder Passwort prüfen."
        : error instanceof HttpError && error.status === 403
          ? "Der plentymarkets-Benutzer darf Aufträge nicht lesen (403). Rechte des REST-Benutzers prüfen."
          : (error as Error).message;
      return { ok: false, detail };
    }
  }
}

/** active_shipping_service_providers answers an array of "mixed": plain codes or objects. */
export function mapProviders(body: unknown): ShippingOption[] {
  const list = Array.isArray(body) ? body : body && typeof body === "object" ? Object.values(body as Json) : [];
  const out: ShippingOption[] = [];
  for (const v of list) {
    if (typeof v === "string" && v.trim()) out.push({ id: v.trim(), name: v.trim() });
    else if (v && typeof v === "object") {
      const o = v as Json;
      const id = str(o.shippingServiceProviderCode) ?? str(o.code) ?? str(o.identifier) ?? str(o.name);
      if (id) out.push({ id, name: str(o.name) ?? str(o.backendName) ?? id });
    }
  }
  return [...new Map(out.map((o) => [o.id, o])).values()];
}

/** shippingStatus empty, "canceled" or "reset" = not registered; anything else counts as registered (never register twice). */
export function mapShippingInformation(body: unknown): ShippingRegistration {
  const b = body && typeof body === "object" ? (body as Json) : {};
  const status = str(b.shippingStatus)?.trim();
  const registered = !!status && !/cancel|storn|reset|delet|^open$|^none$/i.test(status);
  const at = b.registrationAt;
  return {
    registered,
    ...(status ? { status } : {}),
    ...(str(b.shippingServiceProvider) ? { provider: str(b.shippingServiceProvider) } : {}),
    ...(at !== undefined && at !== null && at !== "" && at !== 0 ? { registeredAt: typeof at === "number" ? new Date(at * 1000).toISOString() : String(at) } : {}),
  };
}

export function mapShippingPackage(p: Json): ShippingPackageFact {
  const b64 = str(p.labelBase64);
  const pdf = b64 ? Buffer.from(b64, "base64") : undefined;
  return {
    id: str(p.id) ?? "",
    ...(str(p.packageNumber)?.trim() ? { packageNumber: str(p.packageNumber)!.trim() } : {}),
    ...(str(p.packageId) ? { packageTypeId: str(p.packageId) } : {}),
    ...(num(p.weight) !== undefined ? { weightG: num(p.weight) } : {}),
    ...(pdf && pdf.subarray(0, 5).toString("latin1") === "%PDF-" ? { labelPdf: pdf } : {}),
  };
}

/** Messages of a SimpleRestResponse (shape not documented: strings, {message}, or error/success lists). */
export function restMessages(body: unknown): string[] {
  const out: string[] = [];
  const walk = (v: unknown, depth: number) => {
    if (depth > 3 || out.length >= 10) return;
    if (typeof v === "string" && v.trim()) out.push(v.trim().slice(0, 300));
    else if (Array.isArray(v)) v.forEach((x) => walk(x, depth + 1));
    else if (v && typeof v === "object") for (const [k, x] of Object.entries(v as Json)) if (/message|error|success|info|warning/i.test(k) || Array.isArray(x)) walk(x, depth + 1);
  };
  walk(body, 0);
  return out;
}

function toLookupError(error: unknown): OrderLookupResult {
  if (error instanceof HttpError) return { status: "error", error: `plentymarkets: ${error.message}`, retryable: error.retryable };
  return { status: "error", error: (error as Error).message, retryable: true };
}

/** For tests: forget cached tokens and names. */
export function resetPlentyCaches(): void {
  TOKENS.clear();
  NAMES.clear();
}
