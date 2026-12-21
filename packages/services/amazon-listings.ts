import { AMAZON_MARKETPLACES, amazonMarketplace, maskIdentifier, type AmazonRegion } from "../core/amazon-marketplaces.ts";
import { AmazonListingsClient, type CatalogItem, type ListingInfo } from "../connectors/amazon/listings.ts";
import type { AllowedFact } from "../core/contracts.ts";
import { asinsFromText, buildProductFacts, marketplaceOfRelay } from "../core/product-question.ts";
import { HttpError } from "../connectors/http.ts";
import { AmazonRefundsClient } from "../connectors/amazon/refunds.ts";
import { many, one, withTx, type Queryable } from "../storage/db.ts";
import { operatorAmazonApp } from "../storage/config.ts";
import { audit } from "./audit.ts";
import { parseSecret } from "./connections.ts";
import { requireRole, ServiceError, type Actor, type AppContext } from "./context.ts";

/**
 * Close a wrong Amazon offer from a case (e.g. the listing shows two bottles,
 * the article is one). Only a signed-in person can do it, always after reading
 * the listing and confirming; never the worker, an automation or the AI.
 */

export interface AmazonConnectionRow {
  id: string;
  workspace_id: string;
  region: AmazonRegion;
  seller_id: string;
  /** Name people see when they pick the account; null = shown by the masked seller ID. */
  label: string | null;
  marketplace_ids: string[];
  /** Null when the installation's app (.env) is used. */
  client_id: string | null;
  operator_app: boolean;
  secret_id: string;
  api_base_url: string | null;
  token_url: string | null;
  status: string;
  last_checked_at: Date | null;
  last_error: string | null;
  refunds_enabled: boolean;
}

export interface AmazonSecret {
  /** Absent when the installation's app (.env) is used. */
  clientSecret?: string;
  refreshToken: string;
}

const PENDING_STALE_MS = 5 * 60_000;

/** All Amazon seller accounts of the workspace, oldest first. */
export async function loadConnections(q: Queryable, workspaceId: string): Promise<AmazonConnectionRow[]> {
  return many<AmazonConnectionRow>(q, "SELECT * FROM amazon_listing_connections WHERE workspace_id = $1 ORDER BY created_at, id", [workspaceId]);
}

export async function loadConnectionById(q: Queryable, workspaceId: string, id: string): Promise<AmazonConnectionRow | null> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  return one<AmazonConnectionRow>(q, "SELECT * FROM amazon_listing_connections WHERE workspace_id = $1 AND id = $2", [workspaceId, id]);
}

/** The account's name for people: its label, else the masked seller ID. */
export const accountName = (row: Pick<AmazonConnectionRow, "label" | "seller_id">): string => row.label ?? `Konto ${maskIdentifier(row.seller_id)}`;

/**
 * The account an action in a case uses: the chosen one, or the only one. With
 * several accounts and none chosen the person must pick, nothing is guessed.
 */
export async function pickConnection(q: Queryable, workspaceId: string, accountId: string | undefined): Promise<AmazonConnectionRow> {
  if (accountId) {
    const row = await loadConnectionById(q, workspaceId, accountId);
    if (!row) throw new ServiceError(404, "ACCOUNT_NOT_FOUND", "Dieses Amazon-Konto gibt es nicht (mehr). Bitte neu wählen.");
    return row;
  }
  const rows = await loadConnections(q, workspaceId);
  if (rows.length === 0) throw new ServiceError(409, "NOT_CONNECTED", "Kein Amazon-Zugang hinterlegt. Bitte in den Einstellungen unter „Amazon-Konten“ eintragen.");
  if (rows.length > 1) throw new ServiceError(400, "ACCOUNT_REQUIRED", "Es sind mehrere Amazon-Konten verbunden. Bitte das Konto wählen.");
  return rows[0]!;
}

async function ownedConnection(q: Queryable, workspaceId: string, id: string): Promise<AmazonConnectionRow> {
  const row = await loadConnectionById(q, workspaceId, id);
  if (!row) throw new ServiceError(404, "NOT_FOUND", "Dieses Amazon-Konto ist nicht hinterlegt.");
  return row;
}

