import type { ErpShippingApi, ShippingOption, ShippingOrderFacts } from "../core/contracts.ts";
import { parseRecipients } from "../core/forward.ts";
import {
  carrierName,
  fillTemplate,
  formatKg,
  labelFileName,
  MAX_GEL_WEIGHT_G,
  MAX_SENDX_RECIPIENTS,
  parseKg,
  parseStatusId,
  SENDX_DEFAULT_BODY,
  SENDX_DEFAULT_SUBJECT,
  unknownPlaceholders,
  validExternalOrderId,
  type SendxCarrier,
} from "../core/sendx.ts";
import { GEL_EXTRA_OK, GEL_SERVICES, GelClient, gelCountry, GelRefusal, gelShipmentParams, validGelKey, type GelParty, type GelShipment } from "../connectors/gel/import.ts";
import { HttpError } from "../connectors/http.ts";
import { ResendClient, validResendKey } from "../connectors/resend/mail.ts";
import { many, one, withTx, type Queryable } from "../storage/db.ts";
import { audit } from "./audit.ts";
import { loadErpConnection, orderProviderFor } from "./connections.ts";
import { requireRole, ServiceError, type Actor, type AppContext } from "./context.ts";

/**
 * SendX (#609F): a shipping label for an ERP order (plentymarkets) and a mail with
 * the label to a logistics partner.
 *
 *   1. Find the order by its marketplace number (read only).
 *   2. "Label erstellen": set the shipping profile, create a package, register the
 *      shipment with the carrier in the ERP, read package number and label PDF, set
 *      the order status. Every step is saved; the ERP is read first so nothing is
 *      done twice; an unclear answer (timeout, 5xx) stops as "uncertain" and is only
 *      reconciled from the ERP, never repeated blindly.
 *   3. "An … senden": one mail through Resend to the recipients fixed in the
 *      settings, with the label attached. At most once per label.
 *
 * Only a signed-in person (owner or agent) acts; the worker, the AI and a future MCP
 * tool without a person behind it cannot. Labels and mails are off until the owner
 * switches them on in the settings.
 */

const UUID = /^[0-9a-f-]{36}$/i;
const ACTIVE = ["reserved", "profile_set", "package_created", "registered", "uncertain"];
/** A "sending" mail older than this lost its answer (crash): treated as unclear. */
const MAIL_STALE_MS = 5 * 60_000;
/** A label run without progress for this long lost its process: treated as unclear. */
const RUN_STALE_MS = 10 * 60_000;
/** After an unclear register_shipment, "not registered" only releases the order after this wait (plenty may still be working). */
const REGISTER_SETTLE_MS = 10 * 60_000;
/** Resend keeps idempotency keys for 24 hours; a reconcile by resending stays well inside. */
const MAIL_RECONCILE_MS = 23 * 3_600_000;

type Person = Extract<Actor, { type: "user" }>;

function humanOnly(actor: Actor, roles: ReadonlyArray<"owner" | "agent"> = ["owner", "agent"]): asserts actor is Person {
  if (actor.type !== "user") throw new ServiceError(403, "FORBIDDEN", "SendX-Labels und -Mails löst nur eine Person per Klick aus, nie eine Automatik.");
  requireRole(actor, roles);
}

// ---------------------------------------------------------------------------
// Settings

interface SettingsRow {
  workspace_id: string;
  resend_secret_id: string | null;
  resend_api_url: string | null;
  resend_status: string;
  resend_checked_at: Date | null;
  resend_error: string | null;
  from_address: string | null;
  from_name: string | null;
  partner_name: string | null;
  recipients: string[];
  subject_template: string;
  body_template: string;
  shipping_profile_id: string | null;
  shipping_profile_name: string | null;
  provider_code: string | null;
  package_type_id: string | null;
  package_type_name: string | null;
  status_after: string;
  labels_enabled: boolean;
  mail_enabled: boolean;
  rights_state: string;
  rights_detail: string | null;
  default_carrier: SendxCarrier;
  gel_secret_id: string | null;
  gel_api_url: string | null;
  gel_depot: string | null;
  gel_customer_no: string | null;
  gel_status: string;
  gel_error: string | null;
  gel_checked_at: Date | null;
  gel_service: string;
  gel_extra_services: string | null;
  gel_insurance_value: string | null;
  gel_sender: Partial<GelParty>;
  gel_profile_id: string | null;
  gel_profile_name: string | null;
}

async function loadSettings(q: Queryable, workspaceId: string): Promise<SettingsRow | null> {
  return one<SettingsRow>(q, "SELECT * FROM sendx_settings WHERE workspace_id = $1", [workspaceId]);
}

export interface SendxSettings {
  /** Resend key stored (never shown). */
  resendKey: boolean;
  resendStatus: string;
  resendCheckedAt: Date | null;
  resendError: string | null;
  fromAddress: string | null;
  fromName: string | null;
  partnerName: string | null;
  recipients: string[];
  subjectTemplate: string;
  bodyTemplate: string;
  shippingProfileId: string | null;
  shippingProfileName: string | null;
  providerCode: string | null;
  packageTypeId: string | null;
  packageTypeName: string | null;
  statusAfter: string;
  labelsEnabled: boolean;
  mailEnabled: boolean;
  rightsState: string;
  rightsDetail: string | null;
  /** Carrier preselected in the tab. */
  defaultCarrier: SendxCarrier;
  /** GEL key, depot and customer number stored (none of them is sent to the browser). */
  gelAccess: boolean;
  gelStatus: string;
  gelError: string | null;
  gelCheckedAt: Date | null;
  gelService: string;
  gelExtraServices: string | null;
  gelInsuranceValue: string | null;
  /** Pickup address printed as sender on the GEL label. */
  gelSender: Partial<GelParty>;
  gelProfileId: string | null;
  gelProfileName: string | null;
}

function settingsView(row: SettingsRow | null): SendxSettings {
  return {
    resendKey: !!row?.resend_secret_id,
    resendStatus: row?.resend_status ?? "none",
    resendCheckedAt: row?.resend_checked_at ?? null,
    resendError: row?.resend_error ?? null,
    fromAddress: row?.from_address ?? null,
    fromName: row?.from_name ?? null,
    partnerName: row?.partner_name ?? null,
    recipients: row?.recipients ?? [],
    subjectTemplate: row?.subject_template ?? SENDX_DEFAULT_SUBJECT,
    bodyTemplate: row?.body_template ?? SENDX_DEFAULT_BODY,
    shippingProfileId: row?.shipping_profile_id ?? null,
    shippingProfileName: row?.shipping_profile_name ?? null,
    providerCode: row?.provider_code ?? null,
    packageTypeId: row?.package_type_id ?? null,
    packageTypeName: row?.package_type_name ?? null,
    statusAfter: row?.status_after ?? "5.3",
    labelsEnabled: !!row?.labels_enabled,
    mailEnabled: !!row?.mail_enabled,
    rightsState: row?.rights_state ?? "unchecked",
    rightsDetail: row?.rights_detail ?? null,
    defaultCarrier: row?.default_carrier ?? "plenty",
    gelAccess: !!(row?.gel_secret_id && row.gel_depot && row.gel_customer_no),
    gelStatus: row?.gel_status ?? "none",
    gelError: row?.gel_error ?? null,
    gelCheckedAt: row?.gel_checked_at ?? null,
    gelService: row?.gel_service ?? "O",
    gelExtraServices: row?.gel_extra_services ?? null,
    gelInsuranceValue: row?.gel_insurance_value ?? null,
    gelSender: row?.gel_sender ?? {},
    gelProfileId: row?.gel_profile_id ?? null,
    gelProfileName: row?.gel_profile_name ?? null,
  };
}

export async function getSendxSettings(ctx: AppContext, actor: Actor): Promise<SendxSettings> {
  requireRole(actor, ["owner", "agent", "viewer"]);
  return settingsView(await loadSettings(ctx.db, actor.workspaceId));
}

export interface SendxSettingsInput {
  /** Empty = keep the stored key. */
  resendApiKey?: string;
  resendApiUrl?: string;
  fromAddress?: string;
  fromName?: string;
  partnerName?: string;
  recipients?: string;
  subjectTemplate?: string;
  bodyTemplate?: string;
  shippingProfileId?: string;
  shippingProfileName?: string;
  providerCode?: string;
  packageTypeId?: string;
  packageTypeName?: string;
  statusAfter?: string;
  labelsEnabled?: boolean;
  mailEnabled?: boolean;
}

const clean = (v: string | undefined, max: number): string | null => {
  const t = (v ?? "").trim();
  return t ? t.slice(0, max) : null;
};

