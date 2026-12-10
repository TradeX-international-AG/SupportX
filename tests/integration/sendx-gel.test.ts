import assert from "node:assert/strict";
import { after, afterEach, describe, it } from "node:test";
import { resetPlentyCaches } from "../../packages/connectors/plentymarkets/adapter.ts";
import { deleteErpConnection, upsertPlentyConnection } from "../../packages/services/connections.ts";
import type { ServiceError } from "../../packages/services/context.ts";
import {
  checkSendxGel, createSendxLabel, getSendxSettings, previewSendxMail, reconcileSendxShipment, removeSendxGel, saveSendxGel, saveSendxSettings, sendSendxMail, sendxLabelPdf, sendxOverview,
} from "../../packages/services/sendx.ts";
import { many, one } from "../../packages/storage/db.ts";
import { startFakeGel, type FakeGel } from "../../packages/testing/fake-gel.ts";
import { startFakePlenty, type FakePlenty } from "../../packages/testing/fake-marketplaces.ts";
import { startFakeResend, type FakeResend } from "../../packages/testing/fake-resend.ts";
import { closeDb, createHarness, seedWorkspace, type Harness, type SeededWorkspace } from "./harness.ts";

/**
 * SendX with GEL Express direct, against local test doubles only (plentymarkets,
 * GEL Import API, Resend). Proves the flow and its guards, not the live GEL system.
 */

let h: Harness | null = null;
let plenty: FakePlenty | null = null;
let gel: FakeGel | null = null;
let resend: FakeResend | null = null;
afterEach(async () => {
  await h?.close();
  await plenty?.close();
  await gel?.close();
  await resend?.close();
  h = null;
  plenty = null;
  gel = null;
  resend = null;
  resetPlentyCaches();
});
after(() => closeDb());

const creds = { username: "sendx-rest", password: "plenty-geheim-0815" };
const GEL = { apiKey: "0123456789abcdef0123456789abcdef", depot: "99", customerNo: "89" };
const RESEND_KEY = "re_test_sendx_key_123456";
const AMAZON = "302-4417785-6630712";
const SENDER = { name1: "Lager Süd", name2: "Versand", street: "Werkstraße 1", postalCode: "76189", city: "Karlsruhe", countryCode: "DE" };

async function setup(): Promise<{ s: SeededWorkspace }> {
  h = await createHarness();
  const s = await seedWorkspace(h);
  plenty = await startFakePlenty(creds);
  gel = await startFakeGel(GEL);
  resend = await startFakeResend({ apiKey: RESEND_KEY });
  plenty.variations.set("7001", { id: 7001, itemId: 900, weightG: 17000, stock: [] });
  plenty.shipping.presets.push({ id: 6, backendName: "GEL Express" });
  plenty.shipping.packageTypes.push({ id: 3, name: "Karton groß" });
  plenty.orders.set("2541876", {
    id: 2541876, typeId: 1, statusId: 5.1, referrerId: 4.01,
    properties: [{ typeId: 7, value: AMAZON }, { typeId: 2, value: "14" }],
    orderItems: [{ id: 1, typeId: 1, itemVariationId: 7001, quantity: 1, orderItemName: "Dachbox 320 L schwarz matt" }],
    addresses: [{ id: 31, name2: "Jana", name3: "Becker", address1: "Lindenweg", address2: "12", postalCode: "29410", town: "Salzwedel", countryId: 1 }],
    addressRelations: [{ typeId: 2, addressId: 31 }],
  });
  await deleteErpConnection(h.ctx, s.owner);
  await upsertPlentyConnection(h.ctx, s.owner, { baseUrl: plenty.baseUrl, ...creds });
  await saveSendxSettings(h.ctx, s.owner, {
    resendApiKey: RESEND_KEY, resendApiUrl: resend.url, fromAddress: "versand@haendler.example.invalid", fromName: "Lager Team", partnerName: "Logistik",
    recipients: "versand@logistik.example.invalid", packageTypeId: "3", statusAfter: "5.3", labelsEnabled: true, mailEnabled: true,
  });
  await saveSendxGel(h.ctx, s.owner, { ...GEL, apiUrl: gel.url, sender: SENDER, service: "O", profileId: "6", profileName: "GEL Express", defaultCarrier: "gel" });
  return { s };
}

const code = (c: string) => (e: ServiceError) => e.code === c;
const fns = () => gel!.calls.map((c) => c.fn);

