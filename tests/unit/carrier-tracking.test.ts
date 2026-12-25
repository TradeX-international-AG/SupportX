import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { carrierChip, carrierFacts, carrierLabel, hasCarrierDelivered, isDhlCandidate, isTrackingCandidate, needsFetch, parcelTargets, type CarrierTrackingResult } from "../../packages/core/carrier-tracking.ts";
import { mapTrack17Entry, mapTrack17Status, Track17Client } from "../../packages/connectors/track17/tracking.ts";
import { checkDraft } from "../../packages/core/draft-check.ts";
import { DhlTrackingClient, mapDhlResponse } from "../../packages/connectors/dhl/tracking.ts";

// Synthetic parcel numbers in DHL formats.
const PAKET20 = "00340434000000000001";
const PAKET12 = "340434000002";

describe("isDhlCandidate", () => {
  it("follows the carrier of the tracking address, otherwise the number format", () => {
    assert.equal(isDhlCandidate("DEMO123456", "https://www.dhl.de/de/privatkunden/pakete-empfangen/verfolgen.html?piececode=DEMO123456"), true);
    assert.equal(isDhlCandidate(PAKET20, "https://tracking.dpd.de/status/de_DE/parcel/x"), false, "a DPD address is not asked at DHL");
    assert.equal(isDhlCandidate(PAKET20), true);
    assert.equal(isDhlCandidate("0034 0434 0000 0000 0001"), true, "spaces do not matter");
    assert.equal(isDhlCandidate("JJD000390000000000001"), true);
    assert.equal(isDhlCandidate("RR123456789DE"), true);
    assert.equal(isDhlCandidate("DEMO00012345"), false);
    assert.equal(isDhlCandidate("1234"), false);
  });
});

describe("parcelTargets", () => {
  it("lists every DHL parcel of every delivery once, then numbers the customer wrote", () => {
    const order = {
      shipments: [
        { shipmentNumber: "LS-1", recipientPostalCode: "10115", parcels: [{ trackingId: PAKET20 }, { trackingId: PAKET12 }] },
        { shipmentNumber: "LS-2", parcels: [{ trackingId: "01234567890123", trackingUrl: "https://tracking.dpd.de/x" }, { trackingId: PAKET20 }] },
      ],
    };
    const t = parcelTargets(order, ["0034 0434 0000 0000 0001", "JJD000390000000000009", "kein-paket"]);
    assert.deepEqual(t.map((x) => [x.trackingNumber, x.origin, x.label, x.postalCode]), [
      [PAKET20, "shipment", "Lieferung LS-1, Paket 1", "10115"],
      [PAKET12, "shipment", "Lieferung LS-1, Paket 2", "10115"],
      ["JJD000390000000000009", "customer", "vom Kunden genannt", undefined],
    ]);
  });
  it("works without a linked order (a return number in the message)", () => {
    assert.equal(parcelTargets(null, [PAKET12])[0]?.origin, "customer");
  });
});

describe("needsFetch", () => {
  const now = new Date("2026-11-14T12:00:00Z");
  const ago = (min: number) => new Date(now.getTime() - min * 60_000).toISOString();
  it("keeps delivered and fresh answers, asks again after 2 h, a click after 5 min", () => {
    assert.equal(needsFetch(undefined, now, false), true);
    assert.equal(needsFetch({ state: "found", statusCode: "delivered", fetchedAt: ago(600) }, now, false), false);
    assert.equal(needsFetch({ state: "found", statusCode: "transit", fetchedAt: ago(60) }, now, false), false);
    assert.equal(needsFetch({ state: "found", statusCode: "transit", fetchedAt: ago(121) }, now, false), true);
    assert.equal(needsFetch({ state: "found", statusCode: "delivered", fetchedAt: ago(3) }, now, true), false);
    assert.equal(needsFetch({ state: "found", statusCode: "delivered", fetchedAt: ago(6) }, now, true), true);
    assert.equal(needsFetch({ state: "error", fetchedAt: ago(6) }, now, false), true);
  });
});

