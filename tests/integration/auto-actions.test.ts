import assert from "node:assert/strict";
import { after, afterEach, describe, it } from "node:test";
import { saveAmazonListingConnection, setAmazonRefundsEnabled, loadConnections } from "../../packages/services/amazon-listings.ts";
import { autoCancelBeforeShipping, autoRefundUnderLimit, setActionAutomation } from "../../packages/services/auto-actions.ts";
import { setSendEnabled, verifyReplyRoute } from "../../packages/services/connections.ts";
import type { ServiceError } from "../../packages/services/context.ts";
import { setCreditNotesEnabled } from "../../packages/services/credit-notes.ts";
import { sendDraft } from "../../packages/services/replies.ts";
import { supportReport } from "../../packages/services/reports.ts";
import { many, one } from "../../packages/storage/db.ts";
import { DEMO } from "../../packages/testing/demo-data.ts";
import { startFakeAmazon, type FakeAmazon } from "../../packages/testing/fake-amazon.ts";
import { caseByThread, closeDb, createHarness, currentDraft, seedWorkspace, syncAndDrain, type Harness, type SeededWorkspace } from "./harness.ts";

// Synthetic identifiers only; the order number is the one of the demo order so-amz-1.
const APP = { sellerId: "A1TESTSELLER01", clientId: "amzn1.application-oa2-client.test0000000000000000", clientSecret: "amzn1.oa2-cs.v1.test-secret-value", refreshToken: "Atzr|test-refresh-token-value" };
const DE = "A1PA6795UKMFR9";
const ORDER = "302-1234567-7654321";

let h: Harness | null = null;
let amz: FakeAmazon | null = null;
afterEach(async () => {
  await h?.close();
  await amz?.close();
  h = null;
  amz = null;
});
after(closeDb);

const code = (p: Promise<unknown>, expected: string) => assert.rejects(p, (e: ServiceError) => e.code === expected);
const writes = (h: Harness) => h.weclapp.requests.filter((r) => !r.startsWith("GET "));
const ask = (h: Harness, body: string, key: string, from = `kunde-${key}`) =>
  h.graph.addInbound({ from: `${from}@${DEMO.amazonRelayDomain}`, fromName: "Kundin", subject: `Bestellung ${ORDER}`, body, conversationId: `conv-${key}`, receivedAt: new Date() });
const lastError = async (h: Harness, id: string) => (await one<{ last_error: string | null }>(h.ctx.db, "SELECT last_error FROM conversations WHERE id = $1", [id]))!.last_error;

/** Sending switched on for the Amazon route, the order without invoice; shipped or not. */
async function setup(opts: { shipped?: boolean } = {}): Promise<{ h: Harness; s: SeededWorkspace }> {
  h = await createHarness({ sendMode: "enabled" });
  const data = h.weclapp.data;
  data.salesInvoice = data.salesInvoice.filter((i) => i.salesOrderId !== "so-amz-1");
  if (!opts.shipped) for (const sh of data.shipment) if (sh.mainSalesOrderId === "so-amz-1") Object.assign(sh, { status: "NEW", version: "3" });
  const s = await seedWorkspace(h);
  await verifyReplyRoute(h.ctx, s.owner, s.connectionId, { sourcePlatform: "amazon", evidenceNote: "Testantwort kam im Käuferpostfach an" });
  await setSendEnabled(h.ctx, s.owner, s.connectionId, true);
  return { h, s };
}

