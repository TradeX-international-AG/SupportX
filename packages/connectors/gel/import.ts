import { assertAllowedEndpoint, HttpError } from "../http.ts";

/**
 * GEL Express "GEL Daten Import API" (Spezifikation 3.3, 25.11.2024, from GEL to the
 * shipper; not public). One URL, the function is a parameter:
 *
 *   POST https://www.service.equicon.de/gel/api/import
 *     key, depot, knr                          authentication (API key, depot no., customer no.)
 *     function = create | modify | delete | export | setstatus | calculate
 *     create/modify: sname1 sname2 sstreet scountry szipcode stown sreference
 *       cname1 cname2 cstreet ccountry czipcode ctown cinfo srv xsrv insval
 *       collicnt, colli=<cnr>|<weight kg>|<l>|<w>|<h>|<description> (repeated), export=n|j|x
 *     export: snr | sreference | cnr, load=n
 *   200 XML: <response><status>OK|FAILED</status><hints><hint>…</hint></hints>
 *            <snr>…</snr><labeldata>base64 PDF</labeldata></response>
 *
 * Parameters are sent form-encoded in the body (the API takes GET or POST), so the
 * key never stands in a URL or a log line. There is no read function: an unclear
 * "create" is settled with "modify" on the same sender reference, which answers
 * with the shipment number and label when the shipment exists and FAILED when not.
 * Country codes are postal codes (D, A, F …), weights whole kg.
 */

export const GEL_IMPORT_URL = "https://www.service.equicon.de/gel/api/import";