/** Owner only. Fields left out keep their stored value. */
export async function saveSendxSettings(ctx: AppContext, actor: Actor, input: SendxSettingsInput): Promise<void> {
  humanOnly(actor, ["owner"]);
  const before = await loadSettings(ctx.db, actor.workspaceId);
  const cur = settingsView(before);
  const has = (k: keyof SendxSettingsInput) => input[k] !== undefined;

  const fromAddress = has("fromAddress") ? clean(input.fromAddress, 254)?.toLowerCase() ?? null : cur.fromAddress;
  if (fromAddress && parseRecipients(fromAddress).valid.length !== 1) throw new ServiceError(400, "INVALID", "Die Absenderadresse ist keine gültige E-Mail-Adresse.");
  const fromName = has("fromName") ? clean(input.fromName, 100) : cur.fromName;
  if (fromName && /[<>"\r\n]/.test(fromName)) throw new ServiceError(400, "INVALID", "Der Absendername darf keine Zeichen < > \" enthalten.");
  const partnerName = has("partnerName") ? clean(input.partnerName, 60) : cur.partnerName;

  let recipients = cur.recipients;
  if (has("recipients")) {
    const parsed = parseRecipients(input.recipients ?? "");
    if (parsed.invalid.length) throw new ServiceError(400, "INVALID_RECIPIENT", `Keine gültige E-Mail-Adresse: ${parsed.invalid.join(", ")}`);
    if (parsed.valid.length > MAX_SENDX_RECIPIENTS) throw new ServiceError(400, "TOO_MANY", `Höchstens ${MAX_SENDX_RECIPIENTS} Empfänger.`);
    recipients = parsed.valid;
  }

  const subject = has("subjectTemplate") ? clean(input.subjectTemplate, 300) ?? SENDX_DEFAULT_SUBJECT : cur.subjectTemplate;
  const body = has("bodyTemplate") ? clean(input.bodyTemplate, 4000) ?? SENDX_DEFAULT_BODY : cur.bodyTemplate;
  const unknown = [...unknownPlaceholders(subject), ...unknownPlaceholders(body)];
  if (unknown.length) throw new ServiceError(400, "INVALID", `Unbekannte Platzhalter: ${unknown.map((u) => `{${u}}`).join(", ")}.`);

  const id = (k: "shippingProfileId" | "packageTypeId", cv: string | null) => {
    if (!has(k)) return cv;
    const v = clean(input[k], 20);
    if (v && !/^\d{1,9}$/.test(v)) throw new ServiceError(400, "INVALID", k === "shippingProfileId" ? "Die Versandprofil-ID ist eine Zahl." : "Die Pakettyp-ID ist eine Zahl.");
    return v;
  };
  const shippingProfileId = id("shippingProfileId", cur.shippingProfileId);
  const packageTypeId = id("packageTypeId", cur.packageTypeId);
  const providerCode = has("providerCode") ? clean(input.providerCode, 100) : cur.providerCode;
  if (providerCode && !/^[A-Za-z0-9_.-]{1,100}$/.test(providerCode)) throw new ServiceError(400, "INVALID", "Der Code des Versanddienstleisters enthält ungültige Zeichen.");
  const statusAfter = has("statusAfter") ? clean(input.statusAfter, 10) ?? "5.3" : cur.statusAfter;
  if (parseStatusId(statusAfter) === null) throw new ServiceError(400, "INVALID", "Der Auftragsstatus nach dem Label ist eine plenty-Statusnummer, z. B. 5.3.");

  const newKey = clean(input.resendApiKey, 300);
  if (newKey && !validResendKey(newKey)) throw new ServiceError(400, "INVALID", "Der Resend-API-Key hat nicht das erwartete Format (beginnt mit „re_“).");
  const apiUrl = has("resendApiUrl") ? clean(input.resendApiUrl, 300) : before?.resend_api_url ?? null;
  if (apiUrl) {
    try {
      new ResendClient({ apiKey: newKey ?? "re_check_format_only", apiUrl, allowTestEndpoints: ctx.config.ALLOW_TEST_ENDPOINTS });
    } catch (error) {
      throw new ServiceError(400, "INVALID", (error as Error).message);
    }
  }

  await withTx(ctx.db, async (tx) => {
    const secretId = newKey ? await ctx.secrets.store(tx, actor.workspaceId, "resend", newKey) : before?.resend_secret_id ?? null;
    await tx.query(
      `INSERT INTO sendx_settings (workspace_id, resend_secret_id, resend_api_url, resend_status, from_address, from_name, partner_name, recipients, subject_template, body_template,
         shipping_profile_id, shipping_profile_name, provider_code, package_type_id, package_type_name, status_after, labels_enabled, mail_enabled)
       VALUES ($1, $2, $3, $4, $5, $6, $19, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
       ON CONFLICT (workspace_id) DO UPDATE SET resend_secret_id = EXCLUDED.resend_secret_id, resend_api_url = EXCLUDED.resend_api_url,
         resend_status = CASE WHEN $18 THEN 'configured' ELSE sendx_settings.resend_status END,
         resend_error = CASE WHEN $18 THEN NULL ELSE sendx_settings.resend_error END,
         resend_checked_at = CASE WHEN $18 THEN NULL ELSE sendx_settings.resend_checked_at END,
         from_address = EXCLUDED.from_address, from_name = EXCLUDED.from_name, partner_name = EXCLUDED.partner_name, recipients = EXCLUDED.recipients,
         subject_template = EXCLUDED.subject_template, body_template = EXCLUDED.body_template, shipping_profile_id = EXCLUDED.shipping_profile_id,
         shipping_profile_name = EXCLUDED.shipping_profile_name, provider_code = EXCLUDED.provider_code, package_type_id = EXCLUDED.package_type_id,
         package_type_name = EXCLUDED.package_type_name, status_after = EXCLUDED.status_after, labels_enabled = EXCLUDED.labels_enabled,
         mail_enabled = EXCLUDED.mail_enabled, updated_at = now()`,
      [
        actor.workspaceId, secretId, apiUrl, secretId ? "configured" : "none", fromAddress, fromName, recipients, subject, body,
        shippingProfileId, has("shippingProfileName") ? clean(input.shippingProfileName, 200) : cur.shippingProfileName,
        providerCode, packageTypeId, has("packageTypeName") ? clean(input.packageTypeName, 200) : cur.packageTypeName, statusAfter,
        has("labelsEnabled") ? !!input.labelsEnabled : cur.labelsEnabled, has("mailEnabled") ? !!input.mailEnabled : cur.mailEnabled, !!newKey, partnerName,
      ],
    );
    if (newKey && before?.resend_secret_id) await tx.query("DELETE FROM secrets WHERE workspace_id = $1 AND id = $2", [actor.workspaceId, before.resend_secret_id]);
    await audit(tx, actor, "sendx.settings_saved", "workspace", actor.workspaceId, {
      resendKeyReplaced: !!newKey, recipients, shippingProfileId, providerCode, packageTypeId, statusAfter,
      labelsEnabled: has("labelsEnabled") ? !!input.labelsEnabled : cur.labelsEnabled, mailEnabled: has("mailEnabled") ? !!input.mailEnabled : cur.mailEnabled,
    });
  });
}

/** Removes the Resend key (owner). */
export async function removeSendxResendKey(ctx: AppContext, actor: Actor): Promise<void> {
  humanOnly(actor, ["owner"]);
  await withTx(ctx.db, async (tx) => {
    const row = await loadSettings(tx, actor.workspaceId);
    if (!row?.resend_secret_id) throw new ServiceError(404, "NOT_FOUND", "Kein Resend-Key hinterlegt.");
    await tx.query("UPDATE sendx_settings SET resend_secret_id = NULL, resend_status = 'none', resend_error = NULL, resend_checked_at = NULL, mail_enabled = false, updated_at = now() WHERE workspace_id = $1", [actor.workspaceId]);
    await tx.query("DELETE FROM secrets WHERE workspace_id = $1 AND id = $2", [actor.workspaceId, row.resend_secret_id]);
    await audit(tx, actor, "sendx.resend_removed", "workspace", actor.workspaceId);
  });
}

async function resendFor(ctx: AppContext, q: Queryable, row: SettingsRow): Promise<ResendClient> {
  if (!row.resend_secret_id) throw new ServiceError(409, "NOT_CONNECTED", "Für SendX ist noch kein Resend-API-Key hinterlegt (Einstellungen → Anbindungen → SendX).");
  const key = await ctx.secrets.read(q, row.workspace_id, row.resend_secret_id);
  try {
    return new ResendClient({ apiKey: key, apiUrl: row.resend_api_url ?? undefined, allowTestEndpoints: ctx.config.ALLOW_TEST_ENDPOINTS });
  } catch (error) {
    throw new ServiceError(409, "NOT_CONNECTED", (error as Error).message);
  }
}

// ---------------------------------------------------------------------------
// GEL Express (direct, GEL Daten Import API)

export interface SendxGelInput {
  /** Empty = keep. Key, depot and customer number are never sent back. */
  apiKey?: string;
  depot?: string;
  customerNo?: string;
  apiUrl?: string;
  service?: string;
  extraServices?: string;
  insuranceValue?: string;
  sender?: Partial<GelParty>;
  profileId?: string;
  profileName?: string;
  defaultCarrier?: SendxCarrier;
}

function senderComplete(p: Partial<GelParty>): p is GelParty {
  return !!(p.name1 && p.street && p.postalCode && p.city && p.countryCode && gelCountry(p.countryCode));
}

/** Owner only. Fields left out keep their stored value. */
export async function saveSendxGel(ctx: AppContext, actor: Actor, input: SendxGelInput): Promise<void> {
  humanOnly(actor, ["owner"]);
  const before = await loadSettings(ctx.db, actor.workspaceId);
  const newKey = clean(input.apiKey, 200);
  if (newKey && !validGelKey(newKey)) throw new ServiceError(400, "INVALID", "Der GEL-API-Key hat nicht das erwartete Format (nur Buchstaben und Ziffern).");
  const depot = clean(input.depot, 9) ?? before?.gel_depot ?? null;
  const customerNo = clean(input.customerNo, 12) ?? before?.gel_customer_no ?? null;
  if (depot && !/^\d{1,9}$/.test(depot)) throw new ServiceError(400, "INVALID", "Die Depot-Nummer von GEL ist eine Zahl.");
  if (customerNo && !/^\d{1,12}$/.test(customerNo)) throw new ServiceError(400, "INVALID", "Die Kundennummer von GEL ist eine Zahl.");
  const secretChange = !!newKey || (input.depot !== undefined && depot !== before?.gel_depot) || (input.customerNo !== undefined && customerNo !== before?.gel_customer_no);
  if (newKey && (!depot || !customerNo)) throw new ServiceError(400, "INVALID", "Zum GEL-API-Key gehören Depot- und Kundennummer.");
  const apiUrl = input.apiUrl !== undefined ? clean(input.apiUrl, 300) : before?.gel_api_url ?? null;
  if (apiUrl) {
    try {
      new GelClient({ apiKey: newKey ?? "0000000000000000", depot: depot ?? "1", customerNo: customerNo ?? "1", apiUrl, allowTestEndpoints: ctx.config.ALLOW_TEST_ENDPOINTS });
    } catch (error) {
      throw new ServiceError(400, "INVALID", (error as Error).message);
    }
  }
  const service = input.service !== undefined ? clean(input.service, 3) ?? "O" : before?.gel_service ?? "O";
  if (!GEL_SERVICES.some((x) => x.id === service)) throw new ServiceError(400, "INVALID", `Unbekannte GEL-Leistung. Möglich: ${GEL_SERVICES.map((x) => `${x.id} (${x.name})`).join(", ")}.`);
  const extra = input.extraServices !== undefined ? clean(input.extraServices, 10)?.toUpperCase() ?? null : before?.gel_extra_services ?? null;
  if (extra && !GEL_EXTRA_OK.test(extra)) throw new ServiceError(400, "INVALID", "Sonderleistungen: nur E, T, V, U oder Z. Avis (A) und Altgeräte (X) brauchen weitere Angaben und gehen hier noch nicht.");
  const insurance = input.insuranceValue !== undefined ? clean(input.insuranceValue, 13)?.replace(",", ".") ?? null : before?.gel_insurance_value ?? null;
  if (insurance && !/^\d{1,10}(\.\d{1,2})?$/.test(insurance)) throw new ServiceError(400, "INVALID", "Versicherungswert in Euro, z. B. 500 oder 500,00.");
  let sender = before?.gel_sender ?? {};
  if (input.sender) {
    const t = (v: string | undefined, max: number) => clean(v, max) ?? undefined;
    sender = {
      name1: t(input.sender.name1, 100), name2: t(input.sender.name2, 100), street: t(input.sender.street, 100),
      postalCode: t(input.sender.postalCode, 10), city: t(input.sender.city, 100), countryCode: t(input.sender.countryCode, 2)?.toUpperCase(),
    };
    if (sender.countryCode && !gelCountry(sender.countryCode)) throw new ServiceError(400, "INVALID", "Das Absenderland kennt GEL Express nicht (zweistellig, z. B. DE).");
  }
  const profileId = input.profileId !== undefined ? clean(input.profileId, 9) : before?.gel_profile_id ?? null;
  if (profileId && !/^\d{1,9}$/.test(profileId)) throw new ServiceError(400, "INVALID", "Die Versandprofil-ID ist eine Zahl.");
  const profileName = input.profileName !== undefined ? clean(input.profileName, 200) : profileId === (before?.gel_profile_id ?? null) ? before?.gel_profile_name ?? null : null;
  const carrier = input.defaultCarrier ?? before?.default_carrier ?? "plenty";
  if (carrier !== "plenty" && carrier !== "gel") throw new ServiceError(400, "INVALID", "Unbekannter Versandweg.");

  await withTx(ctx.db, async (tx) => {
    const secretId = newKey ? await ctx.secrets.store(tx, actor.workspaceId, "gel", newKey) : before?.gel_secret_id ?? null;
    await tx.query("INSERT INTO sendx_settings (workspace_id, subject_template, body_template) VALUES ($1, $2, $3) ON CONFLICT (workspace_id) DO NOTHING", [actor.workspaceId, SENDX_DEFAULT_SUBJECT, SENDX_DEFAULT_BODY]);
    await tx.query(
      `UPDATE sendx_settings SET gel_secret_id = $2, gel_depot = $3, gel_customer_no = $4, gel_api_url = $5, gel_service = $6, gel_extra_services = $7,
         gel_insurance_value = $8, gel_sender = $9, gel_profile_id = $10, gel_profile_name = $11, default_carrier = $12,
         gel_status = CASE WHEN $13 THEN (CASE WHEN $2::uuid IS NULL THEN 'none' ELSE 'configured' END) ELSE gel_status END,
         gel_error = CASE WHEN $13 THEN NULL ELSE gel_error END, gel_checked_at = CASE WHEN $13 THEN NULL ELSE gel_checked_at END, updated_at = now()
       WHERE workspace_id = $1`,
      [actor.workspaceId, secretId, depot, customerNo, apiUrl, service, extra, insurance, JSON.stringify(sender), profileId, profileName, carrier, secretChange],
    );
    if (newKey && before?.gel_secret_id) await tx.query("DELETE FROM secrets WHERE workspace_id = $1 AND id = $2", [actor.workspaceId, before.gel_secret_id]);
    await audit(tx, actor, "sendx.gel_saved", "workspace", actor.workspaceId, { keyReplaced: !!newKey, accountChanged: secretChange, service, extra, insurance, profileId, defaultCarrier: carrier });
  });
}

/** Removes the GEL key with depot and customer number (owner). */
export async function removeSendxGel(ctx: AppContext, actor: Actor): Promise<void> {
  humanOnly(actor, ["owner"]);
  await withTx(ctx.db, async (tx) => {
    const row = await loadSettings(tx, actor.workspaceId);
    if (!row?.gel_secret_id) throw new ServiceError(404, "NOT_FOUND", "Kein GEL-Zugang hinterlegt.");
    await tx.query("UPDATE sendx_settings SET gel_secret_id = NULL, gel_depot = NULL, gel_customer_no = NULL, gel_status = 'none', gel_error = NULL, gel_checked_at = NULL, default_carrier = 'plenty', updated_at = now() WHERE workspace_id = $1", [actor.workspaceId]);
    await tx.query("DELETE FROM secrets WHERE workspace_id = $1 AND id = $2", [actor.workspaceId, row.gel_secret_id]);
    await audit(tx, actor, "sendx.gel_removed", "workspace", actor.workspaceId);
  });
}

async function gelFor(ctx: AppContext, q: Queryable, row: SettingsRow | null): Promise<GelClient> {
  if (!row?.gel_secret_id || !row.gel_depot || !row.gel_customer_no) throw new ServiceError(409, "NOT_CONNECTED", "Für GEL Express sind API-Key, Depot- und Kundennummer noch nicht hinterlegt (Einstellungen → SendX).");
  const key = await ctx.secrets.read(q, row.workspace_id, row.gel_secret_id);
  try {
    return new GelClient({ apiKey: key, depot: row.gel_depot, customerNo: row.gel_customer_no, apiUrl: row.gel_api_url ?? undefined, allowTestEndpoints: ctx.config.ALLOW_TEST_ENDPOINTS });
  } catch (error) {
    throw new ServiceError(409, "NOT_CONNECTED", (error as Error).message);
  }
}

/** "GEL prüfen": a calculation only (GEL stores nothing). Owner. */
export async function checkSendxGel(ctx: AppContext, actor: Actor): Promise<{ ok: boolean; detail: string }> {
  humanOnly(actor, ["owner"]);
  const row = await loadSettings(ctx.db, actor.workspaceId);
  const client = await gelFor(ctx, ctx.db, row);
  const sender = row!.gel_sender ?? {};
  const result = await client.checkAccess({ countryCode: sender.countryCode ?? "DE", postalCode: sender.postalCode ?? "76189", service: row!.gel_service });
  await ctx.db.query("UPDATE sendx_settings SET gel_status = $2, gel_error = $3, gel_checked_at = now() WHERE workspace_id = $1", [actor.workspaceId, result.ok ? "ok" : "error", result.ok ? null : result.detail]);
  await audit(ctx.db, actor, "sendx.gel_checked", "workspace", actor.workspaceId, { ok: result.ok });
  return result;
}

async function shippingApi(ctx: AppContext, workspaceId: string): Promise<ErpShippingApi> {
  const erp = await loadErpConnection(ctx.db, workspaceId);
  if (!erp || erp.provider !== "plentymarkets") throw new ServiceError(409, "NO_ERP", "SendX braucht eine plentymarkets-Verbindung (Einstellungen → Anbindungen → Warenwirtschaft).");
  const provider = await orderProviderFor(ctx, ctx.db, erp);
  if (!provider.shipping) throw new ServiceError(409, "NOT_SUPPORTED", "Diese Warenwirtschaft kann keine Versandlabels erstellen.");
  return provider.shipping();
}

/** A refused request in plain words; 403 names the missing right. */
function erpError(error: unknown, what: string): string {
  if (error instanceof HttpError && error.status === 403) return `plentymarkets erlaubt dem REST-Benutzer das nicht (403): ${what}. Bitte unter Einrichtung › Konto › Benutzer › REST-Benutzer › Rechte freigeben.`;
  if (error instanceof HttpError && error.status === 401) return "plentymarkets lehnt die Anmeldung ab (401). Bitte Benutzer und Passwort der plentymarkets-Verbindung prüfen.";
  return `${what}: ${(error as Error).message}`;
}

export interface SendxCheck {
  plenty: { ok: boolean; problems: string[]; profiles: ShippingOption[]; providers: ShippingOption[]; packageTypes: ShippingOption[] };
  resend: { ok: boolean; detail: string } | null;
}

/** "Prüfen": only reads (shipping profiles, providers, package types; Resend domains). Owner. */
export async function checkSendx(ctx: AppContext, actor: Actor): Promise<SendxCheck> {
  humanOnly(actor, ["owner"]);
  const api = await shippingApi(ctx, actor.workspaceId);
  const problems: string[] = [];
  const read = async (fn: () => Promise<ShippingOption[]>, what: string) => {
    try {
      return await fn();
    } catch (error) {
      problems.push(erpError(error, what));
      return [];
    }
  };
  const [profiles, providers, packageTypes] = await Promise.all([
    read(() => api.shippingProfiles(), "Versandprofile lesen"),
    read(() => api.shippingProviders(), "Versanddienstleister lesen"),
    read(() => api.packageTypes(), "Pakettypen lesen"),
  ]);
  const row = await loadSettings(ctx.db, actor.workspaceId);
  let resend: SendxCheck["resend"] = null;
  if (row?.resend_secret_id) {
    resend = await (await resendFor(ctx, ctx.db, row)).checkAccess();
    await ctx.db.query("UPDATE sendx_settings SET resend_status = $2, resend_error = $3, resend_checked_at = now() WHERE workspace_id = $1", [actor.workspaceId, resend.ok ? "ok" : "error", resend.ok ? null : resend.detail]);
  }
  if (row && row.rights_state !== "ok") {
    const missing = problems.some((p) => p.includes("(403)"));
    await ctx.db.query("UPDATE sendx_settings SET rights_state = $2, rights_detail = $3 WHERE workspace_id = $1", [actor.workspaceId, missing ? "missing" : problems.length ? row.rights_state : "read_ok", missing ? problems.join(" ") : null]);
  }
  return { plenty: { ok: problems.length === 0, problems, profiles, providers, packageTypes }, resend };
}

// ---------------------------------------------------------------------------
// Shipments

interface ShipmentRow {
  id: string;
  workspace_id: string;
  external_order_id: string;
  erp_order_id: string;
  state: string;
  step: string | null;
  again: boolean;
  shipping_profile_id: string | null;
  provider_code: string | null;
  package_type_id: string | null;
  weight_g: number | null;
  package_id: string | null;
  package_number: string | null;
  label_pdf: Buffer | null;
  status_set: boolean;
  status_error: string | null;
  facts: ShipmentFacts;
  error_detail: string | null;
  mail_state: string;
  mail_attempt: number;
  mail_from: string | null;
  mail_recipients: string[] | null;
  mail_subject: string | null;
  mail_text: string | null;
  mail_message_id: string | null;
  mail_error: string | null;
  mail_started_at: Date | null;
  mail_claimed_at: Date | null;
  mail_sent_at: Date | null;
  carrier: SendxCarrier;
  gel_request: GelShipment | null;
  gel_released: boolean;
  gel_release_error: string | null;
  erp_writeback_error: string | null;
  created_by: string;
  created_at: Date;
  updated_at: Date;
}

/** Kept with the shipment for the list and the mail text. */
interface ShipmentFacts {
  name?: string;
  postalCode?: string;
  city?: string;
  country?: string;
  articles?: string;
}

export interface ShipmentInfo {
  id: string;
  externalOrderId: string;
  erpOrderId: string;
  state: string;
  step: string | null;
  packageNumber: string | null;
  hasLabel: boolean;
  labelSize: number | null;
  weightG: number | null;
  statusSet: boolean;
  statusError: string | null;
  error: string | null;
  facts: ShipmentFacts;
  mailState: string;
  mailError: string | null;
  mailSentAt: Date | null;
  mailRecipients: string[] | null;
  carrier: SendxCarrier;
  /** GEL only: status "abholbereit" set at GEL. */
  gelReleased: boolean;
  gelReleaseError: string | null;
  /** GEL only: the number could not be written back to plenty. */
  writebackError: string | null;
  createdBy: string | null;
  createdAt: Date;
}

const SHIPMENT_COLUMNS = "s.id, s.external_order_id, s.erp_order_id, s.state, s.step, s.package_number, s.label_pdf IS NOT NULL AS has_label, octet_length(s.label_pdf) AS label_size, s.weight_g, s.status_set, s.status_error, s.error_detail, s.facts, s.mail_state, s.mail_error, s.mail_sent_at, s.mail_recipients, s.mail_started_at, s.mail_claimed_at, s.carrier, s.gel_released, s.gel_release_error, s.erp_writeback_error, s.created_at, u.display_name AS created_by";

type InfoRow = Omit<ShipmentRow, "label_pdf" | "created_by" | "gel_request"> & { has_label: boolean; label_size: number | null; created_by: string | null };

/** A send or check that took the mail and never wrote a result. */
function mailStale(r: { mail_state: string; mail_claimed_at: Date | null; mail_started_at: Date | null }, now: Date): boolean {
  const since = r.mail_claimed_at ?? r.mail_started_at;
  return r.mail_state === "sending" && !!since && now.getTime() - new Date(since).getTime() > MAIL_STALE_MS;
}

/** SQL twin of mailStale ($3 = now - MAIL_STALE_MS). */
const MAIL_OPEN_SQL = "(mail_state = 'uncertain' OR (mail_state = 'sending' AND coalesce(mail_claimed_at, mail_started_at) < $3))";

function info(r: InfoRow, now: Date): ShipmentInfo {
  const staleMail = mailStale(r, now);
  return {
    id: r.id, externalOrderId: r.external_order_id, erpOrderId: r.erp_order_id, state: r.state, step: r.step, packageNumber: r.package_number,
    hasLabel: r.has_label, labelSize: r.label_size, weightG: r.weight_g, statusSet: r.status_set, statusError: r.status_error, error: r.error_detail,
    facts: r.facts ?? {}, mailState: staleMail ? "uncertain" : r.mail_state, mailError: staleMail ? "Keine Antwort von Resend erhalten." : r.mail_error,
    mailSentAt: r.mail_sent_at, mailRecipients: r.mail_recipients, carrier: r.carrier, gelReleased: r.gel_released, gelReleaseError: r.gel_release_error,
    writebackError: r.erp_writeback_error, createdBy: r.created_by, createdAt: r.created_at,
  };
}

async function shipmentInfo(ctx: AppContext, q: Queryable, workspaceId: string, id: string): Promise<ShipmentInfo> {
  const r = await one<InfoRow>(q, `SELECT ${SHIPMENT_COLUMNS} FROM sendx_shipments s LEFT JOIN users u ON u.id = s.created_by WHERE s.workspace_id = $1 AND s.id = $2`, [workspaceId, id]);
  if (!r) throw new ServiceError(404, "NOT_FOUND", "Sendung nicht gefunden.");
  return info(r, ctx.now());
}

export async function listSendxShipments(ctx: AppContext, actor: Actor, opts: { erpOrderId?: string; limit?: number } = {}): Promise<ShipmentInfo[]> {
  requireRole(actor, ["owner", "agent", "viewer"]);
  const rows = await many<InfoRow>(
    ctx.db,
    `SELECT ${SHIPMENT_COLUMNS} FROM sendx_shipments s LEFT JOIN users u ON u.id = s.created_by
      WHERE s.workspace_id = $1 AND ($2::text IS NULL OR s.erp_order_id = $2) ORDER BY s.created_at DESC LIMIT $3`,
    [actor.workspaceId, opts.erpOrderId ?? null, Math.min(Math.max(opts.limit ?? 10, 1), 50)],
  );
  return rows.map((r) => info(r, ctx.now()));
}

export interface SendxOverview {
  settings: SendxSettings;
  erp: { provider: string | null; status: string | null; lastError: string | null };
  /** What still blocks a label or a mail, in plain words. */
  missing: { label: string[]; gel: string[]; mail: string[] };
  recent: ShipmentInfo[];
}

function labelBlockers(s: SendxSettings, erpProvider: string | null): string[] {
  const out: string[] = [];
  if (erpProvider !== "plentymarkets") out.push("plentymarkets ist nicht als Warenwirtschaft verbunden.");
  if (!s.shippingProfileId) out.push("Versandprofil fehlt (Einstellungen → SendX).");
  if (!s.providerCode) out.push("Versanddienstleister fehlt (Einstellungen → SendX).");
  if (!s.packageTypeId) out.push("Pakettyp fehlt (Einstellungen → SendX).");
  if (!s.labelsEnabled) out.push("Echte Labels sind noch ausgeschaltet (Einstellungen → SendX, nur der Inhaber).");
  return out;
}

function gelBlockers(s: SendxSettings, erpProvider: string | null): string[] {
  const out: string[] = [];
  if (erpProvider !== "plentymarkets") out.push("plentymarkets ist nicht als Warenwirtschaft verbunden.");
  if (!s.gelAccess) out.push("GEL-Zugang fehlt (API-Key, Depot- und Kundennummer; Einstellungen → SendX).");
  if (!senderComplete(s.gelSender)) out.push("Absender für das GEL-Label fehlt (Name, Straße, PLZ, Ort, Land).");
  if (!s.labelsEnabled) out.push("Echte Labels sind noch ausgeschaltet (Einstellungen → SendX, nur der Inhaber).");
  return out;
}

function mailBlockers(s: SendxSettings): string[] {
  const out: string[] = [];
  if (!s.resendKey) out.push("Resend-API-Key fehlt.");
  if (!s.fromAddress) out.push("Absenderadresse fehlt.");
  if (s.recipients.length === 0) out.push("Empfänger fehlen.");
  if (!s.mailEnabled) out.push("Mailversand ist noch ausgeschaltet (Einstellungen → SendX, nur der Inhaber).");
  return out;
}

/** The SendX tab: settings summary, what is missing and the last shipments. No call to the ERP. */
export async function sendxOverview(ctx: AppContext, actor: Actor): Promise<SendxOverview> {
  requireRole(actor, ["owner", "agent", "viewer"]);
  const settings = settingsView(await loadSettings(ctx.db, actor.workspaceId));
  const erp = await loadErpConnection(ctx.db, actor.workspaceId);
  return {
    settings,
    erp: { provider: erp?.provider ?? null, status: erp?.status ?? null, lastError: erp?.last_error ?? null },
    missing: { label: labelBlockers(settings, erp?.provider ?? null), gel: gelBlockers(settings, erp?.provider ?? null), mail: mailBlockers(settings) },
    recent: await listSendxShipments(ctx, actor, { limit: 10 }),
  };
}

export interface FoundOrder {
  order: ShippingOrderFacts;
  registration: { registered: boolean; status?: string; provider?: string } | null;
  registrationError?: string;
  shipments: ShipmentInfo[];
}

export type FindOrderResult =
  | { status: "unique"; found: FoundOrder }
  | { status: "ambiguous"; candidates: Array<{ orderId: string; status?: string; name?: string }> }
  | { status: "missing" };

/** Step 1: the order by its marketplace number, read fresh from plentymarkets. Changes nothing. */
export async function findSendxOrder(ctx: AppContext, actor: Actor, input: { externalOrderId: string; erpOrderId?: string }): Promise<FindOrderResult> {
  humanOnly(actor);
  const ext = input.externalOrderId.trim();
  if (!validExternalOrderId(ext)) throw new ServiceError(400, "INVALID", "Bitte eine gültige Bestellnummer eingeben (z. B. 302-4417785-6630712).");
  const api = await shippingApi(ctx, actor.workspaceId);
  let orders: ShippingOrderFacts[];
  try {
    orders = await api.findByExternalOrderId(ext);
  } catch (error) {
    throw new ServiceError(502, "ERP_ERROR", erpError(error, "Aufträge lesen"));
  }
  if (input.erpOrderId) orders = orders.filter((o) => o.orderId === input.erpOrderId);
  if (orders.length === 0) return { status: "missing" };
  if (orders.length > 1) return { status: "ambiguous", candidates: orders.map((o) => ({ orderId: o.orderId, status: o.status, name: o.address?.name1 })) };
  const order = orders[0]!;
  let registration: FoundOrder["registration"] = null;
  let registrationError: string | undefined;
  try {
    const r = await api.shippingInformation(order.orderId);
    registration = { registered: r.registered, ...(r.status ? { status: r.status } : {}), ...(r.provider ? { provider: r.provider } : {}) };
  } catch (error) {
    registrationError = erpError(error, "Versandinformationen lesen");
  }
  return { status: "unique", found: { order, registration, ...(registrationError ? { registrationError } : {}), shipments: await listSendxShipments(ctx, actor, { erpOrderId: order.orderId, limit: 20 }) } };
}

/** Runs stuck in a middle state (process gone) become unclear, so "In plenty prüfen" can release them. */
async function markStaleRuns(q: Queryable, ctx: AppContext, workspaceId: string, erpOrderId?: string): Promise<void> {
  await q.query(
    `UPDATE sendx_shipments SET state = 'uncertain', error_detail = 'Der Lauf wurde nicht zu Ende gebracht. Bitte „In plenty prüfen“.', updated_at = now()
      WHERE workspace_id = $1 AND state IN ('reserved', 'profile_set', 'package_created') AND updated_at < $2 AND ($3::text IS NULL OR erp_order_id = $3)`,
    [workspaceId, new Date(ctx.now().getTime() - RUN_STALE_MS), erpOrderId ?? null],
  );
}

export interface CreateLabelInput {
  externalOrderId: string;
  erpOrderId: string;
  /** Package weight in kg as the person confirmed it. */
  weightKg: string | number;
  /** Required when this order already has a label from SendX. */
  again?: boolean;
  /** DHL through plentymarkets (default) or GEL Express direct. */
  carrier?: SendxCarrier;
}

/**
 * Step 2, "Label erstellen". Reserves the order once, then runs the steps; each step
 * reads the ERP first (profile already set, package already there, already
 * registered) so a repeated run never registers twice.
 */
export async function createSendxLabel(ctx: AppContext, actor: Actor, input: CreateLabelInput): Promise<ShipmentInfo> {
  humanOnly(actor);
  const settingsRow = await loadSettings(ctx.db, actor.workspaceId);
  const settings = settingsView(settingsRow);
  const carrier: SendxCarrier = input.carrier ?? settings.defaultCarrier;
  if (carrier !== "plenty" && carrier !== "gel") throw new ServiceError(400, "INVALID", "Unbekannter Versandweg.");
  const erp = await loadErpConnection(ctx.db, actor.workspaceId);
  const blockers = carrier === "gel" ? gelBlockers(settings, erp?.provider ?? null) : labelBlockers(settings, erp?.provider ?? null);
  if (blockers.length) throw new ServiceError(409, "NOT_READY", blockers.join(" "));
  const weightG = parseKg(input.weightKg, carrier === "gel" ? MAX_GEL_WEIGHT_G : undefined);
  if (weightG === null) throw new ServiceError(400, "INVALID_WEIGHT", carrier === "gel" ? "Bitte das Gewicht in kg angeben (mehr als 0)." : "Bitte das Paketgewicht in kg angeben (mehr als 0, höchstens 31,5 kg).");
  const ext = input.externalOrderId.trim();
  if (!validExternalOrderId(ext) || !/^\d{1,12}$/.test(input.erpOrderId)) throw new ServiceError(400, "INVALID", "Ungültige Auftragsangabe.");

  const api = await shippingApi(ctx, actor.workspaceId);
  // Fresh read: the order must still carry this marketplace number.
  let order: ShippingOrderFacts | null;
  try {
    order = await api.getForShipping(input.erpOrderId);
  } catch (error) {
    throw new ServiceError(502, "ERP_ERROR", erpError(error, "Auftrag lesen"));
  }
  if (!order || order.externalOrderId !== ext) throw new ServiceError(409, "ORDER_CHANGED", "Der Auftrag passt nicht mehr zur Bestellnummer. Bitte neu suchen.");
  if (order.typeId !== 1) throw new ServiceError(409, "NOT_SALES_ORDER", "Das ist kein Verkaufsauftrag (z. B. eine Retoure oder Gutschrift). Labels nur für Aufträge.");

  // GEL: the request is built and checked before anything is reserved (address, country).
  let gelRequest: GelShipment | null = null;
  let gel: GelClient | null = null;
  if (carrier === "gel") {
    gel = await gelFor(ctx, ctx.db, settingsRow);
    const a = order.address;
    if (!a) throw new ServiceError(409, "NO_ADDRESS", "Im Auftrag steht keine Lieferadresse.");
    gelRequest = {
      sender: settings.gelSender as GelParty,
      receiver: { name1: a.name1, name2: a.name2 ?? a.addressExtra, street: [a.street, a.houseNumber].filter(Boolean).join(" "), postalCode: a.postalCode, city: a.city, countryCode: a.countryCode, ...(a.name2 && a.addressExtra ? { info: a.addressExtra } : {}) },
      reference: "", service: settings.gelService, ...(settings.gelExtraServices ? { extraServices: settings.gelExtraServices } : {}),
      ...(settings.gelInsuranceValue ? { insuranceValue: settings.gelInsuranceValue } : {}),
      weightG, ...(order.lines[0]?.title ? { description: order.lines[0].title } : {}),
    };
    try {
      gelShipmentParams({ ...gelRequest, reference: "check" });
    } catch (error) {
      throw new ServiceError(409, "NOT_SUPPORTED", (error as Error).message);
    }
  }

  const facts: ShipmentFacts = {
    ...(order.address?.name1 ? { name: order.address.name1 } : {}),
    ...(order.address?.postalCode ? { postalCode: order.address.postalCode } : {}),
    ...(order.address?.city ? { city: order.address.city } : {}),
    ...(order.address?.countryCode ? { country: order.address.countryCode } : {}),
    ...(order.lines.length ? { articles: order.lines.map((l) => `${l.quantity} × ${l.title}`).join(", ").slice(0, 500) } : {}),
  };

  // Outside the reservation: it must stick even when the reservation is refused.
  await markStaleRuns(ctx.db, ctx, actor.workspaceId, input.erpOrderId);
  const id = await withTx(ctx.db, async (tx) => {
    await tx.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`sendx:${actor.workspaceId}:${input.erpOrderId}`]);
    const open = await one<{ state: string }>(tx, "SELECT state FROM sendx_shipments WHERE workspace_id = $1 AND erp_order_id = $2 AND state = ANY($3::text[])", [actor.workspaceId, input.erpOrderId, ACTIVE]);
    if (open?.state === "uncertain") throw new ServiceError(409, "UNCERTAIN", "Ein früherer Versuch für diesen Auftrag ist unklar. Bitte zuerst „In plenty prüfen“ klicken.");
    if (open) throw new ServiceError(409, "IN_PROGRESS", "Für diesen Auftrag läuft schon ein Label. Bitte die Liste prüfen.");
    const done = await one<{ package_number: string | null }>(tx, "SELECT package_number FROM sendx_shipments WHERE workspace_id = $1 AND erp_order_id = $2 AND state = 'done' ORDER BY created_at DESC LIMIT 1", [actor.workspaceId, input.erpOrderId]);
    if (done && !input.again) throw new ServiceError(409, "LABEL_EXISTS", `Zu diesem Auftrag gibt es schon das Label ${done.package_number ?? ""}. Ein weiteres nur, wenn es wirklich gebraucht wird.`.replace("  ", " "));
    const r = await tx.query<{ id: string }>(
      `INSERT INTO sendx_shipments (workspace_id, external_order_id, erp_order_id, state, step, again, shipping_profile_id, provider_code, package_type_id, weight_g, facts, created_by, carrier)
       VALUES ($1, $2, $3, 'reserved', 'reserved', $4, $5, $6, $7, $8, $9, $10, $11) RETURNING id`,
      [actor.workspaceId, ext, input.erpOrderId, !!input.again, carrier === "gel" ? settings.gelProfileId : settings.shippingProfileId, carrier === "gel" ? null : settings.providerCode, settings.packageTypeId, weightG, JSON.stringify(facts), actor.userId, carrier],
    );
    const newId = r.rows[0]!.id;
    if (gelRequest) {
      // Unique per run: it identifies the shipment at GEL for the reconcile.
      gelRequest.reference = `SendX ${ext} ${newId.slice(0, 8)}`;
      await tx.query("UPDATE sendx_shipments SET gel_request = $3 WHERE workspace_id = $1 AND id = $2", [actor.workspaceId, newId, JSON.stringify(gelRequest)]);
    }
    await audit(tx, actor, "sendx.label_started", "sendx_shipment", newId, { erpOrderId: input.erpOrderId, externalOrderId: ext, again: !!input.again, carrier });
    return newId;
  });

  if (carrier === "gel") {
    await runGelSteps(ctx, actor, api, gel!, id, { order, request: gelRequest!, profileId: settings.gelProfileId, packageTypeId: settings.packageTypeId, statusAfter: parseStatusId(settings.statusAfter)! });
    return shipmentInfo(ctx, ctx.db, actor.workspaceId, id);
  }
  await runSteps(ctx, actor, api, id, { order, profileId: settings.shippingProfileId!, providerCode: settings.providerCode!, packageTypeId: settings.packageTypeId!, weightG, statusAfter: parseStatusId(settings.statusAfter)! });
  return shipmentInfo(ctx, ctx.db, actor.workspaceId, id);
}

