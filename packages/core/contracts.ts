/**
 * Service-level extension contracts. Message transport, order context and AI
 * proposals are deliberately independent: a channel never looks up orders, an
 * order provider never sends messages, and an AI provider never gets routes,
 * recipients, credentials or send rights.
 */

import type { ReturnAddress } from "./return-label.ts";

/** Every persisted or executable object belongs to exactly one workspace. */
export interface WorkspaceScope {
  workspaceId: string;
}

/**
 * Three separate states, as required by the build plan: documented by the vendor,
 * configured for this installation, and verified with this concrete account.
 * Only `verified` may unlock unattended behaviour such as sending.
 */
export type CapabilityState = "not_implemented" | "documented" | "configured" | "verified";

export interface ConnectorCapabilities {
  receive: CapabilityState;
  reply: CapabilityState;
  attachments: CapabilityState;
  pushNotifications: CapabilityState;
  sendReconciliation: CapabilityState;
}

import type { MarketplaceOrderView } from "./marketplace-order.ts";

export type { SourcePlatform } from "./marketplaces.ts";
import type { SourcePlatform } from "./marketplaces.ts";

export interface MessageAddress {
  address: string;
  name?: string;
}

/** A message as delivered by a channel adapter, before persistence. */
export interface IngressMessage {
  /** Stable provider id (Graph: immutable id). Unique per connection. */
  externalMessageId: string;
  /** RFC 5322 Message-ID when the transport has one. Used for duplicate detection. */
  internetMessageId?: string;
  /** Provider thread identity (Graph conversationId, eBay conversationId, Kaufland ticket id...). */
  externalThreadKey: string;
  /** Folder or resource the message was read from (e.g. inbox, sentitems). */
  resource: string;
  direction: "inbound" | "outbound";
  from: MessageAddress;
  to: ReadonlyArray<MessageAddress>;
  replyTo: ReadonlyArray<MessageAddress>;
  subject: string;
  bodyText: string;
  receivedAt: Date;
  /** Selected transport headers kept for provenance (Message-ID, In-Reply-To, References, x-supportx-*). */
  headers: Readonly<Record<string, string>>;
  hasAttachments: boolean;
  /**
   * Keys that let a later native adapter recognise an email copy of the same
   * platform message (e.g. "kaufland:ticket:123"). Only set when the connector
   * can derive them from trustworthy data; never from free text similarity.
   */
  aliasKeys: ReadonlyArray<string>;
}

export interface SyncResult {
  messages: ReadonlyArray<IngressMessage>;
  /** Items removed remotely; kept locally for audit, only flagged. */
  removedExternalIds: ReadonlyArray<string>;
  /** Opaque, per-resource cursors to persist after the batch is stored. */
  cursors: Readonly<Record<string, string>>;
  /** True when a cursor was invalid and the adapter restarted a full sync. */
  cursorReset: boolean;
}

export interface ReplyRequest {
  /** External id of the inbound message being answered; the transport derives the recipient from it. */
  inReplyToExternalId: string;
  /** Thread of the inbound message (Graph conversationId, `ebay:conversation:<id>`, `kaufland:ticket:<id>`...). */
  externalThreadKey: string;
  bodyText: string;
  /** Local outbox id, embedded so a later reconciliation can find the sent copy. */
  outboxMarker: string;
  /** Files approved together with the text (PDFs from the workspace documents). */
  attachments?: ReplyAttachment[];
  /**
   * Phone cases have no message to reply to: the answer goes out as a new mail to
   * the address weclapp keeps for the order (never one the caller named). Mail only.
   */
  newMail?: { to: string; subject: string };
}

export interface ReplyAttachment {
  name: string;
  contentType: string;
  data: Buffer;
}

/**
 * Forward one stored mail to addresses a person typed in. "original": the mailbox
 * forwards the message itself (Graph keeps body and file attachments). "text": a
 * new mail with prepared text only, for marketplace relay mails whose sender
 * address must not leave the mailbox.
 */
export type ForwardRequest =
  | { mode: "original"; externalMessageId: string; to: ReadonlyArray<string>; comment: string; marker: string }
  | { mode: "text"; to: ReadonlyArray<string>; subject: string; bodyText: string; marker: string; attachments?: ReplyAttachment[] };