/** Trimmed account name, or undefined when empty. */
export function cleanLabel(v: string | undefined): string | undefined {
  const t = v?.trim().replace(/\s+/g, " ");
  if (!t) return undefined;
  if (t.length > 60) throw new ServiceError(400, "INVALID", "Der Name des Kontos ist zu lang (höchstens 60 Zeichen).");
  return t;
}

/** Credentials of the stored access, for an SP-API client. Server only. */
export async function amazonClientConfig(ctx: AppContext, q: Queryable, row: AmazonConnectionRow) {
  const secret = parseSecret<AmazonSecret>(await ctx.secrets.read(q, row.workspace_id, row.secret_id), "Amazon");
  let app: { clientId: string; clientSecret: string };
  if (row.operator_app) {
    const operator = operatorAmazonApp(ctx.config);
    if (!operator) throw new ServiceError(409, "AMAZON_APP_MISSING", "Der Amazon-Zugang dieser Installation fehlt (AMAZON_SP_APP_ID, AMAZON_SP_CLIENT_ID, AMAZON_SP_CLIENT_SECRET). Bitte den Betreiber fragen.");
    app = { clientId: operator.clientId, clientSecret: operator.clientSecret };
  } else {
    if (!row.client_id || !secret.clientSecret) throw new ServiceError(409, "NOT_CONNECTED", "Client-ID oder Client-Secret fehlen. Bitte unter „Ändern“ eintragen.");
    app = { clientId: row.client_id, clientSecret: secret.clientSecret };
  }
  return {
    region: row.region,
    sellerId: row.seller_id,
    clientId: app.clientId,
    clientSecret: app.clientSecret,
    refreshToken: secret.refreshToken,
    apiBaseUrl: row.api_base_url ?? undefined,
    tokenUrl: row.token_url ?? undefined,
    allowTestEndpoints: ctx.config.ALLOW_TEST_ENDPOINTS,
  };
}

async function clientFor(ctx: AppContext, q: Queryable, row: AmazonConnectionRow): Promise<AmazonListingsClient> {
  const config = await amazonClientConfig(ctx, q, row);
  try {
    return new AmazonListingsClient(config);
  } catch (error) {
    throw new ServiceError(409, "NOT_CONNECTED", (error as Error).message);
  }
}

/** What the settings page may see: identifiers masked, secrets only as "hinterlegt". */
export async function getAmazonListingSettings(ctx: AppContext, actor: Actor) {
  const rows = await loadConnections(ctx.db, actor.workspaceId);
  // Whether this installation has its own SP-API app: then a merchant only clicks "Bei Amazon anmelden".
  const operatorApp = !!operatorAmazonApp(ctx.config);
  return {
    operatorApp,
    marketplaces: AMAZON_MARKETPLACES,
    accounts: rows.map((row) => ({
      id: row.id,
      label: row.label,
      name: accountName(row),
      viaOperatorApp: row.operator_app,
      region: row.region,
      sellerIdHint: maskIdentifier(row.seller_id),
      clientIdHint: row.client_id ? maskIdentifier(row.client_id) : null,
      marketplaceIds: row.marketplace_ids,
      status: row.status,
      lastCheckedAt: row.last_checked_at,
      lastError: row.last_error,
      refundsEnabled: row.refunds_enabled,
    })),
  };
}

export interface AmazonConnectionInput {
  /** The account to change; absent = add another account. */
  accountId?: string;
  label?: string;
  region?: string;
  marketplaceIds?: string[];
  sellerId?: string;
  clientId?: string;
  clientSecret?: string;
  refreshToken?: string;
  /** Test doubles only. */
  apiBaseUrl?: string;
  tokenUrl?: string;
}

/**
 * Create or change the access. On a change, fields left empty keep their stored
 * value, so a person can e.g. replace only the refresh token.
 */