interface StepInput {
  order: ShippingOrderFacts | null;
  profileId: string;
  providerCode: string;
  packageTypeId: string;
  weightG: number;
  statusAfter: number;
}

/** Writes the patch; with `onlyIn`, only while the row is still in one of those states (returns false otherwise). */
async function setState(ctx: AppContext, workspaceId: string, id: string, patch: Record<string, unknown>, onlyIn?: string[]): Promise<boolean> {
  const keys = Object.keys(patch);
  const guard = onlyIn ? ` AND state = ANY($${keys.length + 3}::text[])` : "";
  const res = await ctx.db.query(
    `UPDATE sendx_shipments SET ${keys.map((k, i) => `${k} = $${i + 3}`).join(", ")}, updated_at = now() WHERE workspace_id = $1 AND id = $2${guard}`,
    [workspaceId, id, ...keys.map((k) => patch[k]), ...(onlyIn ? [onlyIn] : [])],
  );
  return (res.rowCount ?? 0) > 0;
}

class StepError extends Error {
  readonly step: string;
  readonly failure: unknown;
  readonly what: string;
  constructor(step: string, failure: unknown, what: string) {
    super(what);
    this.step = step;
    this.failure = failure;
    this.what = what;
  }
}

/**
 * The steps after the reservation. Each one is skipped when the ERP already shows
 * its result. Stops at the first error: "uncertain" when the answer to a write is
 * unclear, else "failed" (or "registered" when only the label is missing).
 */
