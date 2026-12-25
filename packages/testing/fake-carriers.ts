import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * Local stand-ins for the UPS Tracking API and the GLS Track and Trace API V1, built
 * from their published request and response shapes (and karrio's fixtures):
 *
 *   UPS  POST /security/v1/oauth/token (Basic, client credentials)
 *        GET  /api/track/v1/details/{n}  → trackResponse.shipment[0].package[0], warning TW0001 when unknown
 *   GLS  POST /oauth2/v2/token (Basic, client credentials)
 *        GET  /track-and-trace-v1/tracking/simple/trackids/{n} → { parcels: [...] }, errorCode E_404_01 when unknown
 *
 * A wrong client id or secret answers 401 at the token endpoint. Synthetic data only.
 */
export interface FakeUpsParcel {
  type: "M" | "I" | "O" | "D" | "X" | "RS";
  description: string;
  date: string;
  time: string;
  city?: string;
}

export interface FakeGlsParcel {
  status: string;
  description: string;
  at: string;
  city?: string;
}

export interface FakeCarriers {
  url: string;
  ups: Map<string, FakeUpsParcel>;
  gls: Map<string, FakeGlsParcel>;
  requests: Array<{ carrier: "ups" | "gls"; path: string; auth: string | null }>;
  tokens: number;
  close(): Promise<void>;
}

export async function startFakeCarriers(opts: { ups?: { clientId: string; clientSecret: string; parcels?: Record<string, FakeUpsParcel> }; gls?: { clientId: string; clientSecret: string; parcels?: Record<string, FakeGlsParcel> } }): Promise<FakeCarriers> {
  const state = { ups: new Map(Object.entries(opts.ups?.parcels ?? {})), gls: new Map(Object.entries(opts.gls?.parcels ?? {})), requests: [] as FakeCarriers["requests"], tokens: 0 };
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    const carrier: "ups" | "gls" = url.pathname.startsWith("/ups/") ? "ups" : "gls";
    const path = url.pathname.replace(/^\/(ups|gls)/, "");
    const auth = req.headers.authorization ?? null;
    state.requests.push({ carrier, path, auth });
    const app = carrier === "ups" ? opts.ups : opts.gls;
    if (!app) return send(404, {});
    if (req.method === "POST" && (path === "/security/v1/oauth/token" || path === "/oauth2/v2/token")) {
      if (auth !== `Basic ${Buffer.from(`${app.clientId}:${app.clientSecret}`).toString("base64")}`) return send(401, { error: "invalid_client" });
      state.tokens += 1;
      return send(200, { access_token: `${carrier}-token`, token_type: "Bearer", expires_in: "14399" });
    }
    if (auth !== `Bearer ${carrier}-token`) return send(401, { response: { errors: [{ code: "250002", message: "Invalid Authentication Information." }] } });
    if (carrier === "ups") {
      const m = /^\/api\/track\/v1\/details\/([A-Z0-9]+)$/.exec(path);
      if (!m || !req.headers.transid) return send(400, { response: { errors: [{ code: "TV1002", message: "Invalid inquiry number" }] } });
      const p = state.ups.get(m[1]!);
      if (!p) return send(200, { trackResponse: { shipment: [{ warnings: [{ code: "TW0001", message: "Tracking Information Not Found" }] }] } });
      const status = { type: p.type, code: p.type, description: p.description, simplifiedTextDescription: p.description };
      return send(200, { trackResponse: { shipment: [{ inquiryNumber: m[1], package: [{ trackingNumber: m[1], currentStatus: status, deliveryDate: p.type === "D" ? [{ type: "DEL", date: p.date }] : [], activity: [{ date: p.date, time: p.time, status, location: { address: { city: p.city, countryCode: "DE" } } }] }] }] } });
    }
    const m = /^\/track-and-trace-v1\/tracking\/simple\/trackids\/([A-Z0-9,]+)$/.exec(path);
    if (!m) return send(404, {});
    return send(200, { parcels: m[1]!.split(",").map((n) => {
      const p = state.gls.get(n);
      return p ? { requested: n, unitno: n, status: p.status, statusDateTime: p.at, events: [{ city: p.city ?? "", country: "DE", description: p.description, eventDateTime: p.at }] } : { requested: n, errorCode: "E_404_01", errorMessage: "Resource Not Found" };
    }) });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    ups: state.ups,
    gls: state.gls,
    requests: state.requests,
    get tokens() {
      return state.tokens;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