export async function saveAmazonListingConnection(ctx: AppContext, actor: Actor, input: AmazonConnectionInput): Promise<void> {
  requireRole(actor, ["owner"]);
  const t = (v?: string) => v?.trim() || undefined;
  await withTx(ctx.db, async (tx) => {
    const existing = input.accountId ? await ownedConnection(tx, actor.workspaceId, input.accountId) : null;
    const label = input.label === undefined ? existing?.label ?? null : cleanLabel(input.label) ?? null;
    const region = (t(input.region) ?? existing?.region) as AmazonRegion | undefined;
    if (!region || !["eu", "na", "fe"].includes(region)) throw new ServiceError(400, "INVALID", "Bitte die Amazon-Region wählen.");
    const marketplaceIds = input.marketplaceIds ? [...new Set(input.marketplaceIds.map((m) => m.trim()).filter(Boolean))] : existing?.marketplace_ids ?? [];
    if (marketplaceIds.length === 0) throw new ServiceError(400, "INVALID", "Bitte mindestens einen Marktplatz wählen.");
    for (const id of marketplaceIds) {
      const m = amazonMarketplace(id);
      if (!m) throw new ServiceError(400, "INVALID", `Unbekannter Amazon-Marktplatz: ${id}`);
      if (m.region !== region) throw new ServiceError(400, "INVALID", `${m.label} gehört nicht zur gewählten Region.`);
    }
    const sellerId = t(input.sellerId) ?? existing?.seller_id;
    const clientId = t(input.clientId) ?? existing?.client_id ?? undefined;
    const old = existing ? parseSecret<AmazonSecret>(await ctx.secrets.read(tx, actor.workspaceId, existing.secret_id), "Amazon") : null;
    const clientSecret = t(input.clientSecret) ?? old?.clientSecret;
    const refreshToken = t(input.refreshToken) ?? old?.refreshToken;
    if (!sellerId) throw new ServiceError(400, "INVALID", "Verkäufer-ID (Merchant Token) fehlt.");
    if (!clientId) throw new ServiceError(400, "INVALID", "LWA Client-ID fehlt.");
    if (!clientSecret) throw new ServiceError(400, "INVALID", "LWA Client-Secret fehlt.");
    if (!refreshToken) throw new ServiceError(400, "INVALID", "Refresh-Token fehlt.");
    if (!/^Atzr\|/.test(refreshToken)) throw new ServiceError(400, "INVALID", "Das sieht nicht wie ein Amazon-Refresh-Token aus (beginnt mit „Atzr|“).");
    const apiBaseUrl = t(input.apiBaseUrl) ?? existing?.api_base_url ?? null;
    const tokenUrl = t(input.tokenUrl) ?? existing?.token_url ?? null;
    try {
      // Offline check: formats and the endpoint allow-list, no call to Amazon.
      new AmazonListingsClient({ region, sellerId, clientId, clientSecret, refreshToken, apiBaseUrl: apiBaseUrl ?? undefined, tokenUrl: tokenUrl ?? undefined, allowTestEndpoints: ctx.config.ALLOW_TEST_ENDPOINTS });
    } catch (error) {
      throw new ServiceError(400, "INVALID", (error as Error).message);
    }
    const secretChanged = !old || existing!.operator_app || clientSecret !== old.clientSecret || refreshToken !== old.refreshToken;
    const other = await one<{ id: string }>(tx, "SELECT id FROM amazon_listing_connections WHERE workspace_id = $1 AND seller_id = $2", [actor.workspaceId, sellerId]);
    if (other && other.id !== existing?.id) throw new ServiceError(409, "ACCOUNT_EXISTS", "Dieses Amazon-Konto (Verkäufer-ID) ist schon verbunden. Bitte dort „Ändern“ nutzen.");
    const secretId = secretChanged ? await ctx.secrets.store(tx, actor.workspaceId, "amazon_sp_api", JSON.stringify({ clientSecret, refreshToken } satisfies AmazonSecret)) : existing!.secret_id;
    let accountId: string;
    if (existing) {
      await tx.query(
        `UPDATE amazon_listing_connections SET label = $3, region = $4, seller_id = $5, marketplace_ids = $6, client_id = $7, operator_app = false, secret_id = $8,
           api_base_url = $9, token_url = $10, status = 'configured', last_error = NULL, updated_at = now()
         WHERE workspace_id = $1 AND id = $2`,
        [actor.workspaceId, existing.id, label, region, sellerId, marketplaceIds, clientId, secretId, apiBaseUrl, tokenUrl],
      );
      accountId = existing.id;
    } else {
      const res = await tx.query<{ id: string }>(
        `INSERT INTO amazon_listing_connections (workspace_id, label, region, seller_id, marketplace_ids, client_id, secret_id, api_base_url, token_url, operator_app)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, false) RETURNING id`,
        [actor.workspaceId, label, region, sellerId, marketplaceIds, clientId, secretId, apiBaseUrl, tokenUrl],
      );
      accountId = res.rows[0]!.id;
    }
    if (existing && secretChanged) await tx.query("DELETE FROM secrets WHERE workspace_id = $1 AND id = $2", [actor.workspaceId, existing.secret_id]);
    await audit(tx, actor, existing ? "amazon_listings.changed" : "amazon_listings.connected", "workspace", actor.workspaceId, { accountId, region, marketplaceIds, secretReplaced: !!existing && secretChanged });
  });
}