async function runSteps(ctx: AppContext, actor: Person, api: ErpShippingApi, id: string, input: StepInput): Promise<void> {
  const ws = actor.workspaceId;
  const orderId = (await one<{ erp_order_id: string }>(ctx.db, "SELECT erp_order_id FROM sendx_shipments WHERE workspace_id = $1 AND id = $2", [ws, id]))!.erp_order_id;
  const step = async <T>(name: string, what: string, fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (error) {
      throw new StepError(name, error, what);
    }
  };
  try {
    // Already registered (e.g. by hand in plenty, or an earlier run): never again, only fetch the label.
    const reg = await step("read", "Versandinformationen lesen", () => api.shippingInformation(orderId));
    const meta = (await one<{ again: boolean }>(ctx.db, "SELECT again FROM sendx_shipments WHERE workspace_id = $1 AND id = $2", [ws, id]))!;
    const earlier = await one<{ package_number: string | null }>(ctx.db, "SELECT package_number FROM sendx_shipments WHERE workspace_id = $1 AND erp_order_id = $2 AND state = 'done' AND id <> $3 ORDER BY created_at DESC LIMIT 1", [ws, orderId, id]);
    if (reg.registered && meta.again && earlier) {
      throw new StepError("read", new HttpError(`Der Auftrag ist in plentymarkets schon angemeldet, das Label ${earlier.package_number ?? ""} steht in der Liste. Ein neues Label geht erst, wenn die Anmeldung in plenty zurückgesetzt wurde.`, 0, false), "Weiteres Label");
    }
    if (!reg.registered) {
      if (input.order?.shippingProfileId !== input.profileId) {
        await step("profile", "Versandprofil setzen", () => api.setShippingProfile(orderId, input.profileId));
      }
      await setState(ctx, ws, id, { state: "profile_set", step: "profile" });

      const existing = (await step("read", "Pakete lesen", () => api.packages(orderId, false))).find((p) => !p.packageNumber);
      const pkg = existing ?? (await step("package", "Paket anlegen", () => api.createPackage(orderId, { packageTypeId: input.packageTypeId, weightG: input.weightG })));
      await setState(ctx, ws, id, { state: "package_created", step: "package", package_id: pkg.id });

      const res = await step("register", "Versand anmelden", () => api.registerShipment(orderId, input.providerCode));
      const after = await step("register", "Versandinformationen nach der Anmeldung lesen", () => api.shippingInformation(orderId));
      if (!after.registered) {
        // plenty may still be working on it: unclear, never a definite "no".
        throw new StepError("register", new HttpError(`${res.messages.join(" · ") || "plentymarkets meldet die Sendung (noch) nicht als angemeldet"}`, 0, false, true), "Versand anmelden");
      }
      await ctx.db.query("UPDATE sendx_settings SET rights_state = 'ok', rights_detail = NULL WHERE workspace_id = $1", [ws]);
    }
    await setState(ctx, ws, id, { state: "registered", step: "register" });
    await audit(ctx.db, actor, "sendx.registered", "sendx_shipment", id, { erpOrderId: orderId, alreadyRegistered: reg.registered });
    await fetchLabelAndFinish(ctx, actor, api, id, orderId, input.statusAfter);
  } catch (error) {
    const e = error instanceof StepError ? error : new StepError("unknown", error, "SendX");
    const cause = e.failure;
    const uncertain = cause instanceof HttpError && cause.uncertain;
    const detail = uncertain
      ? `Keine klare Antwort von plentymarkets bei „${e.what}“ (${(cause as Error).message}). Vielleicht wurde es trotzdem ausgeführt: bitte „In plenty prüfen“ klicken, nicht neu starten.`
      : erpError(cause, e.what);
    if (cause instanceof HttpError && cause.status === 403) {
      await ctx.db.query("UPDATE sendx_settings SET rights_state = 'missing', rights_detail = $2 WHERE workspace_id = $1", [ws, detail]);
    }
    const current = await one<{ state: string }>(ctx.db, "SELECT state FROM sendx_shipments WHERE workspace_id = $1 AND id = $2", [ws, id]);
    // Registered but the label read failed: stays "registered" so "In plenty prüfen" fetches it.
    const next = uncertain ? "uncertain" : current?.state === "registered" ? "registered" : "failed";
    await setState(ctx, ws, id, { state: next, step: e.step, error_detail: detail });
    await audit(ctx.db, actor, `sendx.label_${next === "registered" ? "label_missing" : next}`, "sendx_shipment", id, { erpOrderId: orderId, step: e.step, status: cause instanceof HttpError ? cause.status : null });
  }
}