export type ReplyOutcome =
  | { state: "provider_accepted"; externalMessageId?: string }
  /** The request may or may not have been executed (timeout, connection reset). */
  | { state: "uncertain"; error: string }
  /** The provider definitely rejected the request; nothing was sent. */
  | { state: "rejected"; error: string; retryable: boolean };

export type ReconcileOutcome =
  | { state: "found"; externalMessageId: string; internetMessageId?: string }
  | { state: "not_found" }
  | { state: "unknown"; error: string };

/** A file the customer attached to a message (listed on demand, never stored). */
export interface AttachmentInfo {
  id: string;
  name: string;
  contentType: string;
  size: number;
}

export interface AttachmentFile extends AttachmentInfo {
  data: Buffer;
}

/**
 * Message transport adapter. Implementations: Microsoft Graph mail, eBay Commerce
 * Message API, Kaufland Seller API tickets and Mirakl inbox (Shop Apotheke).
 * Amazon is handled as a relay route on top of the Microsoft adapter. See
 * packages/connectors/catalog.ts for what is verified against a real account.
 */
export interface MessageChannel {
  readonly kind: string;
  readonly capabilities: ConnectorCapabilities;
  /** Mailbox/account identity used to recognise our own outbound messages. */
  readonly ownAddresses: ReadonlyArray<string>;
  /** Read changes since the stored cursors. Must be safe to repeat. */
  sync(cursors: Readonly<Record<string, string>>): Promise<SyncResult>;
  /** Attachments of one message, read live from the provider (optional per connector). */
  listAttachments?(externalMessageId: string, externalThreadKey: string): Promise<AttachmentInfo[]>;
  getAttachment?(externalMessageId: string, externalThreadKey: string, attachmentId: string): Promise<AttachmentFile>;
  /** Only the outbox worker may call this, after its atomic precondition check. */
  sendReply(request: ReplyRequest): Promise<ReplyOutcome>;
  /** Forward a mail to other addresses (mail connectors only). Called once per confirmed forward. */
  forwardMessage?(request: ForwardRequest): Promise<ReplyOutcome>;
  /**
   * Look for a sent copy after an uncertain send. Mail carries the outbox marker
   * header; marketplace APIs have no custom headers, so their adapters match our
   * own message in the thread by exact (normalised) text instead.
   */
  reconcileReply(marker: string, since: Date, threadKey: string, sentBody: string): Promise<ReconcileOutcome>;
  /** Cheap connectivity/permission check for the setup screen. */
  checkAccess(): Promise<{ ok: boolean; detail: string }>;
  /** The order as the marketplace shows it, read on a person's click (marketplace API channels only). Null = not found. */
  lookupOrder?(orderId: string): Promise<MarketplaceOrderView | null>;
  /** The invoice document as the ERP renders it (read-only), for attaching to a reply. */
  downloadInvoicePdf?(invoiceId: string): Promise<{ data: Buffer; contentType: string }>;
}

export interface CreditSourceInvoice {
  id: string;
  invoiceNumber?: string;
  status?: string;
  type?: string;
  currency?: string;
  grossCents: number;
  shippingGrossCents: number;
  items: Array<{ id: string; title: string; articleNumber?: string; quantity: number; grossCents: number }>;
}

export interface CreditNoteDraftInput {
  lines: ReadonlyArray<{ itemId: string; grossCents: number }>;
  shippingGrossCents: number;
}

export interface CreditNoteDraftResult {
  id: string;
  /** False when the draft was created but the amounts could not be set: the person must correct it in the ERP. */
  adjusted: boolean;
  adjustError?: string;
  number?: string;
  status?: string;
  grossCents: number;
}

/** Result of cancelling an order without invoice in the ERP (refund before invoicing). */
export interface OrderCancelResult {
  /** Order status after the call, e.g. CANCELLED (or MANUALLY_CLOSED when the ERP closed instead of cancelling). */
  orderStatus?: string;
  orderNumber?: string;
  /** Shipments of the order: status before and after. A shipment already cancelled is listed unchanged. */
  shipments: ReadonlyArray<{ id: string; number?: string; before?: string; after?: string }>;
}