describe("Automatik: Storno vor Versand", () => {
  it("is off by default and only the owner switches it", async () => {
    const { h, s } = await setup();
    await setCreditNotesEnabled(h.ctx, s.owner, true);
    ask(h, `Bitte stornieren Sie meine Bestellung ${ORDER}.`, "c0");
    await syncAndDrain(h, s);
    const conv = await caseByThread(h, s, "conv-c0");
    assert.equal(await autoCancelBeforeShipping(h.ctx, s.workspaceId, conv.id), "off");
    assert.equal(writes(h).length, 0);
    await code(setActionAutomation(h.ctx, s.agent, { automation: "cancel_before_shipping", mode: "act_send" }), "FORBIDDEN");
    await code(setActionAutomation(h.ctx, { type: "worker", workspaceId: s.workspaceId }, { automation: "cancel_before_shipping", mode: "act_send" }), "FORBIDDEN");
    await code(setActionAutomation(h.ctx, s.owner, { automation: "anything", mode: "act" }), "INVALID");
    // Switched on now: the earlier message is never acted on.
    await setActionAutomation(h.ctx, s.owner, { automation: "cancel_before_shipping", mode: "act_send" });
    assert.equal(await autoCancelBeforeShipping(h.ctx, s.workspaceId, conv.id), "skipped");
    assert.equal(writes(h).length, 0);
  });

  it("cancels an order that has not left, sends the fixed reply and counts as solved automatically", async () => {
    const { h, s } = await setup();
    await setCreditNotesEnabled(h.ctx, s.owner, true);
    await setActionAutomation(h.ctx, s.owner, { automation: "cancel_before_shipping", mode: "act_send" });
    ask(h, `Hallo, ich möchte meine Bestellung ${ORDER} bitte stornieren. Danke!`, "c1");
    ask(h, `Wann kommt meine Bestellung ${ORDER}? Bitte nicht stornieren!`, "c2");
    await syncAndDrain(h, s);
    const conv = await caseByThread(h, s, "conv-c1");
    assert.equal(h.weclapp.data.salesOrder.find((o) => o.id === "so-amz-1")!.status, "CANCELLED");
    const cancel = await one<{ state: string; automatic: boolean; requested_by: string | null }>(h.ctx.db, "SELECT state, automatic, requested_by FROM erp_order_cancellations WHERE conversation_id = $1", [conv.id]);
    assert.deepEqual(cancel, { state: "cancelled", automatic: true, requested_by: null });
    const draft = await one<{ body: string; decision: string; generated_by: string }>(h.ctx.db, "SELECT body, decision, generated_by FROM drafts WHERE conversation_id = $1 ORDER BY created_at DESC LIMIT 1", [conv.id]);
    assert.equal(draft!.decision, "cancel");
    assert.equal(draft!.generated_by, "rules", "no AI cost");
    assert.match(draft!.body, /storniert; sie wird nicht versendet/);
    assert.ok(await one(h.ctx.db, "SELECT 1 FROM outbox WHERE conversation_id = $1", [conv.id]), "reply queued");
    const row = await one<{ auto_resolved_by: string; outcome: string; outcome_note: string }>(h.ctx.db, "SELECT auto_resolved_by, outcome, outcome_note FROM conversations WHERE id = $1", [conv.id]);
    assert.equal(row!.auto_resolved_by, "cancel");
    assert.match(row!.outcome_note, /Automatisch storniert vor Versand/);
    assert.ok(await one(h.ctx.db, "SELECT 1 FROM refund_entries WHERE conversation_id = $1 AND note LIKE '%automatisch%'", [conv.id]), "on the refund list");
    // "nicht stornieren" is not a cancellation request; and the order is cancelled only once.
    const other = await caseByThread(h, s, "conv-c2");
    assert.equal((await many(h.ctx.db, "SELECT 1 FROM erp_order_cancellations WHERE conversation_id = $1", [other.id])).length, 0);
    assert.equal(await autoCancelBeforeShipping(h.ctx, s.workspaceId, conv.id), "skipped");

    const report = await supportReport(h.ctx, s.viewer, 7);
    assert.equal(report.autoResolved.cases, 1);
    assert.equal(report.autoResolved.byKind.cancel, 1);
    assert.equal(report.autoResolved.percent, Math.round(100 / report.cases));
  });

  it("hands the case to a person when the order has left, and says why", async () => {
    const { h, s } = await setup({ shipped: true });
    await setCreditNotesEnabled(h.ctx, s.owner, true);
    await setActionAutomation(h.ctx, s.owner, { automation: "cancel_before_shipping", mode: "act" });
    ask(h, `Bitte Bestellung ${ORDER} stornieren.`, "c3");
    await syncAndDrain(h, s);
    const conv = await caseByThread(h, s, "conv-c3");
    assert.equal(writes(h).length, 0);
    assert.match((await lastError(h, conv.id)) ?? "", /nicht automatisch storniert: .*schon versendet/);
    assert.equal((await one<{ auto_resolved_by: string | null }>(h.ctx.db, "SELECT auto_resolved_by FROM conversations WHERE id = $1", [conv.id]))!.auto_resolved_by, null);
  });

  it("in 'act' mode cancels, lets a person send the reply, and then it no longer counts as automatic", async () => {
    const { h, s } = await setup();
    await setCreditNotesEnabled(h.ctx, s.owner, true);
    await setActionAutomation(h.ctx, s.owner, { automation: "cancel_before_shipping", mode: "act" });
    ask(h, `Können Sie die Bestellung ${ORDER} bitte stornieren?`, "c4");
    await syncAndDrain(h, s);
    const conv = await caseByThread(h, s, "conv-c4");
    assert.equal(h.weclapp.data.salesOrder.find((o) => o.id === "so-amz-1")!.status, "CANCELLED");
    assert.equal(await one(h.ctx.db, "SELECT 1 FROM outbox WHERE conversation_id = $1", [conv.id]), null, "the reply waits");
    assert.match((await lastError(h, conv.id)) ?? "", /Automatisch storniert.*bitte prüfen und senden/);
    await h.ctx.db.query("UPDATE conversations SET auto_resolved_at = now(), auto_resolved_by = 'cancel' WHERE id = $1", [conv.id]);
    const draft = (await currentDraft(h, s, conv.id))!;
    await sendDraft(h.ctx, s.agent, draft.id, { expectedVersion: draft.version, acknowledgeWarnings: true });
    assert.equal((await one<{ auto_resolved_by: string | null }>(h.ctx.db, "SELECT auto_resolved_by FROM conversations WHERE id = $1", [conv.id]))!.auto_resolved_by, null, "a person answered");
  });
});

