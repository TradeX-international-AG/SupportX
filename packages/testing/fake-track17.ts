import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * Local stand-in for the 17TRACK Tracking API (POST /track/v2.4/register and
 * /gettrackinfo), built from the documented shapes: header 17token, body an array
 * of { number }, answer { code, data: { accepted[], rejected[] } }. A number has to
 * be registered first (-18019902 otherwise); right after registering it answers
 * -18019909 ("no tracking info yet") once, then the parcel. A wrong key answers
 * code -18010002. Synthetic data only.
 */
export interface FakeTrack17Parcel {
  carrierName: string;
  status: "NotFound" | "InfoReceived" | "InTransit" | "Expired" | "AvailableForPickup" | "OutForDelivery" | "DeliveryFailure" | "Delivered" | "Exception";
  subStatus?: string;
  description: string;
  time: string;
  city?: string;
  history?: Array<{ subStatus: string; description: string; time: string; city?: string }>;
}

export interface FakeTrack17 {
  url: string;
  parcels: Map<string, FakeTrack17Parcel>;
  registered: Set<string>;
  requests: Array<{ path: string; numbers: string[]; key: string | null }>;
  /** Registrations left before the quota is used up. */
  quota: { remaining: number };
  close(): Promise<void>;
}

export async function startFakeTrack17(opts: { apiKey: string; parcels?: Record<string, FakeTrack17Parcel> }): Promise<FakeTrack17> {
  const state = { parcels: new Map(Object.entries(opts.parcels ?? {})), registered: new Set<string>(), fresh: new Set<string>(), requests: [] as FakeTrack17["requests"], quota: { remaining: Infinity } };
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const send = (body: unknown) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
      };
      const path = new URL(req.url ?? "/", "http://localhost").pathname;
      const key = (req.headers["17token"] as string | undefined) ?? null;
      let items: Array<{ number?: string }> = [];
      try {
        items = JSON.parse(raw || "[]");
      } catch {
        /* bad body */
      }
      const numbers = items.map((i) => String(i.number ?? ""));
      state.requests.push({ path, numbers, key });
      if (req.method !== "POST" || !/^\/track\/v2\.4\/(register|gettrackinfo)$/.test(path)) {
        res.writeHead(404);
        return res.end();
      }
      if (key !== opts.apiKey) return send({ code: -18010002, data: { errors: [{ code: -18010002, message: "Invalid security key." }] } });
      const accepted: unknown[] = [];
      const rejected: unknown[] = [];
      for (const n of numbers) {
        if (path.endsWith("/register")) {
          if (state.registered.has(n)) rejected.push({ number: n, error: { code: -18019901, message: "The tracking number is already registered." } });
          else if (state.quota.remaining <= 0) rejected.push({ number: n, error: { code: -18019908, message: "Quota is not enough." } });
          else if (!/\d/.test(n)) rejected.push({ number: n, error: { code: -18019903, message: "Carrier cannot be detected." } });
          else {
            state.quota.remaining -= 1;
            state.registered.add(n);
            state.fresh.add(n);
            accepted.push({ origin: 1, number: n, carrier: 100001 });
          }
          continue;
        }
        if (!state.registered.has(n)) {
          rejected.push({ number: n, error: { code: -18019902, message: "The tracking number is not registered, please register first." } });
          continue;
        }
        if (state.fresh.has(n)) {
          state.fresh.delete(n);
          rejected.push({ number: n, error: { code: -18019909, message: "No tracking information at this time." } });
          continue;
        }
        const p = state.parcels.get(n);
        const ev = (sub: string, description: string, time: string, city?: string) => ({ time_iso: time, time_utc: time, description, location: city ?? "", stage: "", sub_status: sub, address: { country: "DE", city: city ?? null } });
        const latest = p ? ev(p.subStatus ?? `${p.status}_Other`, p.description, p.time, p.city) : null;
        accepted.push({
          number: n,
          carrier: 100001,
          track_info: {
            latest_status: { status: p?.status ?? "NotFound", sub_status: p?.subStatus ?? `${p?.status ?? "NotFound"}_Other`, sub_status_descr: null },
            latest_event: latest,
            time_metrics: { estimated_delivery_date: { source: null, from: null, to: null } },
            tracking: { providers_hash: 1, providers: p ? [{ provider: { key: 100001, name: p.carrierName, country: "DE" }, events: [latest, ...(p.history ?? []).map((h) => ev(h.subStatus, h.description, h.time, h.city))] }] : [] },
          },
        });
      }
      send({ code: 0, data: { accepted, rejected } });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/track/v2.4`,
    parcels: state.parcels,
    registered: state.registered,
    requests: state.requests,
    quota: state.quota,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