/** The order facts a cancellation depends on, read fresh and lean. */
export interface OrderCancelCheck {
  orderId: string;
  orderNumber?: string;
  status?: string;
  /** The ERP's own flag that the order is invoiced (weclapp salesOrder.invoiced). */
  invoiced: boolean;
  /** Invoices of the order that are not credit notes and not cancelled. */
  invoiceNumbers: ReadonlyArray<string>;
  grossAmount?: number;
  shipments: ReadonlyArray<{ id: string; number?: string; status?: string }>;
}

// ---------------------------------------------------------------------------
// Order context

export interface OrderScopeRule {
  /**
   * Which weclapp field identifies orders of a merchant account. Verified on the
   * returned record, not only passed as a query filter.
   */
  field: "salesChannel" | "customerId" | "ecommerceConnectionId" | "tag" | "none";
  value: string;
}

export interface OrderLineFact {
  id: string;
  position?: number;
  title: string;
  articleId?: string;
  /** Article in the ERP the position is linked to (name may differ from the order title). */
  articleNumber?: string;
  articleName?: string;
  quantity: number;
  shippedQuantity?: number;
  returnedQuantity?: number;
  /** Set (bundle) line this line is a part of (weclapp salesOrderItem.parentItemId). */
  parentLineId?: string;
  /** Line total incl. VAT and line discount in the order currency (weclapp salesOrderItem.grossAmount). */
  grossAmount?: number;
  /** Weight of one unit from the linked ERP article, in kg (weclapp articleGrossWeight / articleNetWeight). */
  grossWeightKg?: number;
  netWeightKg?: number;
  /**
   * Stock of the linked ERP article when the order was retrieved. "read": sum over
   * all warehouses (weclapp warehouseStock; plentymarkets netStock = available).
   * "not_stocked": the article keeps no stock (service, set). "failed": not readable.
   */
  stock?: { state: "read"; quantity: number; physical?: number } | { state: "not_stocked" | "failed" };
  /** Page of the linked article in the ERP's web interface, built from the connection address. */
  articleUrl?: string;
}

export interface ParcelFact {
  id?: string;
  trackingId?: string;
  trackingUrl?: string;
  carrierId?: string;
  reference?: string;
  /** "parcels" (current) or "legacy_package_tracking" (deprecated single field). */
  source: "parcels" | "legacy_package_tracking";
  /** Weight booked on this parcel in the ERP, in kg. Not a carrier measurement unless the ERP took it from one. */
  weightKg?: number;
}

export interface ShipmentFact {
  id: string;
  shipmentNumber?: string;
  /** Status as recorded in the ERP. Not a carrier scan unless the ERP says so. */
  erpStatus?: string;
  erpStatusAt?: string;
  statusHistory: ReadonlyArray<{ status: string; at?: string }>;
  shippingDate?: string;
  deliveryDate?: string;
  items: ReadonlyArray<{ orderLineId?: string; title?: string; quantity: number }>;
  parcels: ReadonlyArray<ParcelFact>;
  /** Package weight booked on the shipment in the ERP, in kg (weclapp packageWeight). */
  weightKg?: number;
  /** Return labels weclapp created for this shipment (shippingReturnLabelsCount). A label alone is no return. */
  returnLabels?: number;
  /**
   * Recipient postal code of the shipment (weclapp recipientAddress.zipcode). Only
   * sent to the carrier so it shows tracking details; never part of AI facts.
   */
  recipientPostalCode?: string;
}

export type { ReturnFact } from "./returns.ts";
import type { ReturnFact } from "./returns.ts";

export interface InvoiceFact {
  id: string;
  invoiceNumber?: string;
  invoiceDate?: string;
  status?: string;
  paymentStatus?: string;
  /** e.g. STANDARD_INVOICE, CREDIT_NOTE (weclapp salesInvoiceType). */
  type?: string;
  /** Total incl. VAT in the record currency (weclapp salesInvoice.grossAmount). */
  grossAmount?: number;
  /** Shipping cost items on this invoice or credit note, incl. VAT (sum of shippingCostItems[].grossAmount). */
  shippingGrossAmount?: number;
}

