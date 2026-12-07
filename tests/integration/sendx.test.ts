import assert from "node:assert/strict";
import { after, afterEach, describe, it } from "node:test";
import { resetPlentyCaches } from "../../packages/connectors/plentymarkets/adapter.ts";
import { deleteErpConnection, upsertPlentyConnection } from "../../packages/services/connections.ts";
import type { Actor, ServiceError } from "../../packages/services/context.ts";
import {
  checkSendx, createSendxLabel, findSendxOrder, getSendxSettings, listSendxShipments, previewSendxMail, reconcileSendxMail, reconcileSendxShipment,
  saveSendxSettings, sendSendxMail, sendxLabelPdf, sendxOverview,
} from "../../packages/services/sendx.ts";
import { many, one } from "../../packages/storage/db.ts";
import { FAKE_LABEL_PDF, startFakePlenty, type FakePlenty } from "../../packages/testing/fake-marketplaces.ts";
import { startFakeResend, type FakeResend } from "../../packages/testing/fake-resend.ts";
import { closeDb, createHarness, seedWorkspace, type Harness, type SeededWorkspace } from "./harness.ts";

/**
 * SendX against local test doubles only (plentymarkets and Resend). These tests
 * prove the flow and its guards, not that a live plenty system or a real mail works.
 */

let h: Harness | null = null;
let plenty: FakePlenty | null = null;
let resend: FakeResend | null = null;
afterEach(async () => {
  await h?.close();
  await plenty?.close();
  await resend?.close();
  h = null;
  plenty = null;
  resend = null;
  resetPlentyCaches();
});
after(() => closeDb());

const creds = { username: "sendx-rest", password: "plenty-geheim-0815" };
const RESEND_KEY = "re_test_sendx_key_123456";
const AMAZON = "302-4417785-6630712";

function addOrder(p: FakePlenty, id = "2541876", amazon = AMAZON) {
  p.orders.set(id, {
    id: Number(id), typeId: 1, statusId: 5.1, referrerId: 4.01,
    properties: [{ typeId: 7, value: amazon }, { typeId: 2, value: "6" }],
    orderItems: [
      { id: 1, typeId: 1, itemVariationId: 7001, quantity: 1, orderItemName: "Dachbox 320 L schwarz matt" },
      { id: 2, typeId: 6, quantity: 1, orderItemName: "Versand" },
    ],
    addresses: [{ id: 31, name2: "Jana", name3: "Becker", address1: "Lindenweg", address2: "12", postalCode: "29410", town: "Salzwedel", countryId: 1 }],
    addressRelations: [{ typeId: 2, addressId: 31 }],
  });
}

async function setup(opts: { configure?: boolean } = {}): Promise<{ s: SeededWorkspace }> {
  h = await createHarness();
  const s = await seedWorkspace(h);
  plenty = await startFakePlenty(creds);
  resend = await startFakeResend({ apiKey: RESEND_KEY });
  plenty.variations.set("7001", { id: 7001, itemId: 900, weightG: 17000, stock: [] });
  plenty.shipping.presets.push({ id: 6, backendName: "GEL Express" }, { id: 14, backendName: "DHL Paket versichert" });
  plenty.shipping.providers.push("DHLShipping", { shippingServiceProviderCode: "DpdCloudService", name: "DPD" });
  plenty.shipping.packageTypes.push({ id: 3, name: "Karton groß" });
  addOrder(plenty);
  await deleteErpConnection(h.ctx, s.owner);
  await upsertPlentyConnection(h.ctx, s.owner, { baseUrl: plenty.baseUrl, ...creds });
  if (opts.configure !== false) {
    await saveSendxSettings(h.ctx, s.owner, {
      resendApiKey: RESEND_KEY, resendApiUrl: resend.url, fromAddress: "versand@haendler.example.invalid", fromName: "Lager Team",
      recipients: "versand@logistik.example.invalid, lager@logistik.example.invalid",
      subjectTemplate: "Versandauftrag Dachbox – DHL-Label {sendungsnummer} (Amazon {bestellnummer})",
      shippingProfileId: "14", shippingProfileName: "DHL Paket versichert", providerCode: "DHLShipping", packageTypeId: "3", statusAfter: "5.3",
      labelsEnabled: true, mailEnabled: true,
    });
  }
  return { s };
}