async function fetchLabelAndFinish(ctx: AppContext, actor: Person, api: ErpShippingApi, id: string, orderId: string, statusAfter: number): Promise<void> {
  const ws = actor.workspaceId;
  let packages;
  try {
    packages = await api.packages(orderId, true);
  } catch (error) {
    throw new StepError("label", error, "Label lesen");
  }
  const own = await one<{ package_id: string | null }>(ctx.db, "SELECT package_id FROM sendx_shipments WHERE workspace_id = $1 AND id = $2", [ws, id]);
  const withLabel = packages.filter((p) => p.packageNumber && p.labelPdf);
  const pkg = withLabel.find((p) => p.id === own?.package_id) ?? withLabel[withLabel.length - 1];
  if (!pkg) throw new StepError("label", new HttpError("Die Sendung ist angemeldet, aber plentymarkets liefert noch keine Sendungsnummer mit Label-PDF.", 0, false), "Label lesen");
  await setState(ctx, ws, id, { state: "done", step: "label", package_id: pkg.id, package_number: pkg.packageNumber, label_pdf: pkg.labelPdf, error_detail: null });
  await audit(ctx.db, actor, "sendx.label_created", "sendx_shipment", id, { erpOrderId: orderId, packageNumber: pkg.packageNumber });
  // Order status last; a failure here does not touch the label.
  try {
    await api.setStatus(orderId, statusAfter);
    await setState(ctx, ws, id, { status_set: true, status_error: null });
  } catch (error) {
    const unclear = error instanceof HttpError && error.uncertain;
    await setState(ctx, ws, id, { status_set: false, status_error: unclear ? `Status ${statusAfter} vielleicht nicht gesetzt (keine klare Antwort). Bitte in plenty prüfen.` : erpError(error, `Status ${statusAfter} setzen`) });
  }
}