describe("SendX: GEL Express direct (test doubles)", () => {
  it("creates the GEL label, releases it, writes the number to plenty and mails it once", async () => {
    const { s } = await setup();
    const ctx = h!.ctx;
    const settings = await getSendxSettings(ctx, s.agent);
    assert.equal(settings.gelAccess, true);
    assert.equal(settings.defaultCarrier, "gel");
    assert.equal(JSON.stringify(settings).includes(GEL.apiKey), false, "the key never leaves the server");
    assert.equal(JSON.stringify(settings).includes(`"${GEL.customerNo}"`), false, "nor the customer number");

    const label = await createSendxLabel(ctx, s.agent, { externalOrderId: AMAZON, erpOrderId: "2541876", weightKg: "17,2" });
    assert.equal(label.state, "done", label.error ?? "");
    assert.equal(label.carrier, "gel");
    assert.match(label.packageNumber ?? "", /^\d{10}$/);
    assert.equal(label.gelReleased, true);
    assert.equal(label.writebackError, null);
    assert.equal(label.statusSet, true);
    assert.deepEqual(fns(), ["create", "export"]);

    const create = gel!.calls[0]!.params;
    assert.equal(create.key, "***");
    assert.equal(create.cname1, "Jana Becker");
    assert.equal(create.cstreet, "Lindenweg 12");
    assert.equal(create.ccountry, "D");
    assert.equal(create.scountry, "D");
    assert.equal(create.srv, "O");
    assert.equal(create.export, "n", "released only after the label is stored");
    assert.match(create.sreference ?? "", /^SendX 302-4417785-6630712 [0-9a-f]{8}$/);
    assert.deepEqual(gel!.byReference.get(create.sreference!)?.colli, ["|18||||Dachbox 320 L schwarz matt"], "whole kg, rounded up");
    assert.equal(gel!.byReference.get(create.sreference!)?.status, "READY");

    // plenty: GEL profile set, the GEL number as a package, status; never register_shipment.
    assert.equal(plenty!.shipping.registerCalls, 0);
    assert.ok(plenty!.shipping.writes.some((w) => w.includes('"typeId":2,"value":"6"')));
    assert.deepEqual(plenty!.shipping.packages.get("2541876")?.map((p) => p.packageNumber), [label.packageNumber]);
    assert.ok(plenty!.shipping.writes.some((w) => w.includes('"statusId":5.3')));

    const pdf = await sendxLabelPdf(ctx, s.agent, label.id);
    assert.match(pdf.name, /^GEL-Label-\d{10}\.pdf$/);
    const preview = await previewSendxMail(ctx, s.agent, label.id);
    assert.match(preview.subject, /GEL-Label \d{10}/);
    assert.equal((await sendSendxMail(ctx, s.agent, label.id, { confirm: true })).state, "sent");
    assert.equal(resend!.sent[0]!.attachments[0]!.filename, pdf.name);

    await assert.rejects(createSendxLabel(ctx, s.agent, { externalOrderId: AMAZON, erpOrderId: "2541876", weightKg: 17 }), code("LABEL_EXISTS"));
    assert.equal(fns().filter((f) => f === "create").length, 1);
  });

  it("an unclear create is settled with modify on the same reference, never created twice", async () => {
    const { s } = await setup();
    const ctx = h!.ctx;
    gel!.failAfterCreate = true;
    const label = await createSendxLabel(ctx, s.agent, { externalOrderId: AMAZON, erpOrderId: "2541876", weightKg: 17 });
    assert.equal(label.state, "uncertain");
    assert.match(label.error ?? "", /Bei GEL prüfen/);
    await assert.rejects(createSendxLabel(ctx, s.agent, { externalOrderId: AMAZON, erpOrderId: "2541876", weightKg: 17, again: true }), code("UNCERTAIN"));

    const checked = await reconcileSendxShipment(ctx, s.agent, label.id);
    assert.equal(checked.state, "done", checked.error ?? "");
    assert.equal(checked.gelReleased, true);
    assert.deepEqual(fns(), ["create", "modify", "export"]);
    assert.equal(gel!.byReference.size, 1, "one shipment at GEL");
    assert.equal(plenty!.shipping.packages.get("2541876")?.length, 1);
    // A second check finds nothing open.
    await assert.rejects(reconcileSendxShipment(ctx, s.agent, label.id), code("NOTHING_TO_CHECK"));
  });

  it("not at GEL: stays unclear right after the write, released after the wait or by a person", async () => {
    const { s } = await setup();
    const ctx = h!.ctx;
    gel!.failAfterCreate = true;
    const label = await createSendxLabel(ctx, s.agent, { externalOrderId: AMAZON, erpOrderId: "2541876", weightKg: 17 });
    gel!.byReference.clear(); // GEL did not keep it.
    const early = await reconcileSendxShipment(ctx, s.agent, label.id);
    assert.equal(early.state, "uncertain");
    assert.match(early.error ?? "", /noch\) keine Sendung/);
    await ctx.db.query("UPDATE sendx_shipments SET updated_at = now() - interval '1 hour' WHERE id = $1", [label.id]);
    assert.equal((await reconcileSendxShipment(ctx, s.agent, label.id)).state, "failed");
    const again = await createSendxLabel(ctx, s.agent, { externalOrderId: AMAZON, erpOrderId: "2541876", weightKg: 17 });
    assert.equal(again.state, "done");
  });

  it("a refused create fails cleanly; a failed release is retried by the check", async () => {
    const { s } = await setup();
    const ctx = h!.ctx;
    await saveSendxGel(ctx, s.owner, { sender: { ...SENDER, street: "" } });
    await assert.rejects(createSendxLabel(ctx, s.agent, { externalOrderId: AMAZON, erpOrderId: "2541876", weightKg: 17 }), code("NOT_READY"));
    await saveSendxGel(ctx, s.owner, { sender: SENDER, apiKey: "ffffffffffffffffffffffffffffffff", depot: GEL.depot, customerNo: GEL.customerNo });
    const refused = await createSendxLabel(ctx, s.agent, { externalOrderId: AMAZON, erpOrderId: "2541876", weightKg: 17 });
    assert.equal(refused.state, "failed");
    assert.match(refused.error ?? "", /Authentifizierung fehlgeschlagen/);

    await saveSendxGel(ctx, s.owner, { apiKey: GEL.apiKey });
    gel!.failRelease = true;
    const label = await createSendxLabel(ctx, s.agent, { externalOrderId: AMAZON, erpOrderId: "2541876", weightKg: 17 });
    assert.equal(label.state, "done");
    assert.equal(label.gelReleased, false);
    assert.match(label.gelReleaseError ?? "", /abholbereit/);
    const retried = await reconcileSendxShipment(ctx, s.agent, label.id);
    assert.equal(retried.gelReleased, true);
  });

  it("guards: GEL check reads only, unsupported country refused, carrier per label, key removal", async () => {
    const { s } = await setup();
    const ctx = h!.ctx;
    await assert.rejects(saveSendxGel(ctx, s.agent, { service: "M" }), code("FORBIDDEN"));
    await assert.rejects(saveSendxGel(ctx, s.owner, { extraServices: "A" }), code("INVALID"));
    await assert.rejects(saveSendxGel(ctx, s.owner, { apiKey: "zu kurz" }), code("INVALID"));
    const check = await checkSendxGel(ctx, s.owner);
    assert.equal(check.ok, true);
    assert.deepEqual(fns(), ["calculate"]);
    assert.equal((await getSendxSettings(ctx, s.owner)).gelStatus, "ok");

    const order = plenty!.orders.get("2541876")!;
    (order.addresses as Array<Record<string, unknown>>)[0]!.countryId = 999;
    await assert.rejects(createSendxLabel(ctx, s.agent, { externalOrderId: AMAZON, erpOrderId: "2541876", weightKg: 17 }), (e: ServiceError) => ["NOT_SUPPORTED", "NO_ADDRESS"].includes(e.code));
    assert.deepEqual(fns(), ["calculate"], "nothing sent to GEL");
    const rows = await many(ctx.db, "SELECT id FROM sendx_shipments WHERE workspace_id = $1", [s.workspaceId]);
    assert.equal(rows.length, 0, "nothing reserved");

    // DHL via plenty is still blocked by its own missing settings, independent of GEL.
    await assert.rejects(createSendxLabel(ctx, s.agent, { externalOrderId: AMAZON, erpOrderId: "2541876", weightKg: 17, carrier: "plenty" }), code("NOT_READY"));
    const overview = await sendxOverview(ctx, s.agent);
    assert.equal(overview.missing.gel.length, 0);
    assert.ok(overview.missing.label.length > 0);

    await removeSendxGel(ctx, s.owner);
    const after = await getSendxSettings(ctx, s.owner);
    assert.equal(after.gelAccess, false);
    assert.equal(after.defaultCarrier, "plenty");
    assert.equal((await one<{ n: string }>(ctx.db, "SELECT count(*) AS n FROM secrets WHERE workspace_id = $1 AND purpose = 'gel'", [s.workspaceId]))?.n, "0");
  });
});