const code = (c: string) => (e: ServiceError) => e.code === c;

describe("SendX: plenty label and mail to the logistics partner (test doubles)", () => {
  it("finds the order, makes one label, sets status 5.3 and sends the mail once to the fixed recipients", async () => {
    const { s } = await setup();
    const ctx = h!.ctx;

    const found = await findSendxOrder(ctx, s.agent, { externalOrderId: AMAZON });
    assert.equal(found.status, "unique");
    if (found.status !== "unique") return;
    assert.equal(found.found.order.orderId, "2541876");
    assert.equal(found.found.order.address?.city, "Salzwedel");
    assert.equal(found.found.order.weightG, 17000);
    assert.equal(found.found.order.shippingProfileId, "6");
    assert.deepEqual(found.found.registration, { registered: false });
    assert.equal(plenty!.shipping.writes.length, 0, "finding writes nothing");

    const label = await createSendxLabel(ctx, s.agent, { externalOrderId: AMAZON, erpOrderId: "2541876", weightKg: "17,0" });
    assert.equal(label.state, "done", label.error ?? "");
    assert.ok(label.packageNumber);
    assert.equal(label.statusSet, true);
    assert.equal(plenty!.shipping.registerCalls, 1);
    assert.deepEqual(plenty!.shipping.writes.map((w) => w.split(" ")[0] + " " + w.split(" ")[1]!.replace(/\?.*/, "")), [
      "PUT /rest/orders/2541876", "POST /rest/orders/2541876/shipping/packages", "POST /rest/orders/2541876/shipping/register_shipment", "PUT /rest/orders/2541876",
    ]);
    assert.match(plenty!.shipping.writes[0]!, /"typeId":2,"value":"14"/);
    assert.match(plenty!.shipping.writes[1]!, /"packageId":3,"weight":17000/);
    assert.match(plenty!.shipping.writes[2]!, /shippingProviderCode=DHLShipping/);
    assert.match(plenty!.shipping.writes[3]!, /"statusId":5.3/);
    const pdf = await sendxLabelPdf(ctx, s.viewer, label.id);
    assert.deepEqual(pdf.data, FAKE_LABEL_PDF);
    assert.equal((await getSendxSettings(ctx, s.viewer)).rightsState, "ok");

    // A second label for the same order only knowingly.
    await assert.rejects(createSendxLabel(ctx, s.agent, { externalOrderId: AMAZON, erpOrderId: "2541876", weightKg: 17 }), code("LABEL_EXISTS"));

    const preview = await previewSendxMail(ctx, s.agent, label.id);
    assert.deepEqual(preview.blockers, []);
    assert.equal(preview.subject, `Versandauftrag Dachbox – DHL-Label ${label.packageNumber} (Amazon ${AMAZON})`);
    assert.match(preview.text, /Auftrag 2541876/);
    assert.match(preview.text, /Jana Becker, 29410 Salzwedel/);
    assert.match(preview.text, /17,0 kg/);
    assert.deepEqual(preview.to, ["versand@logistik.example.invalid", "lager@logistik.example.invalid"]);
    assert.equal(resend!.sent.length, 0, "the preview sends nothing");

    await assert.rejects(sendSendxMail(ctx, s.agent, label.id, { confirm: false }), code("CONFIRM_REQUIRED"));
    const sent = await sendSendxMail(ctx, s.agent, label.id, { confirm: true, text: "Hallo,\nbitte versenden.\nDanke" });
    assert.equal(sent.state, "sent");
    assert.equal(resend!.sent.length, 1);
    const mail = resend!.sent[0]!;
    assert.equal(mail.from, "Lager Team <versand@haendler.example.invalid>");
    assert.deepEqual(mail.to, ["versand@logistik.example.invalid", "lager@logistik.example.invalid"]);
    assert.equal(mail.text, "Hallo,\nbitte versenden.\nDanke");
    assert.equal(mail.attachments[0]!.filename, `DHL-Label-${label.packageNumber}.pdf`);
    assert.deepEqual(Buffer.from(mail.attachments[0]!.content, "base64"), FAKE_LABEL_PDF);
    await assert.rejects(sendSendxMail(ctx, s.agent, label.id, { confirm: true }), code("MAIL_SENT"));
    assert.equal(resend!.sent.length, 1, "at most once");

    const overview = await sendxOverview(ctx, s.viewer);
    assert.equal(overview.recent[0]!.mailState, "sent");
    assert.deepEqual(overview.missing, { label: [], mail: [] });
    const actions = await many<{ action: string }>(ctx.db, "SELECT action FROM audit_events WHERE workspace_id = $1 AND action LIKE 'sendx.%' ORDER BY created_at", [s.workspaceId]);
    assert.ok(actions.some((a) => a.action === "sendx.label_created") && actions.some((a) => a.action === "sendx.mail_sent"));
  });

  it("refuses workers, viewers, other workspaces and missing settings; the Resend key is never returned", async () => {
    const { s } = await setup({ configure: false });
    const ctx = h!.ctx;
    const worker: Actor = { type: "worker", workspaceId: s.workspaceId };
    const input = { externalOrderId: AMAZON, erpOrderId: "2541876", weightKg: 17 };
    await assert.rejects(createSendxLabel(ctx, s.owner, input), code("NOT_READY"), "nothing set up yet");
    await assert.rejects(saveSendxSettings(ctx, s.agent, { labelsEnabled: true }), code("FORBIDDEN"));
    await saveSendxSettings(ctx, s.owner, { shippingProfileId: "14", providerCode: "DHLShipping", packageTypeId: "3" });
    await assert.rejects(createSendxLabel(ctx, s.owner, input), (e: ServiceError) => e.code === "NOT_READY" && /ausgeschaltet/.test(e.message), "labels are off until switched on");
    await saveSendxSettings(ctx, s.owner, { labelsEnabled: true });
    await assert.rejects(createSendxLabel(ctx, worker, input), code("FORBIDDEN"));
    await assert.rejects(createSendxLabel(ctx, s.viewer, input), code("FORBIDDEN"));
    await assert.rejects(findSendxOrder(ctx, worker, { externalOrderId: AMAZON }), code("FORBIDDEN"));
    assert.deepEqual(await findSendxOrder(ctx, s.agent, { externalOrderId: "302-9999999-9999999" }), { status: "missing" });
    await assert.rejects(findSendxOrder(ctx, s.agent, { externalOrderId: "x" }), code("INVALID"));
    // Two sales orders with the same number (and a return that does not count): the person picks one.
    addOrder(plenty!, "2541877");
    plenty!.orders.set("2541878", { id: 2541878, typeId: 3, statusId: 9, properties: [{ typeId: 7, value: AMAZON }], orderItems: [] });
    const two = await findSendxOrder(ctx, s.agent, { externalOrderId: AMAZON });
    assert.equal(two.status, "ambiguous");
    assert.deepEqual(two.status === "ambiguous" ? two.candidates.map((c) => c.orderId).sort() : [], ["2541876", "2541877"]);
    const picked = await findSendxOrder(ctx, s.agent, { externalOrderId: AMAZON, erpOrderId: "2541877" });
    assert.equal(picked.status === "unique" && picked.found.order.orderId, "2541877");
    plenty!.orders.delete("2541877");
    await assert.rejects(createSendxLabel(ctx, s.owner, { ...input, weightKg: "40" }), code("INVALID_WEIGHT"));
    await assert.rejects(createSendxLabel(ctx, s.owner, { ...input, externalOrderId: "302-0000000-0000000" }), code("ORDER_CHANGED"));
    assert.equal(plenty!.shipping.writes.length, 0);

    // Recipients and placeholders are checked.
    await assert.rejects(saveSendxSettings(ctx, s.owner, { recipients: "kein-mail" }), code("INVALID_RECIPIENT"));
    await assert.rejects(saveSendxSettings(ctx, s.owner, { subjectTemplate: "Label {sendungsnr}" }), code("INVALID"));
    await assert.rejects(saveSendxSettings(ctx, s.owner, { resendApiKey: "kein-key" }), code("INVALID"));
    await saveSendxSettings(ctx, s.owner, { resendApiKey: RESEND_KEY, resendApiUrl: resend!.url });
    const view = await getSendxSettings(ctx, s.agent);
    assert.equal(view.resendKey, true);
    assert.equal(JSON.stringify(view).includes(RESEND_KEY), false, "the key never leaves the server");
    const secret = await one<{ purpose: string }>(ctx.db, "SELECT purpose FROM secrets WHERE workspace_id = $1 AND purpose = 'resend'", [s.workspaceId]);
    assert.equal(secret?.purpose, "resend");

    const label = await createSendxLabel(ctx, s.owner, input);
    assert.equal(label.state, "done");
    // Mail is off and recipients are missing: nothing goes out.
    await assert.rejects(sendSendxMail(ctx, s.owner, label.id, { confirm: true }), code("NOT_READY"));
    assert.equal(resend!.sent.length, 0);

    // Another workspace sees nothing of it.
    const other = await seedWorkspace(h!, "Anderer Händler");
    await assert.rejects(sendxLabelPdf(ctx, other.owner, label.id), code("NOT_FOUND"));
    await assert.rejects(previewSendxMail(ctx, other.owner, label.id), code("NOT_FOUND"));
    await assert.rejects(reconcileSendxShipment(ctx, other.owner, label.id), code("NOT_FOUND"));
    assert.deepEqual(await listSendxShipments(ctx, other.owner), []);
    await assert.rejects(findSendxOrder(ctx, other.owner, { externalOrderId: AMAZON }), code("NO_ERP"), "the other workspace has weclapp, not plenty");
  });

  it("double click reserves once; an already registered order is never registered again", async () => {
    const { s } = await setup();
    const ctx = h!.ctx;
    const input = { externalOrderId: AMAZON, erpOrderId: "2541876", weightKg: 17 };
    const results = await Promise.allSettled([createSendxLabel(ctx, s.agent, input), createSendxLabel(ctx, s.owner, input)]);
    const ok = results.filter((r) => r.status === "fulfilled");
    assert.equal(ok.length, 1, "exactly one run");
    assert.ok(results.some((r) => r.status === "rejected" && ["IN_PROGRESS", "LABEL_EXISTS"].includes((r.reason as ServiceError).code)));
    assert.equal(plenty!.shipping.registerCalls, 1);

    // Registered by hand in plenty: "Label erstellen" only fetches the label.
    addOrder(plenty!, "2541900", "302-1111111-2222222");
    plenty!.shipping.info.set("2541900", { shippingStatus: "registered", shippingServiceProvider: "DHLShipping" });
    plenty!.shipping.packages.set("2541900", [{ id: 77, orderId: 2541900, packageId: 3, packageNumber: "00340434161094099999", labelBase64: FAKE_LABEL_PDF.toString("base64") }]);
    const before = plenty!.shipping.writes.length;
    const found = await findSendxOrder(ctx, s.agent, { externalOrderId: "302-1111111-2222222" });
    assert.equal(found.status === "unique" && found.found.registration?.registered, true);
    const label = await createSendxLabel(ctx, s.agent, { ...input, externalOrderId: "302-1111111-2222222", erpOrderId: "2541900" });
    assert.equal(label.state, "done");
    assert.equal(label.packageNumber, "00340434161094099999");
    assert.equal(plenty!.shipping.registerCalls, 1, "no second register_shipment");
    assert.deepEqual(plenty!.shipping.writes.slice(before).map((w) => w.split(" ").slice(0, 2).join(" ")), ["PUT /rest/orders/2541900"], "only the status");
  });

  it("an unclear answer after register_shipment is reconciled from plenty, never repeated", async () => {
    const { s } = await setup();
    const ctx = h!.ctx;
    plenty!.shipping.registerThenFail = true;
    const label = await createSendxLabel(ctx, s.agent, { externalOrderId: AMAZON, erpOrderId: "2541876", weightKg: 17 });
    assert.equal(label.state, "uncertain");
    assert.equal(label.step, "register");
    assert.match(label.error ?? "", /In plenty prüfen/);
    // A new start is blocked until the reconcile.
    await assert.rejects(createSendxLabel(ctx, s.agent, { externalOrderId: AMAZON, erpOrderId: "2541876", weightKg: 17, again: true }), code("UNCERTAIN"));
    assert.equal(plenty!.shipping.registerCalls, 1);

    plenty!.shipping.registerThenFail = false;
    const checked = await reconcileSendxShipment(ctx, s.agent, label.id);
    assert.equal(checked.state, "done");
    assert.ok(checked.packageNumber);
    assert.equal(plenty!.shipping.registerCalls, 1, "reconciled by reading, not by registering again");
  });

  it("a refused registration ends the run and the rerun reuses profile and open package", async () => {
    const { s } = await setup();
    const ctx = h!.ctx;
    plenty!.shipping.registerRefuses = true;
    const first = await createSendxLabel(ctx, s.agent, { externalOrderId: AMAZON, erpOrderId: "2541876", weightKg: 17 });
    assert.equal(first.state, "failed");
    assert.match(first.error ?? "", /Adresse unvollständig/);
    assert.equal(plenty!.shipping.packages.get("2541876")?.length, 1);

    plenty!.shipping.registerRefuses = false;
    const second = await createSendxLabel(ctx, s.agent, { externalOrderId: AMAZON, erpOrderId: "2541876", weightKg: 17 });
    assert.equal(second.state, "done");
    assert.equal(plenty!.shipping.packages.get("2541876")?.length, 1, "no second package");
    assert.equal(plenty!.shipping.writes.filter((w) => w.startsWith("PUT") && w.includes('"typeId":2')).length, 1, "profile already set");
  });

  it("names a missing right (403) and keeps a registered order without label open", async () => {
    const { s } = await setup();
    const ctx = h!.ctx;
    plenty!.shipping.forbid.add("register");
    const denied = await createSendxLabel(ctx, s.agent, { externalOrderId: AMAZON, erpOrderId: "2541876", weightKg: 17 });
    assert.equal(denied.state, "failed");
    assert.match(denied.error ?? "", /403/);
    assert.equal((await getSendxSettings(ctx, s.agent)).rightsState, "missing");

    plenty!.shipping.forbid.clear();
    plenty!.shipping.noLabel = true;
    const noLabel = await createSendxLabel(ctx, s.agent, { externalOrderId: AMAZON, erpOrderId: "2541876", weightKg: 17 });
    assert.equal(noLabel.state, "registered");
    assert.match(noLabel.error ?? "", /keine Sendungsnummer mit Label/);
    await assert.rejects(sendSendxMail(ctx, s.agent, noLabel.id, { confirm: true }), code("NO_LABEL"));

    // The label shows up later in plenty: the reconcile fetches it.
    for (const p of plenty!.shipping.packages.get("2541876") ?? []) p.labelBase64 = FAKE_LABEL_PDF.toString("base64");
    const later = await reconcileSendxShipment(ctx, s.agent, noLabel.id);
    assert.equal(later.state, "done");
    assert.equal(plenty!.shipping.registerCalls, 1);

    // Check: reads only; the forbidden list is named.
    plenty!.shipping.forbid.add("presets");
    const check = await checkSendx(ctx, s.owner);
    assert.equal(check.plenty.ok, false);
    assert.match(check.plenty.problems[0]!, /Versandprofile lesen/);
    assert.deepEqual(check.plenty.providers.map((p) => p.id), ["DHLShipping", "DpdCloudService"]);
    assert.equal(check.resend?.ok, true);
    resend!.restricted = true;
    assert.equal((await checkSendx(ctx, s.owner)).resend?.ok, true, "a sending-only key is valid");
  });

  it("an unclear mail is checked with the same idempotency key and never sent twice", async () => {
    const { s } = await setup();
    const ctx = h!.ctx;
    const label = await createSendxLabel(ctx, s.agent, { externalOrderId: AMAZON, erpOrderId: "2541876", weightKg: 17 });
    resend!.failAfterSend = true;
    const unclear = await sendSendxMail(ctx, s.agent, label.id, { confirm: true });
    assert.equal(unclear.state, "uncertain");
    assert.equal(resend!.sent.length, 1);
    await assert.rejects(sendSendxMail(ctx, s.agent, label.id, { confirm: true }), code("MAIL_UNCLEAR"));
    await assert.rejects(reconcileSendxMail(ctx, { type: "worker", workspaceId: s.workspaceId }, label.id, { action: "check" }), code("FORBIDDEN"));
    const checked = await reconcileSendxMail(ctx, s.agent, label.id, { action: "check" });
    assert.equal(checked.state, "sent");
    assert.equal(resend!.sent.length, 1, "Resend answered from the idempotency key, no second mail");
    assert.equal(resend!.posts, 2);
    const row = await one<{ mail_message_id: string }>(ctx.db, "SELECT mail_message_id FROM sendx_shipments WHERE id = $1", [label.id]);
    assert.equal(row?.mail_message_id, resend!.sent[0]!.id);
  });
});
