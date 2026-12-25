import { CARRIER_NAME, carrierFacts, mayBeGls, needsFetch, parcelTargets, type CarrierTrackingResult, type ParcelTarget, type TrackingSource } from "../core/carrier-tracking.ts";
import type { AllowedFact, OrderRecord } from "../core/contracts.ts";
import { DhlTrackingClient } from "../connectors/dhl/tracking.ts";
import { GlsTrackingClient } from "../connectors/gls/tracking.ts";
import { HttpError } from "../connectors/http.ts";
import { UpsTrackingClient } from "../connectors/ups/tracking.ts";
import { operatorCarrierApp, operatorDhlKey } from "../storage/config.ts";
import { many, one, withTx, type Queryable } from "../storage/db.ts";
import { audit } from "./audit.ts";
import { requireRole, ServiceError, type Actor, type AppContext } from "./context.ts";

/**
 * Parcel status in the case. Read only: SupportX asks the carrier for the status
 * of parcel numbers it already has (weclapp deliveries, numbers the customer
 * wrote) and keeps the last answer per number. Each parcel service is asked
 * directly through its own free API: DHL, UPS, GLS (a numeric number DHL does not
 * know is tried at GLS too). DPD and Hermes give parcel status only to their
 * contract customers and are not asked. Nothing is sent but the number and, for
 * DHL details, the recipient's postal code from weclapp.
 *
 * Merchants enter nothing for this: when the installation's operator set
 * DHL_API_KEY / UPS_CLIENT_* / GLS_CLIENT_*, every workspace uses them. An own DHL key in the
 * settings stays possible for self-hosted installations without the operator key.
 */

interface ConnectionRow {
  workspace_id: string;
  /** Null with operator_key. */
  secret_id: string | null;
  key_hint: string | null;
  /** Uses the installation's key (DHL_API_KEY); nothing of it is stored here. */
  operator_key: boolean;
  api_url: string | null;
  status: string;
  last_checked_at: Date | null;
  last_error: string | null;
}

async function loadConnection(q: Queryable, workspaceId: string): Promise<ConnectionRow | null> {
  return one<ConnectionRow>(q, "SELECT * FROM dhl_tracking_connections WHERE workspace_id = $1", [workspaceId]);
}

/**
 * The DHL access the case uses: the workspace's own setting, otherwise the
 * installation's key without any row (nothing to switch on). Null when neither is there
 * or the setting points at an installation key that is gone.
 */
async function dhlAccess(ctx: AppContext, q: Queryable, workspaceId: string): Promise<(ConnectionRow & { implicit?: boolean }) | null> {
  const row = await loadConnection(q, workspaceId);
  if (row) return row.operator_key && !operatorDhlKey(ctx.config) ? null : row;
  if (!operatorDhlKey(ctx.config)) return null;
  return { workspace_id: workspaceId, secret_id: null, key_hint: null, operator_key: true, api_url: ctx.config.DHL_TRACKING_API_URL ?? null, status: "configured", last_checked_at: null, last_error: null, implicit: true };
}

export function carrierRefused(carrier: "ups" | "gls"): string {
  return `${CARRIER_NAME[carrier]} lehnt den Zugang dieser Installation ab. Bitte den Betreiber fragen.`;
}

type OtherClient = UpsTrackingClient | GlsTrackingClient;

/** The installation's UPS or GLS client, or null when the operator did not set it up. */
function otherClient(ctx: AppContext, carrier: "ups" | "gls"): OtherClient | null {
  const app = operatorCarrierApp(ctx.config, carrier);
  if (!app) return null;
  try {
    const common = { ...app, allowTestEndpoints: ctx.config.ALLOW_TEST_ENDPOINTS };
    return carrier === "ups" ? new UpsTrackingClient({ ...common, apiUrl: ctx.config.UPS_API_URL }) : new GlsTrackingClient({ ...common, apiUrl: ctx.config.GLS_API_URL });
  } catch {
    return null;
  }
}