/** Owner switches refunds from the case on or off. Off by default. */
/** Owner switches refunds from the case on or off for one account. Off by default. */
export async function setAmazonRefundsEnabled(ctx: AppContext, actor: Actor, accountId: string, enabled: boolean): Promise<void> {
  requireRole(actor, ["owner"]);
  if (actor.type !== "user") throw new ServiceError(403, "FORBIDDEN", "Nur ein Mensch schaltet Erstattungen frei.");
  const row = await ownedConnection(ctx.db, actor.workspaceId, accountId);
  await ctx.db.query("UPDATE amazon_listing_connections SET refunds_enabled = $3, status = CASE WHEN $3 THEN 'configured' ELSE status END, updated_at = now() WHERE workspace_id = $1 AND id = $2", [actor.workspaceId, row.id, enabled]);
  await audit(ctx.db, actor, enabled ? "amazon_refunds.enabled" : "amazon_refunds.disabled", "workspace", actor.workspaceId, { accountId: row.id });
}

/** Owner renames an account (the name people pick in a case). Empty = masked seller ID. */
export async function renameAmazonAccount(ctx: AppContext, actor: Actor, accountId: string, label: string): Promise<void> {
  requireRole(actor, ["owner"]);
  const row = await ownedConnection(ctx.db, actor.workspaceId, accountId);
  await ctx.db.query("UPDATE amazon_listing_connections SET label = $3, updated_at = now() WHERE workspace_id = $1 AND id = $2", [actor.workspaceId, row.id, cleanLabel(label) ?? null]);
  await audit(ctx.db, actor, "amazon_listings.renamed", "workspace", actor.workspaceId, { accountId: row.id });
}

export async function deleteAmazonListingConnection(ctx: AppContext, actor: Actor, accountId: string): Promise<void> {
  requireRole(actor, ["owner"]);
  await withTx(ctx.db, async (tx) => {
    const row = await ownedConnection(tx, actor.workspaceId, accountId);
    await tx.query("DELETE FROM amazon_listing_connections WHERE workspace_id = $1 AND id = $2", [actor.workspaceId, row.id]);
    await tx.query("DELETE FROM secrets WHERE workspace_id = $1 AND id = $2", [actor.workspaceId, row.secret_id]);
    await audit(tx, actor, "amazon_listings.removed", "workspace", actor.workspaceId, { accountId: row.id });
  });
}

export async function checkAmazonListingConnection(ctx: AppContext, actor: Actor, accountId: string): Promise<{ ok: boolean; detail: string }> {
  requireRole(actor, ["owner"]);
  const row = await ownedConnection(ctx.db, actor.workspaceId, accountId);
  let result = await (await clientFor(ctx, ctx.db, row)).checkAccess(row.marketplace_ids[0]!);
  if (result.ok && row.refunds_enabled) {
    const refunds = await new AmazonRefundsClient(await amazonClientConfig(ctx, ctx.db, row)).checkAccess(row.marketplace_ids[0]!, ctx.now());
    result = { ok: refunds.ok, detail: `${result.detail} ${refunds.detail}` };
  }
  await ctx.db.query("UPDATE amazon_listing_connections SET status = $3, last_error = $4, last_checked_at = now() WHERE workspace_id = $1 AND id = $2", [actor.workspaceId, row.id, result.ok ? "ok" : "error", result.ok ? null : result.detail]);
  return result;
}