// ---------------------------------------------------------------------------
// GEL Express steps

interface GelStepInput {
  order: ShippingOrderFacts;
  request: GelShipment;
  profileId: string | null;
  packageTypeId: string | null;
  statusAfter: number;
}

function gelDetail(error: unknown, what: string): string {
  if (error instanceof GelRefusal) return `${what}: ${error.message}`;
  if (error instanceof HttpError && error.uncertain) return `Keine klare Antwort von GEL Express bei „${what}“ (${error.message}). Vielleicht wurde die Sendung trotzdem angelegt: bitte „Bei GEL prüfen“ klicken, nicht neu starten.`;
  return `${what}: ${(error as Error).message}`;
}

/**
 * GEL Express direct: optional plenty shipping profile, then one "create" at GEL
 * (number + label, status not yet set), then "abholbereit" at GEL, the number as a
 * package in plenty and the order status. An unclear create is never repeated: the
 * reconcile asks GEL with "modify" on the same reference.
 */
async function runGelSteps(ctx: AppContext, actor: Person, api: ErpShippingApi, gel: GelClient, id: string, input: GelStepInput): Promise<void> {
  const ws = actor.workspaceId;
  const orderId = input.order.orderId;
  try {
    if (input.profileId && input.order.shippingProfileId !== input.profileId) {
      try {
        await api.setShippingProfile(orderId, input.profileId);
      } catch (error) {
        throw new StepError("profile", error, "Versandprofil setzen");
      }
    }
    await setState(ctx, ws, id, { state: "profile_set", step: "gel_create" });
    let result;
    try {
      result = await gel.create(input.request);
    } catch (error) {
      throw new StepError("gel_create", error, "Sendung bei GEL anlegen");
    }
    await finishGel(ctx, actor, api, gel, id, orderId, result, input);
  } catch (error) {
    const e = error instanceof StepError ? error : new StepError("unknown", error, "SendX");
    const cause = e.failure;
    const uncertain = cause instanceof HttpError && cause.uncertain;
    const detail = e.step === "gel_create"
      ? gelDetail(cause, e.what)
      : uncertain ? `Keine klare Antwort von plentymarkets bei „${e.what}“ (${(cause as Error).message}). Bitte „Bei GEL prüfen“ klicken, nicht neu starten.` : erpError(cause, e.what);
    if (e.step === "profile" && cause instanceof HttpError && cause.status === 403) {
      await ctx.db.query("UPDATE sendx_settings SET rights_state = 'missing', rights_detail = $2 WHERE workspace_id = $1", [ws, detail]);
    }
    const next = uncertain ? "uncertain" : "failed";
    await setState(ctx, ws, id, { state: next, step: e.step, error_detail: detail });
    await audit(ctx.db, actor, `sendx.label_${next}`, "sendx_shipment", id, { erpOrderId: orderId, carrier: "gel", step: e.step, status: cause instanceof HttpError ? cause.status : null });
  }
}

/** Label stored first; release at GEL, plenty package and status after it, each failure noted on its own. */
async function finishGel(
  ctx: AppContext, actor: Person, api: ErpShippingApi, gel: GelClient, id: string, orderId: string,
  result: { snr: string; labelPdf?: Buffer }, input: { request: GelShipment; packageTypeId: string | null; statusAfter: number },
): Promise<void> {
  const ws = actor.workspaceId;
  await setState(ctx, ws, id, { state: "done", step: "label", package_number: result.snr, label_pdf: result.labelPdf, error_detail: null });
  await audit(ctx.db, actor, "sendx.label_created", "sendx_shipment", id, { erpOrderId: orderId, carrier: "gel", packageNumber: result.snr });
  await releaseAtGel(ctx, actor, gel, id, result.snr);

  // The GEL number into plenty as a package (tracking in the order), once.
  let writeback: string | null = null;
  if (!input.packageTypeId) {
    writeback = "Sendungsnummer nicht in plenty eingetragen: Pakettyp fehlt (Einstellungen → SendX).";
  } else {
    try {
      const known = (await api.packages(orderId, false)).some((p) => p.packageNumber === result.snr);
      if (!known) await api.createPackage(orderId, { packageTypeId: input.packageTypeId, weightG: input.request.weightG, packageNumber: result.snr });
    } catch (error) {
      writeback = error instanceof HttpError && error.uncertain
        ? `Sendungsnummer vielleicht nicht in plenty eingetragen (keine klare Antwort). Bitte im Auftrag unter Versand › Pakete nachsehen.`
        : erpError(error, "Sendungsnummer als Paket in plenty eintragen");
    }
  }
  await setState(ctx, ws, id, { erp_writeback_error: writeback });
  try {
    await api.setStatus(orderId, input.statusAfter);
    await setState(ctx, ws, id, { status_set: true, status_error: null });
  } catch (error) {
    const unclear = error instanceof HttpError && error.uncertain;
    await setState(ctx, ws, id, { status_set: false, status_error: unclear ? `Status ${input.statusAfter} vielleicht nicht gesetzt (keine klare Antwort). Bitte in plenty prüfen.` : erpError(error, `Status ${input.statusAfter} setzen`) });
  }
}

/** Status "abholbereit" at GEL. Repeating it changes nothing, so a failure can simply be retried. */
async function releaseAtGel(ctx: AppContext, actor: Person, gel: GelClient, id: string, snr: string): Promise<void> {
  try {
    await gel.release(snr);
    await setState(ctx, actor.workspaceId, id, { gel_released: true, gel_release_error: null });
    await audit(ctx.db, actor, "sendx.gel_released", "sendx_shipment", id, { packageNumber: snr });
  } catch (error) {
    await setState(ctx, actor.workspaceId, id, { gel_released: false, gel_release_error: `Bei GEL noch nicht „abholbereit“: ${(error as Error).message}` });
  }
}

