import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { FAKE_LABEL_PDF } from "./fake-marketplaces.ts";

/**
 * Local test double for the GEL Express "GEL Daten Import API" (form-encoded POST,
 * XML answer). It follows the GEL specification 3.3 as written; it proves the SendX
 * flow, not that the live GEL system behaves the same.
 */

export interface FakeGelShipment {
  snr: string;
  params: Record<string, string>;
  colli: string[];
  status: "none" | "READY";
}

export interface FakeGel {
  url: string;
  /** Every call: function name and parameters (the key replaced by "***"). */
  calls: Array<{ fn: string; params: Record<string, string> }>;
  byReference: Map<string, FakeGelShipment>;
  /** The next create stores the shipment but answers 502 (unclear for the caller). */
  failAfterCreate: boolean;
  /** The next export answers 502. */
  failRelease: boolean;
  close(): Promise<void>;
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let b = "";
    req.on("data", (c) => (b += c));
    req.on("end", () => resolve(b));
  });
}

const xml = (status: "OK" | "FAILED", opts: { hints?: string[]; snr?: string; label?: Buffer } = {}) =>
  `<?xml version="1.0" encoding="UTF-8"?>\n<response>\n<status>${status}</status>\n` +
  (opts.hints?.length ? `<hints>${opts.hints.map((h) => `<hint>${h.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</hint>`).join("")}</hints>\n` : "") +
  (opts.snr ? `<snr>${opts.snr}</snr>\n` : "<snr/>\n") +
  (opts.label ? `<labeldata>\n${opts.label.toString("base64").replace(/(.{76})/g, "$1\n")}\n</labeldata>\n` : "<labeldata/>\n") +
  "</response>";

/** Modulo-10 check digit (spec 9.1). */
function withCheckDigit(nine: string): string {
  const sum = [...nine].reduce((acc, d, i) => acc + Number(d) * (i % 2 === 0 ? 3 : 1), 0);
  return `${nine}${(10 - (sum % 10)) % 10}`;
}

export async function startFakeGel(opts: { apiKey: string; depot: string; customerNo: string }): Promise<FakeGel> {
  const calls: FakeGel["calls"] = [];
  const byReference = new Map<string, FakeGelShipment>();
  const state = { failAfterCreate: false, failRelease: false };
  let next = 500700001;
  const server = createServer(async (req, res) => {
    const send = (status: number, body: string) => {
      res.writeHead(status, { "content-type": "text/xml; charset=UTF-8" });
      res.end(body);
    };
    if (req.method !== "POST" || !req.url?.startsWith("/gel/api/import")) return send(404, "not found");
    const form = new URLSearchParams(await readBody(req));
    const params: Record<string, string> = {};
    for (const [k, v] of form) if (k !== "colli") params[k] = v;
    const colli = form.getAll("colli");
    const fn = params.function ?? "";
    calls.push({ fn, params: { ...params, key: "***" } });
    if (params.key !== opts.apiKey || params.depot !== opts.depot || params.knr !== opts.customerNo) return send(200, xml("FAILED", { hints: ["Authentifizierung fehlgeschlagen"] }));

    const find = () => {
      if (params.snr) return [...byReference.values()].find((s) => s.snr === params.snr) ?? null;
      if (params.sreference) return byReference.get(params.sreference) ?? null;
      return null;
    };
    if (fn === "create" || fn === "modify") {
      const required = ["sname1", "sstreet", "scountry", "szipcode", "stown", "cname1", "cstreet", "ccountry", "czipcode", "ctown", "srv", "collicnt"];
      const missing = required.filter((k) => !params[k]);
      if (missing.length || colli.length !== Number(params.collicnt)) return send(200, xml("FAILED", { hints: [`Pflichtangaben fehlen: ${missing.join(", ") || "colli"}`] }));
      if (fn === "modify") {
        const hit = find();
        if (!hit) return send(200, xml("FAILED", { hints: [`Sendung nicht gefunden (SNR= ${params.snr ?? ""}, Referenz= ${params.sreference ?? ""}, CNR= ) - Sendung nicht gefunden`] }));
        hit.params = params;
        hit.colli = colli;
        return send(200, xml("OK", { snr: hit.snr, label: FAKE_LABEL_PDF }));
      }
      const shipment: FakeGelShipment = { snr: withCheckDigit(String(next++)), params, colli, status: params.export === "n" ? "none" : "READY" };
      // "Die Versender-Referenz wird nicht als Schlüssel geprüft": a second create makes a second shipment.
      byReference.set(params.sreference ?? shipment.snr, shipment);
      if (state.failAfterCreate) {
        state.failAfterCreate = false;
        return send(502, "Bad gateway");
      }
      return send(200, xml("OK", { snr: shipment.snr, label: FAKE_LABEL_PDF }));
    }
    if (fn === "export" || fn === "setstatus") {
      if (state.failRelease) {
        state.failRelease = false;
        return send(502, "Bad gateway");
      }
      const hit = find();
      if (!hit) return send(200, xml("FAILED", { hints: ["Sendung nicht gefunden"] }));
      hit.status = "READY";
      return send(200, xml("OK", { snr: hit.snr }));
    }
    if (fn === "calculate") return send(200, xml("OK", { snr: "calculation" }));
    return send(200, xml("FAILED", { hints: [`Unbekannte Funktion ${fn}`] }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}/gel/api/import`,
    calls,
    byReference,
    get failAfterCreate() { return state.failAfterCreate; },
    set failAfterCreate(v: boolean) { state.failAfterCreate = v; },
    get failRelease() { return state.failRelease; },
    set failRelease(v: boolean) { state.failRelease = v; },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