export interface GelConfig {
  apiKey: string;
  depot: string;
  customerNo: string;
  /** Test doubles only with allowTestEndpoints. */
  apiUrl?: string;
  allowTestEndpoints: boolean;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export interface GelParty {
  name1: string;
  name2?: string;
  street: string;
  postalCode: string;
  city: string;
  /** ISO alpha-2 (DE, AT …); mapped to the GEL code. */
  countryCode: string;
}

export interface GelShipment {
  sender: GelParty;
  receiver: GelParty & { info?: string };
  /** Unique per shipment: it identifies the shipment for modify/export. */
  reference: string;
  /** GEL service (srv), e.g. O = Overnight 24h. */
  service: string;
  /** Extra services (xsrv) without avis, e.g. "V". */
  extraServices?: string;
  /** Transport insurance in € (insval); empty = customer default at GEL. */
  insuranceValue?: string;
  weightG: number;
  /** Printed on the label (max 50). */
  description?: string;
}

export interface GelResult {
  snr: string;
  labelPdf?: Buffer;
}

/** alpha-2 → GEL country code (spec 8.4). Other relations only on request with the depot. */
const GEL_COUNTRIES: Readonly<Record<string, string>> = {
  AD: "AND", BE: "B", BG: "BG", DE: "D", FR: "F", IT: "I", HR: "HR", LU: "L", MD: "MD", NL: "NL", AT: "A",
  PL: "PL", PT: "P", RO: "RO", CH: "CH", SK: "SK", SI: "SLO", ES: "E", CZ: "CZ", HU: "H",
};

export function gelCountry(alpha2: string): string | null {
  return GEL_COUNTRIES[alpha2.trim().toUpperCase()] ?? null;
}

/** GEL services (spec 8.1). */
export const GEL_SERVICES: ReadonlyArray<{ id: string; name: string }> = [
  { id: "O", name: "Express 24 (Overnight)" },
  { id: "M", name: "Express bis 12 Uhr" },
  { id: "2", name: "Express 48" },
  { id: "P2", name: "Palettiert 48" },
  { id: "DO", name: "2-Mann (DUO)" },
];

/** Extra services we can send without further fields (no avis A, no Altgeräte X). */
export const GEL_EXTRA_OK = /^[ETVUZ]{0,5}$/;

export function validGelKey(key: string): boolean {
  return /^[A-Za-z0-9_-]{16,128}$/.test(key.trim());
}

const cut = (v: string | undefined, max: number) => (v ?? "").replace(/[\r\n|]+/g, " ").replace(/\s{2,}/g, " ").trim().slice(0, max);

/** The create/modify parameters, without authentication and function. */
export function gelShipmentParams(s: GelShipment): Array<[string, string]> {
  const sc = gelCountry(s.sender.countryCode);
  const cc = gelCountry(s.receiver.countryCode);
  if (!sc) throw new Error(`GEL Express kennt das Absenderland ${s.sender.countryCode} nicht.`);
  if (!cc) throw new Error(`GEL Express liefert nach ${s.receiver.countryCode} nur auf Anfrage beim Depot; SendX kann das Land nicht anmelden.`);
  const kg = Math.max(1, Math.ceil(s.weightG / 1000));
  return [
    ["sname1", cut(s.sender.name1, 100)], ["sname2", cut(s.sender.name2, 100)], ["sstreet", cut(s.sender.street, 100)],
    ["scountry", sc], ["szipcode", cut(s.sender.postalCode, 10)], ["stown", cut(s.sender.city, 100)],
    ["sreference", cut(s.reference, 100)],
    ["cname1", cut(s.receiver.name1, 100)], ["cname2", cut(s.receiver.name2, 100)], ["cstreet", cut(s.receiver.street, 100)],
    ["ccountry", cc], ["czipcode", cut(s.receiver.postalCode, 10)], ["ctown", cut(s.receiver.city, 100)], ["cinfo", cut(s.receiver.info, 100)],
    ["srv", cut(s.service, 3)], ["xsrv", cut(s.extraServices, 10)],
    ...(s.insuranceValue ? [["insval", s.insuranceValue] as [string, string]] : []),
    ["tod", "f"], ["collicnt", "1"], ["colli", `|${kg}||||${cut(s.description, 50)}`],
    // Created without status: SendX sets "abholbereit" (export) only after the label is stored.
    ["export", "n"],
  ];
}

interface Parsed {
  status: string;
  hints: string[];
  snr: string;
  labeldata: string;
}

const tag = (xml: string, name: string): string | null => {
  const m = new RegExp(`<${name}\\s*/>|<${name}>([\\s\\S]*?)</${name}>`).exec(xml);
  return m ? (m[1] ?? "") : null;
};
const unescape = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&").trim();

export function parseGelResponse(xml: string): Parsed | null {
  if (!/<response[\s>]/.test(xml)) return null;
  const status = tag(xml, "status");
  if (status === null) return null;
  const hintsXml = tag(xml, "hints") ?? "";
  const hints = [...hintsXml.matchAll(/<hint>([\s\S]*?)<\/hint>/g)].map((m) => unescape(m[1]!)).filter(Boolean);
  return { status: unescape(status).toUpperCase(), hints, snr: unescape(tag(xml, "snr") ?? ""), labeldata: (tag(xml, "labeldata") ?? "").replace(/\s+/g, "") };
}

/** FAILED from GEL: a definite refusal (nothing was stored). */
export class GelRefusal extends HttpError {
  readonly hints: string[];
  constructor(hints: string[]) {
    super(`GEL Express lehnt ab: ${hints.join(" · ") || "ohne Begründung"}`, 422, false, false);
    this.hints = hints;
  }
}

export class GelClient {
  private readonly url: string;
  private readonly auth: Array<[string, string]>;
  private readonly timeoutMs: number;
  private readonly fetchImpl?: typeof fetch;

  constructor(config: GelConfig) {
    const key = config.apiKey.trim();
    if (!validGelKey(key)) throw new Error("Der GEL-API-Key hat nicht das erwartete Format.");
    if (!/^\d{1,9}$/.test(config.depot) || !/^\d{1,12}$/.test(config.customerNo)) throw new Error("Depot- und Kundennummer von GEL sind Zahlen.");
    this.url = assertAllowedEndpoint(config.apiUrl ?? GEL_IMPORT_URL, config.allowTestEndpoints, (u) => u.hostname === "www.service.equicon.de" && u.pathname.startsWith("/gel/api/")).toString();
    this.auth = [["key", key], ["depot", config.depot], ["knr", config.customerNo]];
    this.timeoutMs = config.timeoutMs ?? 60_000;
    this.fetchImpl = config.fetchImpl;
  }

