import assert from "node:assert/strict";
import { after, afterEach, describe, it } from "node:test";
import { caseCarrierFacts, checkDhlConnection, checkOtherCarrier, deleteDhlConnection, getDhlSettings, saveDhlConnection, trackCaseParcels } from "../../packages/services/dhl-tracking.ts";
import { refreshOrderLink } from "../../packages/services/matching.ts";
import type { ServiceError } from "../../packages/services/context.ts";
import { many, one } from "../../packages/storage/db.ts";
import { startFakeDhl, type FakeDhl } from "../../packages/testing/fake-dhl.ts";
import { startFakeCarriers } from "../../packages/testing/fake-carriers.ts";
import { caseByThread, closeDb, createHarness, loadDemoMails, seedWorkspace, syncAndDrain, type Harness, type SeededWorkspace } from "./harness.ts";

// Synthetic key and parcel numbers in DHL formats.
const KEY = "TestDhlKey0000000000000000000001";
const P1 = "00340434000000000011";
const P2 = "340434000012";
const RETURN = "JJD000390000000000013";

let h: Harness | null = null;
let dhl: FakeDhl | null = null;
afterEach(async () => {
  await h?.close();
  await dhl?.close();
  h = null;
  dhl = null;
});
after(closeDb);

const code = (p: Promise<unknown>, expected: string) => assert.rejects(p, (e: ServiceError) => e.code === expected);

async function setup(): Promise<{ h: Harness; dhl: FakeDhl; s: SeededWorkspace; caseId: string }> {
  h = await createHarness();
  dhl = await startFakeDhl({
    apiKey: KEY,
    parcels: {
      [P1]: { statusCode: "delivered", status: "Zugestellt", description: "Die Sendung wurde erfolgreich zugestellt.", timestamp: "2026-10-16T11:02:00+02:00", city: "Leipzig", postalCode: "04109", history: [{ statusCode: "transit", status: "Im Zustellfahrzeug", timestamp: "2026-10-16T08:00:00+02:00", city: "Leipzig" }] },
      [P2]: { statusCode: "transit", status: "Im Paketzentrum bearbeitet", timestamp: "2026-10-15T22:00:00+02:00", city: "Radefeld" },
      [RETURN]: { statusCode: "transit", status: "Rücksendung unterwegs", timestamp: "2026-10-21T09:00:00+02:00", returnFlag: true },
    },
  });
  // Two DHL parcels in the first delivery of the demo order, with the recipient's postal code.
  const sh1 = h.weclapp.data.shipment.find((x) => x.id === "sh-1")!;
  sh1.parcels = [
    { id: "pc-1", trackingId: P1, trackingUrl: "https://www.dhl.de/de/privatkunden/pakete-empfangen/verfolgen.html?piececode=", shippingCarrierId: "carrier-dhl" },
    { id: "pc-2", trackingId: P2, shippingCarrierId: "carrier-dhl" },
  ];
  sh1.recipientAddress = { zipcode: "04109", countryCode: "DE" };
  const s = await seedWorkspace(h);
  loadDemoMails(h.graph);
  await syncAndDrain(h, s);
  const conv = await caseByThread(h, s, "conv-amazon-wismo");
  assert.equal(conv.order_match_status, "unique");
  return { h, dhl, s, caseId: conv.id };
}