// ---------------------------------------------------------------------------
// In the case

async function assertCase(q: Queryable, workspaceId: string, conversationId: string): Promise<void> {
  if (!/^[0-9a-f-]{36}$/i.test(conversationId)) throw new ServiceError(404, "NOT_FOUND", "Fall nicht gefunden.");
  const ok = await one(q, "SELECT 1 FROM conversations WHERE workspace_id = $1 AND id = $2", [workspaceId, conversationId]);
  if (!ok) throw new ServiceError(404, "NOT_FOUND", "Fall nicht gefunden.");
}

function checkedTarget(row: AmazonConnectionRow, input: { sku: string; marketplaceId: string }): { row: AmazonConnectionRow; sku: string; marketplaceId: string } {
  const sku = input.sku?.trim() ?? "";
  if (!sku || sku.length > 200) throw new ServiceError(400, "INVALID", "Bitte die Amazon-SKU (Händler-SKU) angeben.");
  if (!row.marketplace_ids.includes(input.marketplaceId)) throw new ServiceError(400, "INVALID", `Dieser Marktplatz ist für das Amazon-Konto „${accountName(row)}“ nicht freigegeben.`);
  return { row, sku, marketplaceId: input.marketplaceId };
}

export interface ListingView extends ListingInfo {
  /** Buyable now and has an offer that can be closed. */
  canClose: boolean;
}

function view(listing: ListingInfo): ListingView {
  return { ...listing, canClose: listing.offers.length > 0 && listing.status.includes("BUYABLE") };
}

/** Read the listing as Amazon has it now, so the person sees what would be closed. Changes nothing. */
export async function lookupAmazonListing(ctx: AppContext, actor: Actor, conversationId: string, input: { sku: string; marketplaceId: string; accountId?: string }): Promise<ListingView> {
  requireRole(actor, ["owner", "agent"]);
  await assertCase(ctx.db, actor.workspaceId, conversationId);
  const { row, sku, marketplaceId } = checkedTarget(await pickConnection(ctx.db, actor.workspaceId, input.accountId), input);
  try {
    const listing = await (await clientFor(ctx, ctx.db, row)).getListing(sku, marketplaceId);
    if (!listing) throw new ServiceError(404, "LISTING_NOT_FOUND", `Unter der SKU „${sku}“ gibt es im Konto „${accountName(row)}“ auf ${amazonMarketplace(marketplaceId)?.label ?? marketplaceId} kein Angebot.`);
    return view(listing);
  } catch (error) {
    if (error instanceof ServiceError) throw error;
    throw new ServiceError(502, "AMAZON_ERROR", (error as Error).message);
  }
}

export interface CloseOfferResult {
  state: "accepted" | "rejected" | "uncertain";
  sku: string;
  asin?: string;
  submissionId?: string;
  issues: Array<{ code: string; message: string; severity: string }>;
}

/**
 * Close the offer. Needs confirm=true from the confirmation dialog and the ASIN
 * the person saw, so a listing that changed in between is not closed blindly.
 */