/** Order systems (ERP) behind OrderProvider. One per workspace. */
export type ErpProvider = "weclapp" | "plentymarkets";

export function erpName(provider: ErpProvider | string | undefined): string {
  return provider === "plentymarkets" ? "plentymarkets" : "weclapp";
}

export interface OrderRecord {
  provider: ErpProvider;
  id: string;
  orderNumber?: string;
  orderNumberAtCustomer?: string;
  orderDate?: string;
  status?: string;
  salesChannel?: string;
  /** Name of the sales channel as set up in weclapp (salesChannel/activeSalesChannels), e.g. "DocMorris". */
  salesChannelName?: string;
  ecommerceConnectionId?: string;
  customerId?: string;
  tags: ReadonlyArray<string>;
  lines: ReadonlyArray<OrderLineFact>;
  shipments: ReadonlyArray<ShipmentFact>;
  invoices: ReadonlyArray<InvoiceFact>;
  /**
   * Customer returns of this order. Undefined in snapshots taken before returns
   * were read (shown as "nicht geprüft"); an empty list means none was found.
   */
  returns?: ReadonlyArray<ReturnFact>;
  /** Reading the returns failed or was refused by the tenant; the list may be incomplete. */
  returnsError?: string;
  /** Order total incl. VAT and shipping (weclapp salesOrder.grossAmount). */
  grossAmount?: number;
  /** Shipping costs charged on the order, incl. VAT (sum of shippingCostItems[].grossAmount). */
  shippingGrossAmount?: number;
  /** Order currency, e.g. "EUR" (weclapp currency.name of recordCurrencyId); undefined when it could not be read. */
  currency?: string;
  /** True when amounts were read; snapshots taken before lack the flag and show no amount check. */
  amountsRead?: boolean;
  /** True when article and package weights were read; snapshots taken before lack the flag. */
  weightsRead?: boolean;
  /** When this application fetched the record. Event times are kept per fact. */
  retrievedAt: string;
}

export type OrderLookupResult =
  | { status: "unique"; order: OrderRecord; matchedBy: string }
  | { status: "ambiguous"; candidates: ReadonlyArray<{ id: string; orderNumber?: string; matchedBy: string }> }
  /** outOfScopeMatches: records with this reference exist, but only for another merchant account. */
  | { status: "missing"; triedReferences: ReadonlyArray<string>; outOfScopeMatches?: number; rejectedFilters?: ReadonlyArray<string> }
  | { status: "error"; error: string; retryable: boolean };

/** A number from the customer's message and where to look it up. */
export interface ReferenceQuery {
  value: string;
  kind: "order" | "invoice" | "tracking";
}

/** Order context, read only, plus optional writes after a person confirmed them: a credit note draft, or cancelling an order without invoice. Implemented for weclapp and (read only) plentymarkets. */
export interface OrderProvider {
  readonly kind: ErpProvider;
  findOrders(references: ReadonlyArray<ReferenceQuery>, scope: OrderScopeRule): Promise<OrderLookupResult>;
  getOrder(orderId: string, scope: OrderScopeRule): Promise<OrderLookupResult>;
  checkAccess(): Promise<{ ok: boolean; detail: string }>;
  /** The invoice document as the ERP renders it (read-only), for attaching to a reply. */
  downloadInvoicePdf?(invoiceId: string): Promise<{ data: Buffer; contentType: string }>;
  /** An invoice with its lines, for a credit note. Read only. */
  getInvoiceForCredit?(invoiceId: string): Promise<CreditSourceInvoice>;
  /**
   * Creates a credit note for the invoice as a draft (not booked, no open item),
   * with only the given lines at the given gross amounts and the given shipping.
   * A person checks and books it in the ERP.
   */
  createCreditNoteDraft?(invoiceId: string, input: CreditNoteDraftInput): Promise<CreditNoteDraftResult>;
  /**
   * Cancels an order that has no invoice yet, together with its shipments that
   * have not left (refund before invoicing). Refuses, before writing anything,
   * when the order is invoiced or a shipment is shipped or delivered.
   */
  cancelOrderWithoutInvoice?(orderId: string): Promise<OrderCancelResult>;
  /** Only what a cancellation needs (order status, invoiced flag, invoices, shipments), in three small reads. Read only. */
  cancelCheck?(orderId: string): Promise<OrderCancelCheck>;
  /** What a caller must know about the order and where its invoices go (phone hotline). Read only, never stored. */
  callerCheck?(orderId: string): Promise<CallerCheckData>;
  /** The customer's address for a return label (delivery address first). Read only, not stored with the case. */
  returnAddress?(orderId: string): Promise<ReturnAddress | null>;
  /** Outbound shipping in the ERP (SendX): shipping profile, package, carrier registration, label. Only plentymarkets. */
  shipping?(): ErpShippingApi;
}

