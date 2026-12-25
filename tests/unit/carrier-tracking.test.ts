import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { carrierChip, carrierFacts, guessCarrier, hasCarrierDelivered, isDhlCandidate, mayBeGls, needsFetch, parcelTargets, type CarrierTrackingResult } from "../../packages/core/carrier-tracking.ts";
import { GlsTrackingClient, mapGlsParcel, mapGlsStatus } from "../../packages/connectors/gls/tracking.ts";
import { mapUpsResponse, mapUpsStatus, UpsTrackingClient } from "../../packages/connectors/ups/tracking.ts";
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
  const target = { trackingNumber: PAKET20, origin: "shipment" as const, label: "Lieferung LS-1", carrier: "dhl" as const };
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

describe("UPS and GLS (asked directly)", () => {
  const ups = {
    trackResponse: { shipment: [{ inquiryNumber: "1Z999AA10123456784", package: [{
      trackingNumber: "1Z999AA10123456784",
      currentStatus: { type: "D", code: "KB", description: "Zugestellt", simplifiedTextDescription: "Zugestellt" },
      deliveryDate: [{ type: "DEL", date: "20261120" }],
      service: { description: "UPS Standard" },
      activity: [
        { date: "20261120", time: "101500", status: { type: "D", code: "KB", description: "Zugestellt" }, location: { address: { city: "Köln", countryCode: "DE" } } },
        { date: "20261119", time: "180000", status: { type: "I", code: "DP", description: "Abfahrt" }, location: { address: { city: "Neuss", countryCode: "DE" } } },
      ],
    }] }] },
  };
  it("maps UPS statuses onto DHL's codes, returns included", () => {
    assert.deepEqual(mapUpsStatus("M"), { statusCode: "pre-transit" });
    assert.deepEqual(mapUpsStatus("I"), { statusCode: "transit" });
    assert.deepEqual(mapUpsStatus("O"), { statusCode: "transit" });
    assert.deepEqual(mapUpsStatus("X"), { statusCode: "failure" });
    assert.deepEqual(mapUpsStatus("RS"), { statusCode: "delivered", returnFlag: true });
  });
  it("reads a UPS answer and cites UPS as source", () => {
    const r = mapUpsResponse("1Z999AA10123456784", ups, "2026-11-20T12:00:00.000Z");
    assert.equal(r.carrier, "ups");
    assert.equal(r.statusCode, "delivered");
    assert.equal(r.deliveredAt, "2026-11-20");
    assert.equal(r.statusAt, "2026-11-20T10:15:00");
    assert.equal(r.location, "Köln, DE");
    assert.equal(r.events[1]!.statusCode, "transit");
    const facts = carrierFacts([{ target: { trackingNumber: r.trackingNumber, origin: "shipment", label: "Lieferung LS-2", carrier: "ups" }, result: r }]);
    assert.equal(facts[0]!.id, "carrier.1.delivered");
    assert.equal(facts[0]!.source, "UPS");
    assert.match(facts[0]!.text, /laut UPS zugestellt \(Stand 20\.11\.2026\)/);
    assert.equal(carrierChip({ carrier: "ups", trackingNumber: "x", state: "not_found", events: [], fetchedAt: "t" }).label, "bei UPS nicht gefunden");
  });
  it("reads a GLS parcel, also 'zugestellt im Paketshop', and errors as not found", () => {
    const r = mapGlsParcel("36301917596", { requested: "36301917596", status: "DELIVEREDPS", statusDateTime: "2026-11-20T15:24:57+0100", events: [
      { city: "Berlin", country: "DE", description: "Im Paketshop zugestellt.", eventDateTime: "2026-11-20T15:24:57+0100" },
      { city: "", country: "DE", description: "Daten an GLS übermittelt.", eventDateTime: "2026-11-18T09:30:00+0100" },
    ] }, "2026-11-20T16:00:00.000Z");
    assert.equal(r.carrier, "gls");
    assert.equal(r.statusCode, "delivered");
    assert.equal(r.deliveredAt, "2026-11-20T15:24:57+01:00");
    assert.equal(r.location, "Berlin, DE");
    assert.equal(r.description, "Im Paketshop zugestellt.");
    assert.equal(mapGlsStatus("PREADVICE"), "pre-transit");
    assert.equal(mapGlsStatus("NOTDELIVERED"), "failure");
    assert.equal(mapGlsParcel("X", { requested: "X", errorCode: "E_404_01" }, "t").state, "not_found");
  });
  it("picks the carrier from the tracking address, then from the number", () => {
    assert.equal(guessCarrier("1Z999AA10123456784"), "ups");
    assert.equal(guessCarrier("36301917596", "https://gls-group.eu/track/36301917596"), "gls");
    assert.equal(guessCarrier("01234567890123", "https://tracking.dpd.de/parcelstatus?query=01234567890123"), null, "DPD is not asked");
    assert.equal(guessCarrier(PAKET20), "dhl");
    assert.equal(guessCarrier("ABCDEFGHIJ"), null);
  });
  it("lists UPS and GLS numbers only when the installation has their access", () => {
    const order = { shipments: [{ shipmentNumber: "LS-9", parcels: [{ trackingId: "1Z999AA10123456784", trackingUrl: "https://www.ups.com/track?tracknum=1Z999AA10123456784" }, { trackingId: PAKET20 }, { trackingId: "36301917596", trackingUrl: "https://gls-pakete.de/x" }] }] };
    assert.deepEqual(parcelTargets(order, []).map((t) => t.trackingNumber), [PAKET20]);
    const all = parcelTargets(order, ["H1234567890123"], [], { carriers: ["ups", "gls"] });
    assert.deepEqual(all.map((t) => [t.trackingNumber, t.carrier]), [["1Z999AA10123456784", "ups"], [PAKET20, "dhl"], ["36301917596", "gls"]]);
    assert.equal(mayBeGls({ trackingNumber: PAKET12, origin: "shipment", label: "x", carrier: "dhl" }), true, "12 digits may be GLS");
    assert.equal(mayBeGls({ trackingNumber: PAKET20, origin: "shipment", label: "x", carrier: "dhl" }), false);
  });
  it("UPS: token once by client credentials, then the details call with bearer and transId; only official hosts", async () => {
    const calls: Array<{ url: string; headers: Record<string, string>; body?: unknown }> = [];
    const answers: unknown[] = [{ access_token: "tok-1", expires_in: "14399" }, ups, { trackResponse: { shipment: [{ warnings: [{ code: "TW0001", message: "Tracking Information Not Found" }] }] } }];
    const fetchImpl = (async (url: string | URL, init: RequestInit) => {
      calls.push({ url: String(url), headers: init.headers as Record<string, string>, body: init.body });
      return new Response(JSON.stringify(answers.shift()), { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;
    const client = new UpsTrackingClient({ clientId: "ups-unit-id", clientSecret: "geheim", allowTestEndpoints: false, fetchImpl });
    assert.equal((await client.track("1Z999AA10123456784")).statusCode, "delivered");
    assert.equal((await client.track("1Z999AA10123456785")).state, "not_found");
    assert.equal(calls.length, 3, "token reused");
    assert.equal(calls[0]!.url, "https://onlinetools.ups.com/security/v1/oauth/token");
    assert.equal(calls[0]!.headers.Authorization, `Basic ${Buffer.from("ups-unit-id:geheim").toString("base64")}`);
    assert.equal(calls[0]!.body, "grant_type=client_credentials");
    assert.match(calls[1]!.url, /^https:\/\/onlinetools\.ups\.com\/api\/track\/v1\/details\/1Z999AA10123456784\?locale=de_DE&returnSignature=false$/);
    assert.equal(calls[1]!.headers.Authorization, "Bearer tok-1");
    assert.match(calls[1]!.headers.transId!, /^[0-9a-f]{32}$/);
    assert.throws(() => new UpsTrackingClient({ clientId: "a", clientSecret: "b", apiUrl: "https://evil.example", allowTestEndpoints: false }), /Nicht erlaubter Endpunkt/);
  });
  it("GLS: a refused client is reported without the secret", async () => {
    const fetchImpl = (async () => new Response(JSON.stringify({ error: "invalid_client" }), { status: 401 })) as unknown as typeof fetch;
    const r = await new GlsTrackingClient({ clientId: "gls-unit-id", clientSecret: "supergeheim", allowTestEndpoints: false, fetchImpl }).checkAccess();
    assert.equal(r.ok, false);
    assert.match(r.detail, /GLS lehnt die Zugangsdaten ab/);
    assert.doesNotMatch(r.detail, /supergeheim/);
  });
});