describe("DHL-Sendungsstatus im Fall", () => {
  it("stores the key encrypted, shows it masked and replaces it only with a new key", async () => {
    const { h, dhl, s } = await setup();
    await code(saveDhlConnection(h.ctx, s.agent, { apiKey: KEY, apiUrl: dhl.url }), "FORBIDDEN");
    await code(saveDhlConnection(h.ctx, s.owner, { apiKey: "zu kurz", apiUrl: dhl.url }), "INVALID");
    await code(saveDhlConnection(h.ctx, s.owner, { apiKey: KEY, apiUrl: "https://evil.example/track" }), "INVALID");
    await saveDhlConnection(h.ctx, s.owner, { apiKey: "WrongKey00000000000000000000000x", apiUrl: dhl.url });
    const view = await getDhlSettings(h.ctx, s.viewer);
    assert.ok(view.configured && view.keyHint === "••••000x");
    assert.ok(!JSON.stringify(view).includes("WrongKey"), "the key is never returned");
    const stored = await one<{ ciphertext: Buffer }>(h.ctx.db, "SELECT s.ciphertext FROM secrets s JOIN dhl_tracking_connections d ON d.secret_id = s.id");
    assert.ok(!stored!.ciphertext.toString("utf8").includes("WrongKey"), "encrypted at rest");

    const bad = await checkDhlConnection(h.ctx, s.owner);
    assert.equal(bad.ok, false);
    assert.match(bad.detail, /lehnt den API-Key ab/);
    await saveDhlConnection(h.ctx, s.owner, { apiKey: KEY, apiUrl: dhl.url });
    assert.equal((await many(h.ctx.db, "SELECT 1 FROM secrets WHERE purpose = 'dhl_tracking'")).length, 1, "the old key is deleted");
    assert.equal((await checkDhlConnection(h.ctx, s.owner)).ok, true);
    assert.equal((await getDhlSettings(h.ctx, s.owner) as { status: string }).status, "ok");

    await deleteDhlConnection(h.ctx, s.owner);
    assert.equal((await getDhlSettings(h.ctx, s.owner)).configured, false);
    assert.equal((await many(h.ctx.db, "SELECT 1 FROM secrets WHERE purpose = 'dhl_tracking'")).length, 0);
  });

  it("shows the parcels without a key and asks DHL nothing", async () => {
    const { h, dhl, s, caseId } = await setup();
    const r = await trackCaseParcels(h.ctx, s.agent, caseId);
    assert.equal(r.connected, false);
    assert.deepEqual(r.parcels.map((p) => p.target.trackingNumber), [P1, P2]);
    assert.equal(dhl.requests.length, 0);
  });

  it("reads each parcel once, keeps the answer, and backs 'zugestellt' in drafts with DHL's scan", async () => {
    const { h, dhl, s, caseId } = await setup();
    await saveDhlConnection(h.ctx, s.owner, { apiKey: KEY, apiUrl: dhl.url });
    // The customer also wrote a return parcel number.
    await h.ctx.db.query("UPDATE conversations SET order_references = order_references || $3::jsonb WHERE workspace_id = $1 AND id = $2", [s.workspaceId, caseId, JSON.stringify([{ value: RETURN, kind: "tracking_number", foundIn: "body" }])]);

    const r = await trackCaseParcels(h.ctx, s.viewer, caseId);
    assert.equal(r.connected, true);
    const by = new Map(r.parcels.map((p) => [p.target.trackingNumber, p]));
    assert.equal(by.get(P1)!.result!.statusCode, "delivered");
    assert.equal(by.get(P1)!.result!.location, "Leipzig, DE", "postal code from weclapp unlocks details");
    assert.equal(by.get(P2)!.result!.statusCode, "transit");
    assert.equal(by.get(RETURN)!.target.origin, "customer");
    assert.equal(by.get(RETURN)!.result!.returnFlag, true);
    assert.equal(dhl.requests.find((q) => q.trackingNumber === P1)!.postalCode, "04109");
    assert.equal(dhl.requests.length, 3);

    // Opening the case again within 2 h asks nothing; a click asks again only after 5 minutes.
    await trackCaseParcels(h.ctx, s.agent, caseId);
    await trackCaseParcels(h.ctx, s.agent, caseId, { force: true });
    assert.equal(dhl.requests.length, 3);

    // Another workspace never sees these answers.
    const other = await seedWorkspace(h, "Anderer Händler");
    await code(trackCaseParcels(h.ctx, other.agent, caseId), "NOT_FOUND");
    assert.equal((await many(h.ctx.db, "SELECT 1 FROM parcel_tracking WHERE workspace_id = $1", [other.workspaceId])).length, 0);

    const facts = await caseCarrierFacts(h.ctx.db, s.workspaceId, caseId);
    assert.deepEqual(facts.map((f) => f.id), ["carrier.1.delivered", "carrier.2.transit", "carrier.3.transit"]);
    assert.ok(facts.every((f) => f.source === "DHL"));
    assert.ok(!facts.some((f) => f.text.includes("04109")), "no postal code in AI facts");
  });

  it("stops at DHL's daily limit, and keeps earlier answers when a call fails", async () => {
    const { h, dhl, s, caseId } = await setup();
    await saveDhlConnection(h.ctx, s.owner, { apiKey: KEY, apiUrl: dhl.url });
    dhl.limit.remaining = 1;
    const r = await trackCaseParcels(h.ctx, s.agent, caseId);
    assert.equal(r.limited, true);
    assert.equal(r.parcels[0]!.result!.statusCode, "delivered");
    assert.equal(r.parcels[1]!.result, undefined, "the rest waits for the next round");

    // Later: the second parcel is due; DHL rejects the key → error shown, connection marked.
    dhl.limit.remaining = Infinity;
    await h.ctx.db.query("UPDATE parcel_tracking SET fetched_at = now() - interval '3 hours', result = jsonb_set(result, '{fetchedAt}', to_jsonb((now() - interval '3 hours')::text)) WHERE workspace_id = $1", [s.workspaceId]);
    await h.ctx.db.query("UPDATE parcel_tracking SET status_code = 'transit', result = jsonb_set(result, '{statusCode}', '\"transit\"') WHERE workspace_id = $1 AND tracking_number = $2", [s.workspaceId, P1]);
    await saveDhlConnection(h.ctx, s.owner, { apiKey: "WrongKey00000000000000000000000x", apiUrl: dhl.url });
    const failed = await trackCaseParcels(h.ctx, s.agent, caseId);
    const p1 = failed.parcels.find((p) => p.target.trackingNumber === P1)!.result!;
    assert.equal(p1.state, "found", "the last real answer stays visible");
    assert.match(p1.error ?? "", /lehnt den API-Key ab/);
    assert.equal(failed.parcels.find((p) => p.target.trackingNumber === P2)!.result!.state, "error");
    assert.equal((await getDhlSettings(h.ctx, s.owner) as { status: string }).status, "error");
  });

  it("re-reads the order from weclapp and then tracks a parcel added later", async () => {
    const { h, dhl, s, caseId } = await setup();
    await saveDhlConnection(h.ctx, s.owner, { apiKey: KEY, apiUrl: dhl.url });
    h.weclapp.data.shipment.find((x) => x.id === "sh-2")!.parcels = [{ id: "pc-9", trackingId: RETURN }];
    await refreshOrderLink(h.ctx, s.agent, caseId);
    const r = await trackCaseParcels(h.ctx, s.agent, caseId);
    assert.deepEqual(r.parcels.map((p) => p.target.label), ["Lieferung LS-5001, Paket 1", "Lieferung LS-5001, Paket 2", "Lieferung LS-5002"]);
  });

  it("uses the installation's key without storing or showing it, and goes back to an own key", async () => {
    const { h, dhl, s, caseId } = await setup();
    const cfg = h.ctx.config as { DHL_API_KEY?: string };
    try {
      assert.deepEqual(await getDhlSettings(h.ctx, s.owner), { configured: false, operatorKey: false, carriers: [] });
      await code(saveDhlConnection(h.ctx, s.owner, { useOperatorKey: true, apiUrl: dhl.url }), "INVALID");
      cfg.DHL_API_KEY = KEY;
      (h.ctx.config as { DHL_TRACKING_API_URL?: string }).DHL_TRACKING_API_URL = dhl.url;
      assert.deepEqual(await getDhlSettings(h.ctx, s.owner), { configured: false, operatorKey: true, carriers: [] });
      // Nothing to switch on: the installation's key works right away, without a stored row.
      const direct = await trackCaseParcels(h.ctx, s.agent, caseId);
      assert.equal(direct.connected, true);
      assert.equal(direct.parcels[0]!.result!.statusCode, "delivered");
      assert.equal((await many(h.ctx.db, "SELECT 1 FROM dhl_tracking_connections")).length, 0);
      assert.equal((await checkDhlConnection(h.ctx, s.owner)).ok, true, "the owner can test it without a row");
      await h.ctx.db.query("DELETE FROM parcel_tracking");
      await code(saveDhlConnection(h.ctx, s.agent, { useOperatorKey: true, apiUrl: dhl.url }), "FORBIDDEN");

      // From an own key to the installation's: the own one is deleted.
      await saveDhlConnection(h.ctx, s.owner, { apiKey: "WrongKey00000000000000000000000x", apiUrl: dhl.url });
      await saveDhlConnection(h.ctx, s.owner, { useOperatorKey: true, apiUrl: dhl.url });
      assert.equal((await many(h.ctx.db, "SELECT 1 FROM secrets WHERE purpose = 'dhl_tracking'")).length, 0);
      const row = await one(h.ctx.db, "SELECT * FROM dhl_tracking_connections WHERE workspace_id = $1", [s.workspaceId]);
      const audits = await many(h.ctx.db, "SELECT * FROM audit_events WHERE workspace_id = $1", [s.workspaceId]);
      for (const x of [row, audits, await getDhlSettings(h.ctx, s.owner)]) assert.ok(!JSON.stringify(x).includes(KEY), "nothing of the key is stored or shown");
      assert.equal((await checkDhlConnection(h.ctx, s.owner)).ok, true);
      const r = await trackCaseParcels(h.ctx, s.agent, caseId);
      assert.equal(r.parcels[0]!.result!.statusCode, "delivered");

      // Another workspace needs no setting either.
      const other = await seedWorkspace(h, "Anderer Händler");
      assert.equal((await getDhlSettings(h.ctx, other.owner)).configured, false);
      assert.equal((await getDhlSettings(h.ctx, other.owner)).operatorKey, true);

      cfg.DHL_API_KEY = "WrongKey00000000000000000000000x";
      const refused = await checkDhlConnection(h.ctx, s.owner);
      assert.equal(refused.ok, false);
      assert.match(refused.detail, /Betreiber fragen/);

      await h.ctx.db.query("DELETE FROM parcel_tracking WHERE workspace_id = $1 AND tracking_number = $2", [s.workspaceId, P2]);
      const failed = await trackCaseParcels(h.ctx, s.agent, caseId);
      assert.match(failed.parcels[1]!.result!.error ?? "", /Betreiber fragen/);
      assert.equal((await getDhlSettings(h.ctx, s.owner) as { status: string }).status, "error");

      // Key taken away: answers stay, no call, the settings say why.
      cfg.DHL_API_KEY = undefined;
      const calls = dhl.requests.length;
      const gone = await trackCaseParcels(h.ctx, s.agent, caseId, { force: true });
      assert.equal(gone.connected, false);
      assert.equal(gone.parcels[0]!.result!.statusCode, "delivered");
      assert.equal(dhl.requests.length, calls);
      const view = await getDhlSettings(h.ctx, s.owner);
      assert.ok(view.configured && view.status === "error" && /DHL_API_KEY/.test(view.lastError ?? ""));

      await saveDhlConnection(h.ctx, s.owner, { apiKey: KEY, apiUrl: dhl.url });
      assert.equal((await checkDhlConnection(h.ctx, s.owner)).ok, true);
      cfg.DHL_API_KEY = KEY;
      await saveDhlConnection(h.ctx, s.owner, { useOperatorKey: true, apiUrl: dhl.url });
      await deleteDhlConnection(h.ctx, s.owner);
      assert.equal((await getDhlSettings(h.ctx, s.owner)).configured, false);
    } finally {
      cfg.DHL_API_KEY = undefined;
      (h.ctx.config as { DHL_TRACKING_API_URL?: string }).DHL_TRACKING_API_URL = undefined;
    }
  });
});