// ---------------------------------------------------------------------------
// Outbound shipping in the ERP (SendX)

/** An order as SendX needs it to make a shipping label. Read only. */
export interface ShippingOrderFacts {
  orderId: string;
  externalOrderId?: string;
  typeId?: number;
  statusId?: number;
  /** "[5.1] Versandbereit" */
  status?: string;
  salesChannelName?: string;
  /** Current shipping profile (order property type 2). */
  shippingProfileId?: string;
  address: ReturnAddress | null;
  lines: Array<{ title: string; quantity: number; variationId?: string; weightG?: number }>;
  /** Sum of the article weights, only when every line has one. */
  weightG?: number;
}

export interface ShippingPackageFact {
  id: string;
  packageNumber?: string;
  packageTypeId?: string;
  weightG?: number;
  /** Only when read with the label. */
  labelPdf?: Buffer;
}

export interface ShippingRegistration {
  /** True when the ERP says the order is registered with a carrier (never registered twice). */
  registered: boolean;
  status?: string;
  provider?: string;
  registeredAt?: string;
}

export interface ShippingOption {
  id: string;
  name: string;
}

/**
 * Writes are separate, explicit calls; none of them is retried after sending
 * (only a refused login, 401, is repeated once). An unclear answer surfaces as
 * HttpError with `uncertain`.
 */
export interface ErpShippingApi {
  /** Sales orders whose external order number is exactly this one. */
  findByExternalOrderId(externalOrderId: string): Promise<ShippingOrderFacts[]>;
  getForShipping(orderId: string): Promise<ShippingOrderFacts | null>;
  shippingProfiles(): Promise<ShippingOption[]>;
  /** Active shipping service providers; `id` is the code register_shipment takes. */
  shippingProviders(): Promise<ShippingOption[]>;
  packageTypes(): Promise<ShippingOption[]>;
  shippingInformation(orderId: string): Promise<ShippingRegistration>;
  packages(orderId: string, withLabel: boolean): Promise<ShippingPackageFact[]>;
  setShippingProfile(orderId: string, profileId: string): Promise<void>;
  /** `packageNumber`: a number from a carrier outside the ERP (e.g. GEL Express), kept as tracking in the order. */
  createPackage(orderId: string, input: { packageTypeId: string; weightG: number; packageNumber?: string }): Promise<ShippingPackageFact>;
  registerShipment(orderId: string, providerCode: string): Promise<{ messages: string[] }>;
  setStatus(orderId: string, statusId: number): Promise<void>;
}

/** Order addresses for checking a caller; kept only for the duration of one tool call. */
export interface CallerCheckData {
  /** Postal codes of the invoice, delivery and record address (and of shipments). */
  postalCodes: ReadonlyArray<string>;
  /** Last names on those addresses (company names are too guessable). */
  lastNames: ReadonlyArray<string>;
  /** Where weclapp sends invoices for this order: salesInvoiceEmailAddresses, else recordEmailAddresses (toAddresses). */
  invoiceEmails: ReadonlyArray<string>;
}

// ---------------------------------------------------------------------------
// AI proposals

export type CaseIntent =
  | "parcel_status"
  | "wrong_item"
  | "damaged_item"
  | "return_request"
  | "invoice"
  | "product_question"
  | "other";

export type CaseRisk = "health" | "legal" | "refund" | "replacement" | "cancellation" | "delivery_disputed" | "identity_uncertain" | "abusive" | "other";