export async function closeAmazonOffer(ctx: AppContext, actor: Actor, conversationId: string, input: { sku: string; marketplaceId: string; accountId?: string; confirm: boolean; expectedAsin?: string }): Promise<CloseOfferResult> {
  if (actor.type !== "user") throw new ServiceError(403, "FORBIDDEN", "Ein Amazon-Angebot deaktiviert nur ein Mensch, nie eine Automatik.");
  requireRole(actor, ["owner", "agent"]);
  if (input.confirm !== true) throw new ServiceError(400, "CONFIRM_REQUIRED", "Bitte das Deaktivieren im Dialog bestätigen.");
  await assertCase(ctx.db, actor.workspaceId, conversationId);
  const { row, sku, marketplaceId } = checkedTarget(await pickConnection(ctx.db, actor.workspaceId, input.accountId), input);
  const client = await clientFor(ctx, ctx.db, row);

  let listing: ListingInfo | null;
  try {
    listing = await client.getListing(sku, marketplaceId);
  } catch (error) {
    throw new ServiceError(502, "AMAZON_ERROR", (error as Error).message);
  }
  if (!listing) throw new ServiceError(404, "LISTING_NOT_FOUND", `Unter der SKU „${sku}“ gibt es kein Angebot mehr.`);
  if (input.expectedAsin && listing.asin && input.expectedAsin !== listing.asin) throw new ServiceError(409, "LISTING_CHANGED", "Das Angebot bei Amazon hat sich geändert. Bitte neu prüfen.");
  if (listing.offers.length === 0) throw new ServiceError(409, "NO_OFFER", "Dieses Angebot hat bei Amazon keinen Verkaufspreis mehr, es ist schon geschlossen.");
  if (!listing.productType) throw new ServiceError(409, "NO_PRODUCT_TYPE", "Amazon nennt keinen Produkttyp für dieses Angebot. Bitte in Seller Central deaktivieren.");

  // Reserve: one request at a time per offer. A pending row older than 5 minutes means the process died mid-request.
  const actionId = await withTx(ctx.db, async (tx) => {
    await tx.query(
      "UPDATE listing_actions SET state = 'uncertain', error = 'Keine Antwort erhalten (Abbruch).', finished_at = now() WHERE workspace_id = $1 AND platform = 'amazon' AND marketplace_id = $2 AND sku = $3 AND state = 'pending' AND created_at < $4",
      [actor.workspaceId, marketplaceId, sku, new Date(ctx.now().getTime() - PENDING_STALE_MS)],
    );
    const res = await tx.query<{ id: string }>(
      `INSERT INTO listing_actions (workspace_id, conversation_id, connection_id, action, marketplace_id, sku, asin, item_name, state, requested_by)
       VALUES ($1, $2, $3, 'close_offer', $4, $5, $6, $7, 'pending', $8) ON CONFLICT DO NOTHING RETURNING id`,
      [actor.workspaceId, conversationId, row.id, marketplaceId, sku, listing!.asin ?? null, listing!.itemName?.slice(0, 500) ?? null, actor.userId],
    );
    if (!res.rows[0]) throw new ServiceError(409, "IN_PROGRESS", "Für dieses Angebot läuft gerade schon eine Anfrage.");
    return res.rows[0].id;
  });

  let result: CloseOfferResult;
  let error: string | null = null;
  try {
    const patch = await client.closeOffer(listing, ctx.now());
    const accepted = patch.status === "ACCEPTED" || patch.status === "VALID";
    result = { state: accepted ? "accepted" : "rejected", sku, asin: listing.asin, submissionId: patch.submissionId, issues: patch.issues };
    if (!accepted) error = patch.issues.map((i) => i.message).filter(Boolean).join("; ") || `Amazon-Status ${patch.status}`;
  } catch (e) {
    const uncertain = e instanceof HttpError && e.uncertain;
    error = (e as Error).message;
    result = { state: uncertain ? "uncertain" : "rejected", sku, asin: listing.asin, issues: [] };
  }
  await withTx(ctx.db, async (tx) => {
    await tx.query("UPDATE listing_actions SET state = $3, submission_id = $4, issues = $5, error = $6, finished_at = now() WHERE workspace_id = $1 AND id = $2", [
      actor.workspaceId, actionId, result.state, result.submissionId ?? null, JSON.stringify(result.issues), error,
    ]);
    await audit(tx, actor, `amazon.offer_close_${result.state}`, "conversation", conversationId, { accountId: row.id, sku, marketplaceId, asin: listing!.asin, submissionId: result.submissionId, listingActionId: actionId });
  });
  if (result.state === "rejected" && result.issues.length === 0) throw new ServiceError(502, "AMAZON_ERROR", error ?? "Amazon hat die Änderung abgelehnt.");
  return result;
}