describe("Sendungsverfolgung bei UPS und GLS (direkt)", () => {
  const UPS = "1Z999AA10123456784";
  const GLS = "36301917596";
  const DPD = "05212345678901";
  it("asks DHL, UPS and GLS directly with the installation's apps only; DPD is not asked", async () => {
    const { h, dhl, s, caseId } = await setup();
    const carriers = await startFakeCarriers({
      ups: { clientId: "ups-test-id", clientSecret: "ups-test-secret", parcels: { [UPS]: { type: "I", description: "Abfahrt aus dem Paketzentrum", date: "20261017", time: "050000", city: "Neuss" } } },
      gls: { clientId: "gls-test-id", clientSecret: "gls-test-secret", parcels: { [GLS]: { status: "DELIVERED", description: "Zugestellt.", at: "2026-10-17T10:15:00+0200", city: "Köln" } } },
    });
    const cfg = h.ctx.config as { DHL_API_KEY?: string; DHL_TRACKING_API_URL?: string; UPS_CLIENT_ID?: string; UPS_CLIENT_SECRET?: string; UPS_API_URL?: string; GLS_CLIENT_ID?: string; GLS_CLIENT_SECRET?: string; GLS_API_URL?: string };
    try {
      // More parcels: one GLS (tracking address), one DPD; the customer names a UPS number.
      const sh = h.weclapp.data.shipment.find((x) => x.id === "sh-1")!;
      sh.parcels = [...(sh.parcels as unknown as object[]),
        { id: "pc-3", trackingId: GLS, trackingUrl: `https://gls-group.eu/DE/de/paketverfolgung?match=${GLS}` },
        { id: "pc-4", trackingId: DPD, trackingUrl: `https://tracking.dpd.de/status/de_DE/parcel/${DPD}` }];
      await refreshOrderLink(h.ctx, s.owner, caseId);
      await h.ctx.db.query("UPDATE conversations SET order_references = order_references || $3::jsonb WHERE workspace_id = $1 AND id = $2", [s.workspaceId, caseId, JSON.stringify([{ kind: "tracking_number", value: UPS }])]);

      // Without UPS and GLS access only the DHL numbers show up.
      cfg.DHL_API_KEY = KEY;
      cfg.DHL_TRACKING_API_URL = dhl.url;
      assert.deepEqual((await trackCaseParcels(h.ctx, s.agent, caseId)).parcels.map((p) => p.target.trackingNumber), [P1, P2]);

      Object.assign(cfg, { UPS_CLIENT_ID: "ups-test-id", UPS_CLIENT_SECRET: "ups-test-secret", UPS_API_URL: `${carriers.url}/ups`, GLS_CLIENT_ID: "gls-test-id", GLS_CLIENT_SECRET: "gls-test-secret", GLS_API_URL: `${carriers.url}/gls` });
      const settings = await getDhlSettings(h.ctx, s.viewer);
      assert.deepEqual(settings.carriers, ["ups", "gls"]);
      assert.ok(!/test-secret|test-id/.test(JSON.stringify(settings)), "the apps are never shown");

      const first = await trackCaseParcels(h.ctx, s.agent, caseId);
      assert.deepEqual(first.parcels.map((p) => [p.target.trackingNumber, p.result?.carrier, p.result?.state, p.result?.statusCode]), [[P1, "dhl", "found", "delivered"], [P2, "dhl", "found", "transit"], [GLS, "gls", "found", "delivered"], [UPS, "ups", "found", "transit"]]);
      assert.ok(!dhl.requests.some((r) => r.trackingNumber === GLS || r.trackingNumber === UPS || r.trackingNumber === DPD), "other carriers' numbers never go to DHL");
      assert.ok(!carriers.requests.some((r) => r.path.includes(DPD)), "DPD is asked nowhere");
      assert.equal(carriers.tokens, 2, "one token per carrier");

      // Opening again right away asks nobody.
      const calls = carriers.requests.length;
      await trackCaseParcels(h.ctx, s.agent, caseId);
      assert.equal(carriers.requests.length, calls);

      // Drafts may cite the GLS scan; the check works for the owner only.
      const facts = await caseCarrierFacts(h.ctx.db, s.workspaceId, caseId);
      assert.ok(facts.some((f) => /laut GLS zugestellt/.test(f.text) && f.source === "GLS"));
      assert.ok(facts.some((f) => /laut UPS unterwegs/.test(f.text) && f.source === "UPS"));
      assert.equal((await checkOtherCarrier(h.ctx, s.owner, "ups")).ok, true);
      await code(checkOtherCarrier(h.ctx, s.agent, "gls"), "FORBIDDEN");

      // A refused GLS app names the operator and does not leak the secret.
      cfg.GLS_CLIENT_SECRET = "wrong-secret";
      const check = await checkOtherCarrier(h.ctx, s.owner, "gls");
      assert.equal(check.ok, false);
      assert.match(check.detail, /GLS lehnt den Zugang dieser Installation ab/);
    } finally {
      for (const k of ["DHL_API_KEY", "DHL_TRACKING_API_URL", "UPS_CLIENT_ID", "UPS_CLIENT_SECRET", "UPS_API_URL", "GLS_CLIENT_ID", "GLS_CLIENT_SECRET", "GLS_API_URL"] as const) cfg[k] = undefined;
      await carriers.close();
    }
  });

  it("tries GLS for a 12-digit number DHL does not know", async () => {
    const { h, dhl, s, caseId } = await setup();
    const NUM = "123456789012";
    const carriers = await startFakeCarriers({ gls: { clientId: "gls-id-2", clientSecret: "gls-secret-2", parcels: { [NUM]: { status: "INTRANSIT", description: "Im Paketzentrum.", at: "2026-10-17T08:00:00+0200" } } } });
    const cfg = h.ctx.config as unknown as Record<string, string | undefined>;
    try {
      Object.assign(cfg, { DHL_API_KEY: KEY, DHL_TRACKING_API_URL: dhl.url, GLS_CLIENT_ID: "gls-id-2", GLS_CLIENT_SECRET: "gls-secret-2", GLS_API_URL: `${carriers.url}/gls` });
      await h.ctx.db.query("UPDATE conversations SET order_references = order_references || $3::jsonb WHERE workspace_id = $1 AND id = $2", [s.workspaceId, caseId, JSON.stringify([{ kind: "tracking_number", value: NUM }])]);
      const r = (await trackCaseParcels(h.ctx, s.agent, caseId)).parcels.find((p) => p.target.trackingNumber === NUM)!;
      assert.equal(r.target.carrier, "dhl");
      assert.deepEqual([r.result?.carrier, r.result?.statusCode], ["gls", "transit"]);
      assert.ok(dhl.requests.some((x) => x.trackingNumber === NUM), "DHL first");
    } finally {
      for (const k of ["DHL_API_KEY", "DHL_TRACKING_API_URL", "GLS_CLIENT_ID", "GLS_CLIENT_SECRET", "GLS_API_URL"]) cfg[k] = undefined;
      await carriers.close();
    }
  });
});