const body = {
  shipments: [{
    id: PAKET20, service: "parcel-de",
    status: { timestamp: "2026-11-12T10:15:00+01:00", statusCode: "delivered", status: "Zugestellt", description: "Die Sendung wurde erfolgreich zugestellt.", location: { address: { addressLocality: "Berlin", countryCode: "DE" } } },
    details: { proofOfDelivery: { timestamp: "2026-11-12T10:15:00+01:00" } },
    events: [
      { timestamp: "2026-11-12T10:15:00+01:00", statusCode: "delivered", status: "Zugestellt" },
      { timestamp: "2026-11-11T18:00:00+01:00", statusCode: "transit", status: "Im Paketzentrum bearbeitet" },
    ],
  }],
};

describe("mapDhlResponse", () => {
  it("reads status, delivery time, place and history", () => {
    const r = mapDhlResponse(PAKET20, body, "2026-11-14T12:00:00.000Z");
    assert.equal(r.state, "found");
    assert.equal(r.statusCode, "delivered");
    assert.equal(r.deliveredAt, "2026-11-12T10:15:00+01:00");
    assert.equal(r.location, "Berlin, DE");
    assert.equal(r.events.length, 2);
    assert.deepEqual(carrierChip(r), { label: "zugestellt", tone: "good" });
  });
  it("marks a parcel that went back to the sender", () => {
    const back = structuredClone(body) as typeof body & { shipments: Array<{ details: Record<string, unknown> }> };
    back.shipments[0]!.details.returnFlag = true;
    assert.equal(carrierChip(mapDhlResponse(PAKET20, back, "x")).label, "zurück beim Absender");
  });
  it("an empty list is 'not found', an unknown code stays unknown", () => {
    assert.equal(mapDhlResponse(PAKET20, { shipments: [] }, "x").state, "not_found");
    assert.equal(mapDhlResponse(PAKET20, { shipments: [{ status: { statusCode: "lost-in-space" } }] }, "x").statusCode, "unknown");
  });
});

describe("DhlTrackingClient", () => {
  it("only talks to DHL's official host and checks the key format", () => {
    assert.throws(() => new DhlTrackingClient({ apiKey: "short", allowTestEndpoints: false }), /Format/);
    assert.throws(() => new DhlTrackingClient({ apiKey: "a".repeat(32), apiUrl: "https://evil.example/track/shipments", allowTestEndpoints: false }), /Nicht erlaubter Endpunkt/);
    assert.doesNotThrow(() => new DhlTrackingClient({ apiKey: "a".repeat(32), allowTestEndpoints: false }));
  });
  it("sends the key as header, the postal code only when valid, and treats 404 as an answer", async () => {
    const seen: string[] = [];
    const fetchImpl = (async (url: URL, init: RequestInit) => {
      seen.push(`${url.toString()} ${(init.headers as Record<string, string>)["DHL-API-Key"]}`);
      return new Response(JSON.stringify({ status: 404, title: "No result found" }), { status: 404 });
    }) as unknown as typeof fetch;
    const client = new DhlTrackingClient({ apiKey: "k".repeat(32), allowTestEndpoints: false, fetchImpl });
    assert.equal((await client.track(PAKET12, { postalCode: "10 115" })).state, "not_found");
    await client.track(PAKET12, { postalCode: "<script>" });
    assert.match(seen[0]!, /^https:\/\/api-eu\.dhl\.com\/track\/shipments\?trackingNumber=340434000002&language=de&recipientPostalCode=10115 k{32}$/);
    assert.ok(!seen[1]!.includes("recipientPostalCode"));
  });
});