describe("Automatik: Erstattung unter Betragsgrenze (Amazon)", () => {
  async function withAmazon(totals: { item: string; shipping?: string }) {
    const { h, s } = await setup({ shipped: true });
    amz = await startFakeAmazon({
      ...APP,
      listings: [],
      orders: [{ orderId: ORDER, status: "Shipped", fulfillmentChannel: "MFN", marketplaceId: DE, currency: "EUR", items: [{ orderItemId: "11111111111111", sku: "TEST-A", title: "Testartikel A", quantity: 1, itemPrice: totals.item, shippingPrice: totals.shipping }] }],
    });
    await saveAmazonListingConnection(h.ctx, s.owner, { region: "eu", marketplaceIds: [DE], ...APP, apiBaseUrl: amz.url, tokenUrl: amz.tokenUrl });
    await setAmazonRefundsEnabled(h.ctx, s.owner, (await loadConnections(h.ctx.db, s.workspaceId))[0]!.id, true);
    return { h, s, amz };
  }

  it("validates the limit and the topics", async () => {
    const { h, s } = await setup();
    await code(setActionAutomation(h.ctx, s.owner, { automation: "refund_under_limit", mode: "act", limitEuros: "0" }), "INVALID");
    await code(setActionAutomation(h.ctx, s.owner, { automation: "refund_under_limit", mode: "act", limitEuros: "5000" }), "INVALID");
    await code(setActionAutomation(h.ctx, s.owner, { automation: "refund_under_limit", mode: "act", limitEuros: "20", topics: [] }), "INVALID");
    await setActionAutomation(h.ctx, s.owner, { automation: "refund_under_limit", mode: "act", limitEuros: "19,90", topics: ["damaged_item", "nonsense"] });
    const ws = await one<{ automations: { refund_under_limit: { limitCents: number; topics: string[]; since: string } } }>(h.ctx.db, "SELECT automations FROM workspaces WHERE id = $1", [s.workspaceId]);
    assert.equal(ws!.automations.refund_under_limit.limitCents, 1990);
    assert.deepEqual(ws!.automations.refund_under_limit.topics, ["damaged_item"]);
    assert.ok(ws!.automations.refund_under_limit.since);
  });

  it("refunds a small damaged order at Amazon without a click and prepares the reply", async () => {
    const { h, s, amz } = await withAmazon({ item: "12.90", shipping: "2.00" });
    await setActionAutomation(h.ctx, s.owner, { automation: "refund_under_limit", mode: "act", limitEuros: "20" });
    ask(h, `Der Artikel aus Bestellung ${ORDER} ist beschädigt angekommen, die Dose ist eingedrückt.`, "r1");
    await syncAndDrain(h, s);
    const conv = await caseByThread(h, s, "conv-r1");
    assert.equal(amz.feeds.length, 1, "one refund sent to Amazon");
    const refund = await one<{ state: string; automatic: boolean; total_cents: number; reason: string; requested_by: string | null }>(h.ctx.db, "SELECT state, automatic, total_cents, reason, requested_by FROM marketplace_refunds WHERE conversation_id = $1", [conv.id]);
    assert.deepEqual(refund, { state: "submitted", automatic: true, total_cents: 1490, reason: "GeneralAdjustment", requested_by: null });
    const row = await one<{ outcome: string; outcome_note: string }>(h.ctx.db, "SELECT outcome, outcome_note FROM conversations WHERE id = $1", [conv.id]);
    assert.equal(row!.outcome, "refund");
    assert.match(row!.outcome_note, /Automatisch bei Amazon erstattet: 14,90/);
    assert.match((await currentDraft(h, s, conv.id))!.body, /Wir erstatten Ihnen Ihre Bestellung/);
    assert.equal(await one(h.ctx.db, "SELECT 1 FROM outbox WHERE conversation_id = $1", [conv.id]), null, "act: the reply waits for a click");
    assert.ok(await one(h.ctx.db, "SELECT 1 FROM refund_entries WHERE conversation_id = $1 AND amount_cents = 1490", [conv.id]));

    // The same customer again: a person decides.
    ask(h, `Schon wieder beschädigt, Bestellung ${ORDER}.`, "r2", "kunde-r1");
    await syncAndDrain(h, s);
    assert.equal(amz.feeds.length, 1);
  });

  it("leaves orders above the limit and other topics to a person", async () => {
    const { h, s, amz } = await withAmazon({ item: "49.90" });
    await setActionAutomation(h.ctx, s.owner, { automation: "refund_under_limit", mode: "act_send", limitEuros: "20" });
    ask(h, `Bestellung ${ORDER}: der Artikel ist beschädigt.`, "r3");
    ask(h, `Wo ist mein Paket zu ${ORDER}?`, "r4");
    await syncAndDrain(h, s);
    assert.equal(amz.feeds.length, 0);
    const conv = await caseByThread(h, s, "conv-r3");
    assert.match((await lastError(h, conv.id)) ?? "", /Erstattung nicht ausgeführt: Die Bestellung \(49,90\s€\) liegt über der Grenze von 20,00\s€/);
    assert.equal(await autoRefundUnderLimit(h.ctx, s.workspaceId, (await caseByThread(h, s, "conv-r4")).id), "skipped");
  });
});