/** UPS / GLS that this installation can ask. */
export function otherCarriers(ctx: AppContext): Array<"ups" | "gls"> {
  return (["ups", "gls"] as const).filter((c) => operatorCarrierApp(ctx.config, c) !== null);
}

export const DHL_OPERATOR_KEY_MISSING = "Der DHL-Zugang dieser Installation fehlt (DHL_API_KEY). Bitte den Betreiber fragen oder einen eigenen API-Key eintragen.";
const DHL_OPERATOR_KEY_REFUSED = "DHL lehnt den Zugang dieser Installation ab. Bitte den Betreiber fragen.";

/** API key of the workspace's tracking access: the installation's or its own. Null when not set up or the installation's key is gone. */
export async function dhlTrackingKey(ctx: AppContext, q: Queryable, workspaceId: string): Promise<string | null> {
  const row = await loadConnection(q, workspaceId);
  if (!row) return null;
  return row.operator_key ? operatorDhlKey(ctx.config) : ctx.secrets.read(q, workspaceId, row.secret_id!);
}

async function clientFor(ctx: AppContext, q: Queryable, row: ConnectionRow): Promise<DhlTrackingClient> {
  const apiKey = row.operator_key ? operatorDhlKey(ctx.config) : await ctx.secrets.read(q, row.workspace_id, row.secret_id!);
  if (!apiKey) throw new ServiceError(409, "NOT_CONNECTED", DHL_OPERATOR_KEY_MISSING);
  try {
    return new DhlTrackingClient({ apiKey, apiUrl: row.api_url ?? undefined, allowTestEndpoints: ctx.config.ALLOW_TEST_ENDPOINTS });
  } catch (error) {
    throw new ServiceError(409, "NOT_CONNECTED", (error as Error).message);
  }
}

function keyHint(key: string): string {
  return `••••${key.slice(-4)}`;
}

/**
 * Settings view: an own key only as "••••abcd", the installation's key not at all.
 * `operatorKey` / `carriers`: the installation provides DHL / UPS, GLS, so the
 * merchant has nothing to enter.
 */
export async function getDhlSettings(ctx: AppContext, actor: Actor) {
  const row = await loadConnection(ctx.db, actor.workspaceId);
  const operatorKey = operatorDhlKey(ctx.config) !== null;
  const carriers = otherCarriers(ctx);
  if (!row) return { configured: false as const, operatorKey, carriers };
  const missing = row.operator_key && !operatorKey;
  return {
    configured: true as const, operatorKey, carriers, useOperatorKey: row.operator_key, keyHint: row.key_hint,
    status: missing ? "error" : row.status, lastCheckedAt: row.last_checked_at, lastError: missing ? DHL_OPERATOR_KEY_MISSING : row.last_error,
  };
}

export async function saveDhlConnection(ctx: AppContext, actor: Actor, input: { apiKey?: string; useOperatorKey?: boolean; apiUrl?: string }): Promise<void> {
  requireRole(actor, ["owner"]);
  const operator = input.useOperatorKey === true;
  const apiKey = operator ? operatorDhlKey(ctx.config) : input.apiKey?.trim();
  if (operator && !apiKey) throw new ServiceError(400, "INVALID", "Für diese Installation ist kein DHL-Zugang hinterlegt. Bitte einen eigenen API-Key eintragen.");
  if (!apiKey) throw new ServiceError(400, "INVALID", "Bitte den DHL-API-Key eintragen.");
  const apiUrl = input.apiUrl?.trim() || null;
  try {
    // Offline check: key format and endpoint allow-list, no call to DHL.
    new DhlTrackingClient({ apiKey, apiUrl: apiUrl ?? undefined, allowTestEndpoints: ctx.config.ALLOW_TEST_ENDPOINTS });
  } catch (error) {
    throw new ServiceError(400, "INVALID", (error as Error).message);
  }
  await withTx(ctx.db, async (tx) => {
    const existing = await loadConnection(tx, actor.workspaceId);
    const secretId = operator ? null : await ctx.secrets.store(tx, actor.workspaceId, "dhl_tracking", apiKey);
    await tx.query(
      `INSERT INTO dhl_tracking_connections (workspace_id, secret_id, key_hint, api_url, operator_key) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (workspace_id) DO UPDATE SET secret_id = EXCLUDED.secret_id, key_hint = EXCLUDED.key_hint, api_url = EXCLUDED.api_url, operator_key = EXCLUDED.operator_key,
         status = 'configured', last_error = NULL, last_checked_at = NULL, updated_at = now()`,
      [actor.workspaceId, secretId, operator ? null : keyHint(apiKey), apiUrl, operator],
    );
    if (existing?.secret_id) await tx.query("DELETE FROM secrets WHERE workspace_id = $1 AND id = $2", [actor.workspaceId, existing.secret_id]);
    await audit(tx, actor, existing ? "dhl_tracking.changed" : "dhl_tracking.connected", "workspace", actor.workspaceId, { operatorKey: operator });
  });
}