export async function listCaseListingActions(q: Queryable, workspaceId: string, conversationId: string) {
  return many(
    q,
    `SELECT a.id, a.platform, a.action, a.marketplace_id, a.sku, a.asin, a.item_name, a.state, a.submission_id, a.issues, a.error, a.created_at, a.finished_at, u.display_name AS requested_by,
            coalesce(c.label, 'Konto ' || left(c.seller_id, 6) || '…' || right(c.seller_id, 4)) AS account_name
       FROM listing_actions a JOIN users u ON u.id = a.requested_by
       LEFT JOIN amazon_listing_connections c ON c.workspace_id = a.workspace_id AND c.id = a.connection_id
      WHERE a.workspace_id = $1 AND a.conversation_id = $2 ORDER BY a.created_at`,
    [workspaceId, conversationId],
  );
}

export interface CaseAmazonAccount {
  id: string;
  name: string;
  marketplaceIds: string[];
  refundsEnabled: boolean;
}

/**
 * For the case view: are the buttons available, for which accounts and
 * marketplaces. No credentials. marketplaceIds/refundsEnabled summarise all accounts.
 */
export async function caseAmazonListingAccess(q: Queryable, workspaceId: string): Promise<{ marketplaceIds: string[]; refundsEnabled: boolean; accounts: CaseAmazonAccount[] } | null> {
  const rows = await loadConnections(q, workspaceId);
  if (rows.length === 0) return null;
  const accounts = rows.map((r) => ({ id: r.id, name: accountName(r), marketplaceIds: r.marketplace_ids, refundsEnabled: r.refunds_enabled }));
  return { marketplaceIds: [...new Set(accounts.flatMap((a) => a.marketplaceIds))], refundsEnabled: accounts.some((a) => a.refundsEnabled), accounts };
}

/**
 * Product questions: the Amazon catalog data of the ASINs the buyer names, as facts
 * for the reply draft. Uses a connected seller account for that marketplace; read only.
 * Never throws: without access or data the draft just says what is not known.
 */
export async function productFactsFor(ctx: AppContext, workspaceId: string, conversationId: string): Promise<{ facts: AllowedFact[]; note: string | null }> {
  const msg = await one<{ body_text: string; from_address: string; subject: string }>(
    ctx.db,
    `SELECT m.body_text, m.from_address, m.subject FROM conversations c JOIN messages m ON m.workspace_id = c.workspace_id AND m.id = c.latest_inbound_message_id
      WHERE c.workspace_id = $1 AND c.id = $2`,
    [workspaceId, conversationId],
  );
  if (!msg) return { facts: [], note: null };
  const asins = asinsFromText(`${msg.subject}\n${msg.body_text}`);
  if (asins.length === 0) return { facts: [], note: null };
  const marketplaceId = marketplaceOfRelay(msg.from_address) ?? "A1PA6795UKMFR9";
  const rows = (await loadConnections(ctx.db, workspaceId)).filter((r) => r.marketplace_ids.includes(marketplaceId));
  if (rows.length === 0) return { facts: [], note: `Artikeldaten zu ${asins.join(", ")} nicht abgerufen: kein Amazon-Konto für ${amazonMarketplace(marketplaceId)?.label ?? marketplaceId} verbunden.` };
  let lastError = "";
  for (const row of rows) {
    try {
      const client = await clientFor(ctx, ctx.db, row);
      const items: CatalogItem[] = [];
      for (const asin of asins) {
        const item = await client.getCatalogItem(asin, marketplaceId);
        if (item) items.push(item);
      }
      if (items.length === 0) return { facts: [], note: `Amazon kennt ${asins.join(", ")} im Katalog nicht.` };
      return { facts: buildProductFacts(items, "Amazon-Katalog", new Date().toISOString()), note: null };
    } catch (error) {
      lastError = (error as Error).message;
    }
  }
  return { facts: [], note: `Artikeldaten zu ${asins.join(", ")} nicht abrufbar: ${lastError.slice(0, 200)}` };
}