export type SuggestedAction = "none" | "ask_customer" | "check_return_label" | "propose_replacement" | "propose_refund" | "escalate";

/** A verified fact the model may use. Only facts in this list may be cited. */
export interface AllowedFact {
  id: string;
  text: string;
  source: string;
  observedAt?: string;
}

export interface ProposalInput {
  /** Conversation, oldest first. Internal notes are never included. */
  messages: ReadonlyArray<{ direction: "inbound" | "outbound"; text: string; at: string }>;
  facts: ReadonlyArray<AllowedFact>;
  /** Order matching outcome, so the model knows whether data is missing. */
  orderStatus: "unique" | "ambiguous" | "missing" | "error" | "not_checked";
  sourcePlatform: SourcePlatform;
  language: string;
  tone: string;
  signature: string;
  /** What a person decided before the reply is written. */
  decision?: ReplyDecision;
  /** Plausibility hints (e.g. pack size the customer names is not in the order). */
  hints?: ReadonlyArray<string>;
  /**
   * Photos the customer attached in this conversation. `data` is only loaded for
   * providers that can look at images; the count alone stops "send us a photo".
   */
  customerImages?: ReadonlyArray<CustomerImage>;
  /** Earlier replies the team sent in similar cases (anonymised), as guidance for approach and wording. */
  examples?: ReadonlyArray<ReplyExample>;
}

export interface CustomerImage {
  name: string;
  contentType: string;
  data?: Buffer;
}

/** What the model saw on the customer's photos; a proposal for the reviewer, never an action. */
export interface DamageAssessment {
  /** Short German description of what is damaged and how much of the order is affected. */
  finding: string;
  /** Suggested partial refund in percent of the goods value of the order; null when the photos do not allow an estimate. */
  refundPercent: number | null;
}

/** A reply a person sent in an earlier, similar case. Personal and order data are replaced by markers. */
export interface ReplyExample {
  topic: string | null;
  decision: string | null;
  customerText: string;
  finalText: string;
  /** True when the person changed the proposed text before sending. */
  edited: boolean;
}

export type ReplyDecision = "customer_right" | "customer_wrong" | "ask_customer" | "wrap_up";

export interface PolishInput {
  text: string;
  messages: ProposalInput["messages"];
  facts: ReadonlyArray<AllowedFact>;
  language: string;
  tone: string;
  signature: string;
}

export interface Proposal {
  intent: CaseIntent;
  language: string;
  summary: string;
  replyText: string;
  citedFactIds: ReadonlyArray<string>;
  missingInformation: ReadonlyArray<string>;
  suggestedActions: ReadonlyArray<SuggestedAction>;
  risks: ReadonlyArray<CaseRisk>;
  /** Only when the customer's photos were inspected. */
  damageAssessment?: DamageAssessment | null;
}

/** One mail of a "Zusammenfassung erstellen und schließen" run (advertising or system mails). */
export interface DigestMail {
  /** Short reference ("m1", "m2", …); the model answers with these, never with ids. */
  ref: string;
  from: string;
  subject: string;
  receivedAt: string;
  /** Beginning of the newest mail text, already shortened. */
  text: string;
}
export interface DigestInput {
  tab: "info" | "system";
  mails: ReadonlyArray<DigestMail>;
}
export interface DigestGroup {
  title: string;
  summary: string;
  /** Needs a person: stays open instead of being closed with the rest. */
  important: boolean;
  /** Why it is important (empty if not). */
  reason: string;
  refs: string[];
}
export interface Digest {
  /** Two or three sentences: what was reported overall. */
  overview: string;
  groups: DigestGroup[];
}

export interface AiProvider {
  readonly id: string;
  readonly model: string;
  readonly promptVersion: string;
  /** Provider can look at customer photos (images are downloaded only then). */
  readonly vision?: boolean;
  propose(input: ProposalInput): Promise<Proposal>;
  /** Rewrite a person's text friendly and customer-oriented; only providers with a language model offer it. */
  polish?(input: PolishInput): Promise<string>;
  /** Overview of many advertising or system mails; only providers with a language model offer it. */
  digest?(input: DigestInput): Promise<Digest>;
}