/**
 * "Bei GEL prüfen". Unclear create: the same request as "modify" on the same
 * reference: GEL answers number + label when the shipment exists (then it finishes
 * like a normal run), "nicht gefunden" when not (released after the wait or when a
 * person looked in GELISA). A done shipment not yet "abholbereit" retries the release.
 */
async function reconcileGel(ctx: AppContext, actor: Person, row: ShipmentRow, input: { notRegistered?: boolean }): Promise<ShipmentInfo> {
  const ws = actor.workspaceId;
  const settingsRow = await loadSettings(ctx.db, ws);
  const settings = settingsView(settingsRow);
  const gel = await gelFor(ctx, ctx.db, settingsRow);
  if (row.state === "done") {
    if (row.gel_released || !row.package_number) throw new ServiceError(409, "NOTHING_TO_CHECK", "Diese Sendung ist nicht offen.");
    await releaseAtGel(ctx, actor, gel, row.id, row.package_number);
    return shipmentInfo(ctx, ctx.db, ws, row.id);
  }
  if (row.state !== "uncertain") throw new ServiceError(409, "NOTHING_TO_CHECK", "Diese Sendung ist nicht offen.");
  const api = await shippingApi(ctx, ws);
  let result: { snr: string; labelPdf?: Buffer } | null = null;
  let notFound = false;
  let problem: string | null = null;
  if (row.gel_request) {
    try {
      result = await gel.modify(row.gel_request);
    } catch (error) {
      notFound = error instanceof GelRefusal && error.hints.some((h) => /nicht gefunden/i.test(h));
      if (!notFound) problem = gelDetail(error, "Bei GEL nachfragen");
    }
  } else {
    notFound = true;
  }
  if (result) {
    if (!(await setState(ctx, ws, row.id, { state: "registered", step: "gel_create" }, ["uncertain"]))) throw new ServiceError(409, "CHANGED", "Die Sendung wurde gerade schon geprüft. Bitte neu laden.");
    await finishGel(ctx, actor, api, gel, row.id, row.erp_order_id, result, { request: row.gel_request!, packageTypeId: settings.packageTypeId, statusAfter: parseStatusId(settings.statusAfter) ?? 5.3 });
    await audit(ctx.db, actor, "sendx.reconciled", "sendx_shipment", row.id, { carrier: "gel", found: true });
    return shipmentInfo(ctx, ctx.db, ws, row.id);
  }
  const waited = ctx.now().getTime() - new Date(row.updated_at).getTime() >= REGISTER_SETTLE_MS;
  if (problem && !input.notRegistered) {
    await setState(ctx, ws, row.id, { error_detail: `${problem} Bitte in GELISA nachsehen und dann „In GELISA geprüft: nicht angelegt“ wählen.` }, ["uncertain"]);
    await ctx.db.query("UPDATE sendx_shipments SET updated_at = $3 WHERE workspace_id = $1 AND id = $2 AND state = 'uncertain'", [ws, row.id, row.updated_at]);
  } else if (!waited && !input.notRegistered) {
    await setState(ctx, ws, row.id, { error_detail: "Laut GEL Express (noch) keine Sendung mit dieser Referenz. In ein paar Minuten noch einmal prüfen, oder in GELISA nachsehen und „nicht angelegt“ bestätigen." }, ["uncertain"]);
    await ctx.db.query("UPDATE sendx_shipments SET updated_at = $3 WHERE workspace_id = $1 AND id = $2 AND state = 'uncertain'", [ws, row.id, row.updated_at]);
  } else {
    await setState(ctx, ws, row.id, { state: input.notRegistered ? "dismissed" : "failed", error_detail: `Bei GEL Express nicht angelegt (${input.notRegistered ? "von einer Person in GELISA geprüft" : "nach Wartezeit geprüft"}). „Label erstellen“ kann neu gestartet werden.` }, ["uncertain"]);
  }
  await audit(ctx.db, actor, "sendx.reconciled", "sendx_shipment", row.id, { carrier: "gel", found: false, notFound, byPerson: !!input.notRegistered });
  return shipmentInfo(ctx, ctx.db, ws, row.id);
}

/**
 * "In plenty prüfen": an unclear run, or a registered one without label, is
 * reconciled from the ERP. Registered there → fetch the label and finish. Not
 * registered → released only when the unclear write is older than a few minutes
 * (plenty may still be registering), or when a person looked in plenty and says so
 * (`notRegistered`). A new "Label erstellen" then reuses what plenty already has.
 */
export async function reconcileSendxShipment(ctx: AppContext, actor: Actor, id: string, input: { notRegistered?: boolean } = {}): Promise<ShipmentInfo> {
  humanOnly(actor);
  if (!UUID.test(id)) throw new ServiceError(404, "NOT_FOUND", "Sendung nicht gefunden.");
  await markStaleRuns(ctx.db, ctx, actor.workspaceId);
  const row = await one<ShipmentRow>(ctx.db, "SELECT * FROM sendx_shipments WHERE workspace_id = $1 AND id = $2", [actor.workspaceId, id]);
  if (!row) throw new ServiceError(404, "NOT_FOUND", "Sendung nicht gefunden.");
  if (row.carrier === "gel") return reconcileGel(ctx, actor, row, input);
  if (!["uncertain", "registered"].includes(row.state)) throw new ServiceError(409, "NOTHING_TO_CHECK", "Diese Sendung ist nicht offen.");
  const settings = settingsView(await loadSettings(ctx.db, actor.workspaceId));
  const api = await shippingApi(ctx, actor.workspaceId);
  let registered: boolean;
  try {
    registered = (await api.shippingInformation(row.erp_order_id)).registered;
  } catch (error) {
    throw new ServiceError(502, "ERP_ERROR", erpError(error, "Versandinformationen lesen"));
  }
  if (registered) {
    if (!(await setState(ctx, actor.workspaceId, id, { state: "registered", step: "register" }, [row.state]))) throw new ServiceError(409, "CHANGED", "Die Sendung wurde gerade schon geprüft. Bitte neu laden.");
    try {
      await fetchLabelAndFinish(ctx, actor, api, id, row.erp_order_id, parseStatusId(settings.statusAfter) ?? 5.3);
    } catch (error) {
      const e = error as StepError;
      await setState(ctx, actor.workspaceId, id, { state: "registered", step: "label", error_detail: erpError(e instanceof StepError ? e.failure : e, e.what ?? "Label lesen") });
    }
    await audit(ctx.db, actor, "sendx.reconciled", "sendx_shipment", id, { registered: true });
  } else if (row.state === "registered") {
    // We saw it registered before; plenty now says otherwise (reset by hand?): a person decides in plenty.
    await setState(ctx, actor.workspaceId, id, { state: "uncertain", error_detail: "plentymarkets meldet den Auftrag jetzt als nicht angemeldet. Bitte in plenty nachsehen." }, ["registered"]);
  } else {
    const waited = ctx.now().getTime() - new Date(row.updated_at).getTime() >= REGISTER_SETTLE_MS;
    if (!waited && !input.notRegistered) {
      await setState(ctx, actor.workspaceId, id, { error_detail: `Laut plentymarkets (noch) nicht angemeldet, geprüft ${ctx.now().toLocaleTimeString("de-DE", { hour: "2-digit", minute: "2-digit" })}. plenty kann noch daran arbeiten: in ein paar Minuten noch einmal prüfen, oder in plenty nachsehen und „Nicht angemeldet“ bestätigen.` }, ["uncertain"]);
      // updated_at moved: keep the original time of the unclear write.
      await ctx.db.query("UPDATE sendx_shipments SET updated_at = $3 WHERE workspace_id = $1 AND id = $2 AND state = 'uncertain'", [actor.workspaceId, id, row.updated_at]);
    } else {
      await setState(ctx, actor.workspaceId, id, { state: input.notRegistered ? "dismissed" : "failed", error_detail: `In plentymarkets nicht angemeldet (${input.notRegistered ? "von einer Person in plenty geprüft" : "nach Wartezeit geprüft"}). „Label erstellen“ kann neu gestartet werden.` }, ["uncertain"]);
    }
    await audit(ctx.db, actor, "sendx.reconciled", "sendx_shipment", id, { registered: false, released: waited || !!input.notRegistered, byPerson: !!input.notRegistered });
  }
  return shipmentInfo(ctx, ctx.db, actor.workspaceId, id);
}

export async function sendxLabelPdf(ctx: AppContext, actor: Actor, id: string): Promise<{ name: string; data: Buffer }> {
  requireRole(actor, ["owner", "agent", "viewer"]);
  if (!UUID.test(id)) throw new ServiceError(404, "NOT_FOUND", "Label nicht gefunden.");
  const row = await one<{ package_number: string | null; label_pdf: Buffer | null; carrier: SendxCarrier }>(ctx.db, "SELECT package_number, label_pdf, carrier FROM sendx_shipments WHERE workspace_id = $1 AND id = $2", [actor.workspaceId, id]);
  if (!row?.label_pdf || !row.package_number) throw new ServiceError(404, "NOT_FOUND", "Label nicht gefunden.");
  return { name: labelFileName(row.package_number, row.carrier), data: row.label_pdf };
}

// ---------------------------------------------------------------------------
// Mail

export interface MailPreview {
  from: string | null;
  to: string[];
  subject: string;
  text: string;
  attachment: { name: string; size: number } | null;
  /** Why it cannot be sent right now. */
  blockers: string[];
  state: string;
}

function mailValues(row: ShipmentRow, settings: SendxSettings) {
  const f = row.facts ?? {};
  return {
    sendungsnummer: row.package_number ?? "",
    bestellnummer: row.external_order_id,
    auftrag: row.erp_order_id,
    empfaenger: [f.name, [f.postalCode, f.city].filter(Boolean).join(" ")].filter(Boolean).join(", ") || "–",
    gewicht: formatKg(row.weight_g),
    artikel: f.articles ?? "–",
    absender: settings.fromName ?? "",
    dienstleister: carrierName(row.carrier),
  };
}

function fromHeader(settings: SendxSettings): string | null {
  if (!settings.fromAddress) return null;
  return settings.fromName ? `${settings.fromName} <${settings.fromAddress}>` : settings.fromAddress;
}