  /** One call. `write` marks calls whose unclear outcome may have changed data at GEL. */
  async #call(fn: string, params: Array<[string, string]>, write: boolean): Promise<Parsed> {
    const body = new URLSearchParams([...this.auth, ["function", fn], ...params]).toString();
    let response: Response;
    try {
      response = await (this.fetchImpl ?? fetch)(this.url, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8", Accept: "application/xml, text/xml" },
        body,
        signal: AbortSignal.timeout(this.timeoutMs),
        redirect: "error",
      });
    } catch (error) {
      const name = (error as Error).name;
      throw new HttpError(name === "TimeoutError" || name === "AbortError" ? `Zeitüberschreitung nach ${this.timeoutMs} ms` : `Verbindungsfehler: ${(error as Error).message}`, 0, true, write);
    }
    const text = await response.text();
    if (!response.ok) {
      throw new HttpError(`GEL Express antwortet mit HTTP ${response.status}${response.status === 401 || response.status === 403 ? " (Zugang abgelehnt: Key, Depot oder Kundennummer prüfen)" : ""}`, response.status, response.status >= 500, write && response.status >= 500);
    }
    const parsed = parseGelResponse(text);
    if (!parsed) throw new HttpError("Antwort von GEL Express ist kein lesbares XML.", response.status, false, write);
    if (parsed.status === "FAILED") throw new GelRefusal(parsed.hints);
    if (parsed.status !== "OK") throw new HttpError(`Unbekannter Status von GEL Express: ${parsed.status}`, response.status, false, write);
    return parsed;
  }

  #result(p: Parsed, needLabel: boolean): GelResult {
    if (!/^\d{6,20}$/.test(p.snr)) throw new HttpError("GEL Express hat keine Sendungsnummer geliefert.", 200, false, true);
    let labelPdf: Buffer | undefined;
    if (p.labeldata) {
      const pdf = Buffer.from(p.labeldata, "base64");
      if (pdf.subarray(0, 5).toString("latin1") === "%PDF-") labelPdf = pdf;
    }
    if (needLabel && !labelPdf) throw new HttpError("GEL Express hat die Sendung ohne lesbares Label-PDF bestätigt.", 200, false, true);
    return { snr: p.snr, ...(labelPdf ? { labelPdf } : {}) };
  }

  /** Creates the shipment (status not set) and returns number + label. */
  async create(s: GelShipment): Promise<GelResult> {
    return this.#result(await this.#call("create", gelShipmentParams(s), true), true);
  }

  /** Same data again on the same reference: settles an unclear create (number + label), FAILED when it does not exist. */
  async modify(s: GelShipment): Promise<GelResult> {
    return this.#result(await this.#call("modify", gelShipmentParams(s), true), true);
  }

  /** Status "abholbereit" (READY): releases the data to GEL. Repeating it changes nothing. */
  async release(snr: string): Promise<void> {
    await this.#call("export", [["snr", snr], ["load", "n"]], true);
  }

  /** "Prüfen": a calculation stores nothing at GEL; it proves key, depot and customer number. */
  async checkAccess(probe: { countryCode: string; postalCode: string; service: string }): Promise<{ ok: boolean; detail: string }> {
    const cc = gelCountry(probe.countryCode) ?? "D";
    try {
      await this.#call("calculate", [["ccountry", cc], ["czipcode", probe.postalCode], ["srv", probe.service], ["collicnt", "1"], ["colli", "|10||||"]], false);
      return { ok: true, detail: "Zugang angenommen (Probe-Kalkulation, bei GEL wurde nichts angelegt)." };
    } catch (error) {
      if (error instanceof GelRefusal) return { ok: false, detail: error.message };
      return { ok: false, detail: (error as Error).message };
    }
  }
}