export async function deleteDhlConnection(ctx: AppContext, actor: Actor): Promise<void> {
  requireRole(actor, ["owner"]);
  await withTx(ctx.db, async (tx) => {
    const row = await loadConnection(tx, actor.workspaceId);
    if (!row) throw new ServiceError(404, "NOT_FOUND", "Kein DHL-Zugang hinterlegt.");
    await tx.query("DELETE FROM dhl_tracking_connections WHERE workspace_id = $1", [actor.workspaceId]);
    if (row.secret_id) await tx.query("DELETE FROM secrets WHERE workspace_id = $1 AND id = $2", [actor.workspaceId, row.secret_id]);
    await audit(tx, actor, "dhl_tracking.removed", "workspace", actor.workspaceId);
  });
}

export async function checkDhlConnection(ctx: AppContext, actor: Actor): Promise<{ ok: boolean; detail: string }> {
  requireRole(actor, ["owner"]);
  const row = (await loadConnection(ctx.db, actor.workspaceId)) ?? (await dhlAccess(ctx, ctx.db, actor.workspaceId));
  if (!row) throw new ServiceError(404, "NOT_FOUND", "Kein DHL-Zugang hinterlegt.");
  let result = await (await clientFor(ctx, ctx.db, row)).checkAccess();
  if (!result.ok && row.operator_key && /lehnt den API-Key ab/.test(result.detail)) result = { ok: false, detail: DHL_OPERATOR_KEY_REFUSED };
  await ctx.db.query("UPDATE dhl_tracking_connections SET status = $2, last_error = $3, last_checked_at = now() WHERE workspace_id = $1", [actor.workspaceId, result.ok ? "ok" : "error", result.ok ? null : result.detail]);
  return result;
}

/** "Verbindung testen" for UPS or GLS (the installation's app): only the token request, no parcel. */
export async function checkOtherCarrier(ctx: AppContext, actor: Actor, carrier: "ups" | "gls"): Promise<{ ok: boolean; detail: string }> {
  requireRole(actor, ["owner"]);
  const client = otherClient(ctx, carrier);
  if (!client) throw new ServiceError(404, "NOT_FOUND", `Für diese Installation ist keine Sendungsverfolgung für ${CARRIER_NAME[carrier]} eingerichtet.`);
  const result = await client.checkAccess();
  return result.ok ? result : { ok: false, detail: /lehnt die Zugangsdaten ab/.test(result.detail) ? carrierRefused(carrier) : result.detail };
}

// ---------------------------------------------------------------------------
// In the case