async function loadShipment(ctx: AppContext, ws: string, id: string): Promise<ShipmentRow> {
  if (!UUID.test(id)) throw new ServiceError(404, "NOT_FOUND", "Sendung nicht gefunden.");
  const row = await one<ShipmentRow>(ctx.db, "SELECT * FROM sendx_shipments WHERE workspace_id = $1 AND id = $2", [ws, id]);
  if (!row) throw new ServiceError(404, "NOT_FOUND", "Sendung nicht gefunden.");
  return row;
}

/** Step 3, before the click: exactly what would go out. Sends nothing. */
export async function previewSendxMail(ctx: AppContext, actor: Actor, id: string): Promise<MailPreview> {
  requireRole(actor, ["owner", "agent", "viewer"]);
  const row = await loadShipment(ctx, actor.workspaceId, id);
  const settings = settingsView(await loadSettings(ctx.db, actor.workspaceId));
  const blockers = mailBlockers(settings);
  if (row.state !== "done" || !row.label_pdf) blockers.unshift("Erst muss das Label erstellt sein.");
  if (row.mail_state === "sent") blockers.unshift("Diese Mail ist schon gesendet.");
  if (row.mail_state === "sending" || row.mail_state === "uncertain") blockers.unshift("Der letzte Versand ist noch unklar. Bitte erst „Versand prüfen“.");
  const values = mailValues(row, settings);
  const sentBefore = row.mail_state !== "none" && row.mail_subject;
  return {
    from: sentBefore ? row.mail_from : fromHeader(settings),
    to: sentBefore ? row.mail_recipients ?? [] : settings.recipients,
    subject: sentBefore ? row.mail_subject! : fillTemplate(settings.subjectTemplate, values, { singleLine: true }),
    text: sentBefore && row.mail_text ? row.mail_text : fillTemplate(settings.bodyTemplate, values),
    attachment: row.label_pdf && row.package_number ? { name: labelFileName(row.package_number, row.carrier), size: row.label_pdf.length } : null,
    blockers,
    state: row.mail_state,
  };
}

export interface SendMailResult {
  state: "sent" | "uncertain" | "failed";
  error?: string;
}

/**
 * "An … senden": one mail through Resend, only to the recipients from the settings,
 * with the label. The person may change the text (not subject or recipients).
 */
export async function sendSendxMail(ctx: AppContext, actor: Actor, id: string, input: { confirm: boolean; text?: string }): Promise<SendMailResult> {
  humanOnly(actor);
  if (input.confirm !== true) throw new ServiceError(400, "CONFIRM_REQUIRED", "Bitte den Versand bestätigen.");
  const row = await loadShipment(ctx, actor.workspaceId, id);
  const settingsRow = await loadSettings(ctx.db, actor.workspaceId);
  const settings = settingsView(settingsRow);
  const blockers = mailBlockers(settings);
  if (blockers.length) throw new ServiceError(409, "NOT_READY", blockers.join(" "));
  if (row.state !== "done" || !row.label_pdf || !row.package_number) throw new ServiceError(409, "NO_LABEL", "Erst muss das Label erstellt sein.");
  const twin = await one(ctx.db, "SELECT 1 FROM sendx_shipments WHERE workspace_id = $1 AND package_number = $2 AND id <> $3 AND mail_state IN ('sending', 'sent', 'uncertain')", [actor.workspaceId, row.package_number, id]);
  if (twin) throw new ServiceError(409, "MAIL_SENT", `Das Label ${row.package_number} wurde schon an die Empfänger geschickt (oder der Versand ist unklar).`);
  const text = (input.text ?? "").trim() ? input.text!.replace(/\r\n/g, "\n").trim().slice(0, 8000) : fillTemplate(settings.bodyTemplate, mailValues(row, settings));
  const subject = fillTemplate(settings.subjectTemplate, mailValues(row, settings), { singleLine: true }).slice(0, 300);
  const from = fromHeader(settings)!;
  const client = await resendFor(ctx, ctx.db, settingsRow!);

  // Reserve once: a double click or a second tab sends nothing more.
  const reserved = await one<{ mail_attempt: number }>(
    ctx.db,
    `UPDATE sendx_shipments SET mail_state = 'sending', mail_attempt = mail_attempt + 1, mail_from = $3, mail_recipients = $4, mail_subject = $5, mail_text = $6,
       mail_error = NULL, mail_started_at = now(), mail_claimed_at = now(), updated_at = now()
     WHERE workspace_id = $1 AND id = $2 AND mail_state IN ('none', 'failed') RETURNING mail_attempt`,
    [actor.workspaceId, id, from, settings.recipients, subject, text],
  );
  if (!reserved) {
    const now = await one<{ mail_state: string }>(ctx.db, "SELECT mail_state FROM sendx_shipments WHERE workspace_id = $1 AND id = $2", [actor.workspaceId, id]);
    if (now?.mail_state === "sent") throw new ServiceError(409, "MAIL_SENT", "Diese Mail ist schon gesendet.");
    throw new ServiceError(409, "MAIL_UNCLEAR", "Der Versand läuft gerade oder ist unklar. Bitte erst „Versand prüfen“.");
  }
  await audit(ctx.db, actor, "sendx.mail_started", "sendx_shipment", id, { recipients: settings.recipients, attempt: reserved.mail_attempt });
  return deliver(ctx, actor, client, { id, attempt: reserved.mail_attempt, from, to: settings.recipients, subject, text, packageNumber: row.package_number, pdf: row.label_pdf, carrier: row.carrier });
}

async function deliver(
  ctx: AppContext,
  actor: Person,
  client: ResendClient,
  m: { id: string; attempt: number; from: string; to: string[]; subject: string; text: string; packageNumber: string; pdf: Buffer; carrier: SendxCarrier },
): Promise<SendMailResult> {
  let result: SendMailResult;
  let messageId: string | null = null;
  try {
    messageId = (await client.send({ from: m.from, to: m.to, subject: m.subject, text: m.text, attachments: [{ filename: labelFileName(m.packageNumber, m.carrier), content: m.pdf }] }, `sendx-${m.id}-${m.attempt}`)).id;
    result = { state: "sent" };
  } catch (error) {
    const unclear = error instanceof HttpError && error.uncertain;
    result = { state: unclear ? "uncertain" : "failed", error: (error as Error).message };
  }
  await ctx.db.query(
    `UPDATE sendx_shipments SET mail_state = $3, mail_message_id = coalesce($4, mail_message_id), mail_error = $5, mail_sent_at = CASE WHEN $3 = 'sent' THEN now() ELSE mail_sent_at END, updated_at = now()
     WHERE workspace_id = $1 AND id = $2`,
    [actor.workspaceId, m.id, result.state, messageId, result.error ?? null],
  );
  await audit(ctx.db, actor, `sendx.mail_${result.state}`, "sendx_shipment", m.id, { recipients: m.to, attempt: m.attempt, ...(result.error ? { error: result.error } : {}) });
  return result;
}

/**
 * "Versand prüfen" for an unclear mail. Within a day the same request goes to Resend
 * again with the same idempotency key: Resend answers the first result and does not
 * send a second mail. Later a person says what the Resend log shows.
 */
export async function reconcileSendxMail(ctx: AppContext, actor: Actor, id: string, input: { action: "check" | "was_sent" | "was_not_sent" }): Promise<SendMailResult> {
  humanOnly(actor);
  const row = await loadShipment(ctx, actor.workspaceId, id);
  if (row.mail_state !== "uncertain" && !mailStale(row, ctx.now())) throw new ServiceError(409, "NOT_UNCERTAIN", "Dieser Versand ist nicht unklar.");
  if (input.action === "check") {
    const age = row.mail_started_at ? ctx.now().getTime() - new Date(row.mail_started_at).getTime() : Infinity;
    if (age > MAIL_RECONCILE_MS) throw new ServiceError(409, "TOO_OLD", "Der Versand ist älter als einen Tag. Bitte im Resend-Log nachsehen und dann „wurde gesendet“ oder „wurde nicht gesendet“ wählen.");
    if (!row.label_pdf || !row.package_number || !row.mail_from || !row.mail_recipients || !row.mail_subject || row.mail_text === null) throw new ServiceError(409, "NOT_UNCERTAIN", "Zu diesem Versand fehlen Angaben.");
    const settingsRow = await loadSettings(ctx.db, actor.workspaceId);
    if (!settingsRow) throw new ServiceError(409, "NOT_CONNECTED", "SendX ist nicht eingerichtet.");
    const blockers = mailBlockers(settingsView(settingsRow));
    if (blockers.length) throw new ServiceError(409, "NOT_READY", `${blockers.join(" ")} Oder im Resend-Log nachsehen und „gesendet“ / „nicht gesendet“ wählen.`);
    const client = await resendFor(ctx, ctx.db, settingsRow);
    // Claim it: a double click checks once.
    const claimed = await one(
      ctx.db,
      `UPDATE sendx_shipments SET mail_state = 'sending', mail_claimed_at = $4, updated_at = now() WHERE workspace_id = $1 AND id = $2
        AND ${MAIL_OPEN_SQL} RETURNING id`,
      [actor.workspaceId, id, new Date(ctx.now().getTime() - MAIL_STALE_MS), ctx.now()],
    );
    if (!claimed) throw new ServiceError(409, "MAIL_UNCLEAR", "Der Versand wird gerade schon geprüft.");
    return deliver(ctx, actor, client, { id, attempt: row.mail_attempt, from: row.mail_from, to: row.mail_recipients, subject: row.mail_subject, text: row.mail_text, packageNumber: row.package_number, pdf: row.label_pdf, carrier: row.carrier });
  }
  const state = input.action === "was_sent" ? "sent" : "failed";
  // Only while still open: a check running right now wins, its result is not overwritten.
  const resolved = await one(
    ctx.db,
    `UPDATE sendx_shipments SET mail_state = $4, mail_error = $5, mail_sent_at = CASE WHEN $4 = 'sent' THEN coalesce(mail_sent_at, now()) ELSE mail_sent_at END, updated_at = now()
     WHERE workspace_id = $1 AND id = $2 AND ${MAIL_OPEN_SQL} RETURNING id`,
    [actor.workspaceId, id, new Date(ctx.now().getTime() - MAIL_STALE_MS), state, state === "failed" ? "Im Resend-Log geprüft: nicht gesendet." : null],
  );
  if (!resolved) throw new ServiceError(409, "MAIL_UNCLEAR", "Der Versand wird gerade geprüft oder ist schon geklärt. Bitte neu laden.");
  await audit(ctx.db, actor, "sendx.mail_resolved", "sendx_shipment", id, { action: input.action });
  return { state };
}