describe("carrier facts and the draft check", () => {
  const delivered: CarrierTrackingResult = mapDhlResponse(PAKET20, body, "2026-11-14T12:00:00.000Z");
  const target = { trackingNumber: PAKET20, origin: "shipment" as const, label: "Lieferung LS-1", dhl: true };
  it("turns only real DHL answers into facts", () => {
    const facts = carrierFacts([{ target, result: delivered }, { target: { ...target, trackingNumber: PAKET12 }, result: { carrier: "dhl", trackingNumber: PAKET12, state: "not_found", events: [], fetchedAt: "x" } }]);
    assert.equal(facts.length, 1);
    assert.equal(facts[0]!.id, "carrier.1.delivered");
    assert.equal(facts[0]!.source, "DHL");
    assert.match(facts[0]!.text, /laut DHL zugestellt \(Stand 12\.11\.2026\)/);
    assert.ok(hasCarrierDelivered(facts));
  });
  it("lets a DHL delivery scan back 'zugestellt', an ERP-only order not", () => {
    const order = { provider: "weclapp" as const, id: "o1", tags: [], lines: [], invoices: [], retrievedAt: "2026-11-14T12:00:00Z", shipments: [{ id: "s1", erpStatus: "SHIPPED", statusHistory: [], items: [], parcels: [{ trackingId: PAKET20, source: "parcels" as const }] }] };
    const base = { text: "Guten Tag, Ihr Paket wurde am 12.11. zugestellt.", citedFactIds: [], order, orderStatus: "unique" as const, allowedLinkPrefixes: [] };
    assert.ok(checkDraft({ ...base, facts: [] }).some((i) => i.code === "DELIVERY_CLAIM_UNSUPPORTED"));
    assert.ok(!checkDraft({ ...base, facts: carrierFacts([{ target, result: delivered }]) }).some((i) => i.code === "DELIVERY_CLAIM_UNSUPPORTED"));
  });
});