async function caseTargets(q: Queryable, workspaceId: string, conversationId: string, carriers: ReadonlyArray<TrackingSource>): Promise<ParcelTarget[]> {
  if (!/^[0-9a-f-]{36}$/i.test(conversationId)) throw new ServiceError(404, "NOT_FOUND", "Fall nicht gefunden.");
  const conv = await one<{ order_references: unknown }>(q, "SELECT order_references FROM conversations WHERE workspace_id = $1 AND id = $2", [workspaceId, conversationId]);
  if (!conv) throw new ServiceError(404, "NOT_FOUND", "Fall nicht gefunden.");
  const link = await one<{ snapshot: OrderRecord | null }>(q, "SELECT snapshot FROM order_links WHERE workspace_id = $1 AND conversation_id = $2 AND is_current AND status = 'unique'", [workspaceId, conversationId]);
  const refs = Array.isArray(conv.order_references) ? (conv.order_references as Array<{ value?: unknown; kind?: unknown }>) : [];
  const customer = refs.filter((r) => r.kind === "tracking_number" && typeof r.value === "string").map((r) => r.value as string);
  const labels = await many<{ shipment_no: string }>(q, "SELECT shipment_no FROM return_labels WHERE workspace_id = $1 AND conversation_id = $2 AND carrier = 'dhl' AND NOT sandbox ORDER BY created_at", [workspaceId, conversationId]);
  return parcelTargets(link?.snapshot ?? null, customer, labels.map((l) => l.shipment_no), { carriers });
}

/** Stored answers, keyed "<carrier>:<number>". */
async function storedResults(q: Queryable, workspaceId: string, numbers: ReadonlyArray<string>): Promise<Map<string, CarrierTrackingResult>> {
  if (numbers.length === 0) return new Map();
  const rows = await many<{ carrier: TrackingSource; tracking_number: string; result: CarrierTrackingResult }>(
    q,
    "SELECT carrier, tracking_number, result FROM parcel_tracking WHERE workspace_id = $1 AND tracking_number = ANY($2::text[])",
    [workspaceId, numbers],
  );
  return new Map(rows.map((r) => [`${r.carrier}:${r.tracking_number}`, r.result]));
}

/** The answer shown for a parcel: its carrier's; for a number DHL does not know, GLS's when GLS has it. */
function shown(stored: Map<string, CarrierTrackingResult>, t: ParcelTarget): CarrierTrackingResult | undefined {
  const own = stored.get(`${t.carrier}:${t.trackingNumber}`);
  const gls = mayBeGls(t) ? stored.get(`gls:${t.trackingNumber}`) : undefined;
  if (gls && gls.state === "found" && (!own || own.state !== "found")) return gls;
  return own ?? gls;
}

export interface CaseParcelTracking {
  /** False: no carrier access in this installation (the case shows a hint). */
  connected: boolean;
  parcels: Array<{ target: ParcelTarget; result?: CarrierTrackingResult }>;
  /** Set when DHL's daily limit stopped the round; the rest is asked next time. */
  limited?: boolean;
}

/**
 * Status of the case's parcels. Asks the carrier only for numbers without a fresh
 * answer (delivered stays; others after 2 h; force = the "Neu abrufen" click, at
 * most every 5 min per number). Called when a person opens the case and on click;
 * the worker and the AI never trigger calls (a verified caller of the phone hotline may).
 */
export async function trackCaseParcels(ctx: AppContext, actor: Actor, conversationId: string, opts: { force?: boolean } = {}): Promise<CaseParcelTracking> {
  requireRole(actor, ["owner", "agent", "viewer"]);
  const targets = await caseTargets(ctx.db, actor.workspaceId, conversationId, otherCarriers(ctx));
  return trackParcels(ctx, actor.workspaceId, targets, { force: !!opts.force && actor.type === "user" });
}


/**
 * Status of given parcel numbers, with the same cache and limits as the case view.
 * Also used by the phone hotline for a verified caller (never with force).
 */
export async function trackParcels(ctx: AppContext, ws: string, targets: ReadonlyArray<ParcelTarget>, opts: { force?: boolean } = {}): Promise<CaseParcelTracking> {
  const dhlRow = await dhlAccess(ctx, ctx.db, ws);
  const others = { ups: otherClient(ctx, "ups"), gls: otherClient(ctx, "gls") };
  const stored = await storedResults(ctx.db, ws, targets.map((t) => t.trackingNumber));
  const view = (extra: { limited?: boolean } = {}): CaseParcelTracking => ({ connected: !!dhlRow || !!others.ups || !!others.gls, parcels: targets.map((target) => ({ target, result: shown(stored, target) })), ...(extra.limited ? { limited: true } : {}) });
  if ((!dhlRow && !others.ups && !others.gls) || targets.length === 0) return view();

  const now = ctx.now();
  const limited: Record<TrackingSource, boolean> = { dhl: false, ups: false, gls: false };
  let dhlClient: DhlTrackingClient | null = null;

  const save = async (carrier: TrackingSource, t: ParcelTarget, result: CarrierTrackingResult) => {
    await ctx.db.query(
      `INSERT INTO parcel_tracking (workspace_id, carrier, tracking_number, state, status_code, result, fetched_at) VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (workspace_id, carrier, tracking_number) DO UPDATE SET state = EXCLUDED.state, status_code = EXCLUDED.status_code, result = EXCLUDED.result, fetched_at = EXCLUDED.fetched_at`,
      [ws, carrier, t.trackingNumber, result.state, result.statusCode ?? null, JSON.stringify(result), result.fetchedAt],
    );
    stored.set(`${carrier}:${t.trackingNumber}`, result);
  };

  /** One call; errors keep the last real answer visible and never make it look fresh. */
  const fetchOne = async (carrier: TrackingSource, t: ParcelTarget): Promise<void> => {
    if (limited[carrier]) return;
    const key = `${carrier}:${t.trackingNumber}`;
    if (!needsFetch(stored.get(key), now, !!opts.force)) return;
    let result: CarrierTrackingResult;
    try {
      if (carrier === "dhl") {
        dhlClient ??= await clientFor(ctx, ctx.db, dhlRow!);
        result = await dhlClient.track(t.trackingNumber, { postalCode: t.postalCode, now });
      } else {
        result = await others[carrier]!.track(t.trackingNumber, { now });
      }
    } catch (error) {
      if (error instanceof HttpError && error.status === 429) {
        limited[carrier] = true;
        return;
      }
      const refused = error instanceof HttpError && (error.status === 401 || error.status === 403);
      const message = !refused ? (error as Error).message
        : carrier !== "dhl" ? carrierRefused(carrier)
        : dhlRow!.operator_key ? DHL_OPERATOR_KEY_REFUSED : "DHL lehnt den API-Key ab. Bitte in den Einstellungen unter „Sendungsverfolgung“ prüfen.";
      if (refused && carrier === "dhl" && !dhlRow!.implicit) {
        await ctx.db.query("UPDATE dhl_tracking_connections SET status = 'error', last_error = $2, last_checked_at = now() WHERE workspace_id = $1", [ws, message]);
      }
      const previous = stored.get(key);
      if (previous && previous.state !== "error") {
        stored.set(key, { ...previous, error: message });
        return;
      }
      result = { carrier, trackingNumber: t.trackingNumber, state: "error", events: [], error: message, fetchedAt: now.toISOString() };
    }
    await save(carrier, t, result);
  };

  for (const t of targets) {
    if (t.carrier === "dhl") {
      if (dhlRow) await fetchOne("dhl", t);
      // GLS parcel numbers look like DHL's: try GLS when DHL does not know the number (or there is no DHL access).
      if (others.gls && mayBeGls(t) && (!dhlRow || stored.get(`dhl:${t.trackingNumber}`)?.state === "not_found")) await fetchOne("gls", t);
    } else if (others[t.carrier]) {
      await fetchOne(t.carrier, t);
    }
  }
  return view({ limited: limited.dhl || limited.ups || limited.gls });
}

/** Facts from the stored carrier answers of a case, for drafts (no call to any carrier). */
export async function caseCarrierFacts(q: Queryable, workspaceId: string, conversationId: string): Promise<AllowedFact[]> {
  // Any stored answer counts here: the facts only cite what a carrier said.
  const targets = await caseTargets(q, workspaceId, conversationId, ["ups", "gls"]).catch(() => [] as ParcelTarget[]);
  if (targets.length === 0) return [];
  const stored = await storedResults(q, workspaceId, targets.map((t) => t.trackingNumber));
  return carrierFacts(targets.flatMap((target) => {
    const result = shown(stored, target);
    return result ? [{ target, result }] : [];
  }));
}