describe("17TRACK (other parcel services)", () => {
  const entry = {
    number: "05212345678901",
    track_info: {
      latest_status: { status: "Delivered", sub_status: "Delivered_Other" },
      latest_event: { time_iso: "2026-11-20T10:15:00+01:00", description: "Zugestellt an Nachbar", location: "Köln", address: { city: "Köln", country: "DE" } },
      time_metrics: { estimated_delivery_date: { from: null, to: null } },
      tracking: { providers: [{ provider: { key: 100007, name: "DPD" }, events: [{ time_iso: "2026-11-20T10:15:00+01:00", description: "Zugestellt", sub_status: "Delivered_Other", address: { city: "Köln", country: "DE" } }, { time_iso: "2026-11-19T07:00:00+01:00", description: "Im Depot", sub_status: "InTransit_Arrival" }] }] },
    },
  };
  it("maps statuses onto DHL's codes, returns included", () => {
    assert.deepEqual(mapTrack17Status("InfoReceived"), { statusCode: "pre-transit" });
    assert.deepEqual(mapTrack17Status("OutForDelivery"), { statusCode: "transit" });
    assert.deepEqual(mapTrack17Status("AvailableForPickup"), { statusCode: "transit" });
    assert.deepEqual(mapTrack17Status("DeliveryFailure"), { statusCode: "failure" });
    assert.deepEqual(mapTrack17Status("Exception", "Exception_Returning"), { statusCode: "transit", returnFlag: true });
    assert.deepEqual(mapTrack17Status("Exception", "Exception_Returned"), { statusCode: "delivered", returnFlag: true });
    assert.deepEqual(mapTrack17Status("Expired"), { statusCode: "unknown" });
  });
  it("reads an accepted entry and cites the parcel service by name", () => {
    const r = mapTrack17Entry("05212345678901", entry, "2026-11-20T12:00:00.000Z");
    assert.equal(r.carrier, "17track");
    assert.equal(r.carrierName, "DPD");
    assert.equal(r.statusCode, "delivered");
    assert.equal(r.deliveredAt, "2026-11-20T10:15:00+01:00");
    assert.equal(r.location, "Köln, DE");
    assert.equal(r.events.length, 2);
    assert.equal(r.events[1]!.statusCode, "transit");
    assert.equal(carrierLabel(r), "DPD");
    const facts = carrierFacts([{ target: { trackingNumber: r.trackingNumber, origin: "shipment", label: "Lieferung LS-2", dhl: false }, result: r }]);
    assert.equal(facts[0]!.id, "carrier.1.delivered");
    assert.equal(facts[0]!.source, "DPD (über 17TRACK)");
    assert.match(facts[0]!.text, /laut DPD zugestellt \(Stand 20\.11\.2026\)/);
    assert.equal(mapTrack17Entry("X", { track_info: { latest_status: { status: "NotFound" } } }, "t").state, "not_found");
  });
  it("only asks again for a number 17TRACK is still fetching after the click pause", () => {
    const now = new Date("2026-11-20T12:00:00Z");
    assert.equal(needsFetch({ state: "pending", fetchedAt: "2026-11-20T11:58:00Z" }, now, false), false);
    assert.equal(needsFetch({ state: "pending", fetchedAt: "2026-11-20T11:50:00Z" }, now, false), true);
    assert.equal(carrierChip({ carrier: "17track", trackingNumber: "x", state: "pending", events: [], fetchedAt: "t" }).label, "wird beim Paketdienst abgefragt");
  });
  it("lists numbers of other parcel services only when 17TRACK is there", () => {
    const order = { shipments: [{ shipmentNumber: "LS-9", parcels: [{ trackingId: "1Z999AA10123456784", trackingUrl: "https://www.ups.com/track?tracknum=1Z999AA10123456784" }, { trackingId: PAKET20 }] }] };
    assert.deepEqual(parcelTargets(order, []).map((t) => t.trackingNumber), [PAKET20]);
    const all = parcelTargets(order, ["H1234567890123"], [], { allCarriers: true });
    assert.deepEqual(all.map((t) => [t.trackingNumber, t.dhl]), [["1Z999AA10123456784", false], [PAKET20, true], ["H1234567890123", false]]);
    assert.equal(isTrackingCandidate("ABCDEFGHIJ"), false, "a number has digits");
  });
  it("registers an unknown number once and then waits for 17TRACK", async () => {
    const calls: string[] = [];
    const answers: unknown[] = [
      { code: 0, data: { accepted: [], rejected: [{ number: "05212345678901", error: { code: -18019902, message: "not registered" } }] } },
      { code: 0, data: { accepted: [{ number: "05212345678901", carrier: 100007 }], rejected: [] } },
    ];
    const fetchImpl = (async (url: string | URL, init: RequestInit) => {
      calls.push(`${String(url)} ${(init.headers as Record<string, string>)["17token"]} ${init.body}`);
      return new Response(JSON.stringify(answers.shift()), { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;
    const client = new Track17Client({ apiKey: "t".repeat(32), allowTestEndpoints: false, fetchImpl });
    const r = await client.track("05212345678901", { postalCode: "50 667" });
    assert.equal(r.state, "pending");
    assert.match(calls[0]!, /^https:\/\/api\.17track\.net\/track\/v2\.4\/gettrackinfo t{32} \[\{"number":"05212345678901"\}\]$/);
    assert.match(calls[1]!, /\/track\/v2\.4\/register t{32} \[\{"number":"05212345678901","destination_postal_code":"50667"\}\]$/);
    assert.throws(() => new Track17Client({ apiKey: "t".repeat(32), apiUrl: "https://evil.example/track", allowTestEndpoints: false }), /Nicht erlaubter Endpunkt/);
  });
  it("reports a refused key without leaking it", async () => {
    const fetchImpl = (async () => new Response(JSON.stringify({ code: -18010002, data: { errors: [{ code: -18010002, message: "Invalid security key." }] } }), { status: 200 })) as unknown as typeof fetch;
    const r = await new Track17Client({ apiKey: "s".repeat(32), allowTestEndpoints: false, fetchImpl }).checkAccess();
    assert.equal(r.ok, false);
    assert.match(r.detail, /lehnt den Zugang ab/);
    assert.ok(!r.detail.includes("sss"));
  });
});
