import assert from "node:assert/strict";
import { after, afterEach, describe, it } from "node:test";
import { setCreditNotesEnabled } from "../../packages/services/credit-notes.ts";
import { cancelCaseOrder, lookupOrderCancel, settleUncertainOrderCancel } from "../../packages/services/order-cancel.ts";
import { getCase } from "../../packages/services/cases.ts";
import type { ServiceError } from "../../packages/services/context.ts";
import { many, one } from "../../packages/storage/db.ts";
import { caseByThread, closeDb, createHarness, loadDemoMails, seedWorkspace, syncAndDrain, type Harness, type SeededWorkspace } from "./harness.ts";

let h: Harness | null = null;
afterEach(async () => {
  await h?.close();
  h = null;
});
after(closeDb);

const code = (p: Promise<unknown>, expected: string) => assert.rejects(p, (e: ServiceError) => e.code === expected);
const writes = (h: Harness) => h.weclapp.requests.filter((r) => !r.startsWith("GET "));

/** The Amazon demo case (order so-amz-1), turned into an order without invoice whose parcel has not left. */
async function setup(opts: { invoiced?: boolean; shipped?: boolean } = {}): Promise<{ h: Harness; s: SeededWorkspace; caseId: string }> {
  h = await createHarness();
  const s = await seedWorkspace(h);
  const data = h.weclapp.data;
  if (!opts.invoiced) data.salesInvoice = data.salesInvoice.filter((i) => i.salesOrderId !== "so-amz-1");
  if (!opts.shipped) for (const sh of data.shipment) if (sh.mainSalesOrderId === "so-amz-1") Object.assign(sh, { status: sh.id === "sh-1" ? "DELIVERY_NOTE_PRINTED" : "NEW", version: "3" });
  loadDemoMails(h.graph);
  await syncAndDrain(h, s);
  const conv = await caseByThread(h, s, "conv-amazon-wismo");
  return { h, s, caseId: conv.id };
}

describe("Erstattung ohne Rechnung: Auftrag und Lieferung in weclapp stornieren", () => {
  it("is off until the owner switches refunds in weclapp on, and only a person can do it", async () => {
    const { h, s, caseId } = await setup();
    await code(lookupOrderCancel(h.ctx, s.agent, caseId), "REFUNDS_OFF");
    await setCreditNotesEnabled(h.ctx, s.owner, true);
    await code(lookupOrderCancel(h.ctx, s.viewer, caseId), "FORBIDDEN");
    await code(cancelCaseOrder(h.ctx, { type: "worker", workspaceId: s.workspaceId }, caseId, { confirm: true, orderId: "so-amz-1" }), "FORBIDDEN");
    const other = await seedWorkspace(h, "Anderer Händler");
    await code(lookupOrderCancel(h.ctx, other.owner, caseId), "NOT_FOUND");
    assert.equal(writes(h).length, 0);
  });

  it("cancels the open shipments first, then the order, and puts the case on the refund list", async () => {
    const { h, s, caseId } = await setup();
    await setCreditNotesEnabled(h.ctx, s.owner, true);
    const before = h.weclapp.requests.length;
    const view = await lookupOrderCancel(h.ctx, s.agent, caseId);
    const reads = h.weclapp.requests.slice(before);
    assert.equal(reads.length, 3, `lean check: order, shipments, invoices (${reads.join(", ")})`);
    assert.ok(!reads.some((r) => /article|warehouseStock|incomingGoods/.test(r)), "no article, stock or return reads");
    assert.equal(view.blocked, undefined);
    assert.equal(view.orderNumber, "AU-10001");
    assert.deepEqual(view.shipments.map((x) => x.number), ["LS-5001", "LS-5002"]);

    await code(cancelCaseOrder(h.ctx, s.agent, caseId, { confirm: false as unknown as true, orderId: "so-amz-1" }), "CONFIRM_REQUIRED");
    await code(cancelCaseOrder(h.ctx, s.agent, caseId, { confirm: true, orderId: "so-other" }), "ORDER_CHANGED");
    assert.equal(writes(h).length, 0, "nothing written before a valid confirmation");

    const r = await cancelCaseOrder(h.ctx, s.agent, caseId, { confirm: true, orderId: "so-amz-1" });
    assert.equal(r.state, "cancelled", r.error);
    assert.equal(r.orderStatus, "CANCELLED");
    assert.deepEqual(r.shipments.map((x) => [x.number, x.before, x.after]), [["LS-5001", "DELIVERY_NOTE_PRINTED", "CANCELLED"], ["LS-5002", "NEW", "CANCELLED"]]);
    const w = writes(h);
    assert.deepEqual(w.map((x) => x.split(" ")[0]), ["PUT", "PUT", "POST"], "shipments before the order");
    assert.match(w[2]!, /salesOrder\/id\/so-amz-1\/cancelOrManuallyClose$/);
    const shipment = h.weclapp.data.shipment.find((x) => x.id === "sh-1")!;
    assert.equal(shipment.status, "CANCELLED");
    assert.ok(shipment.parcels, "full entity sent back, nothing dropped");

    const entry = await one<{ note: string; done_at: Date | null }>(h.ctx.db, "SELECT note, done_at FROM refund_entries WHERE conversation_id = $1", [caseId]);
    assert.match(entry!.note, /AU-10001 in weclapp storniert/);
    assert.equal(entry!.done_at, null);
    const c = await getCase(h.ctx, s.agent, caseId);
    assert.equal((c.orderCancels as Array<{ state: string }>)[0]!.state, "cancelled");
    await code(cancelCaseOrder(h.ctx, s.agent, caseId, { confirm: true, orderId: "so-amz-1" }), "NOT_CANCELLABLE");
    const log = await many<{ action: string }>(h.ctx.db, "SELECT action FROM audit_events WHERE target_id = $1 AND action LIKE 'erp.order_cancel%'", [caseId]);
    assert.deepEqual(log.map((l) => l.action), ["erp.order_cancel_cancelled"]);
  });

  it("refuses an invoiced order or a shipped parcel before writing anything", async () => {
    const invoiced = await setup({ invoiced: true });
    await setCreditNotesEnabled(invoiced.h.ctx, invoiced.s.owner, true);
    assert.match((await lookupOrderCancel(invoiced.h.ctx, invoiced.s.agent, invoiced.caseId)).blocked!, /Gutschrift/);
    await code(cancelCaseOrder(invoiced.h.ctx, invoiced.s.agent, invoiced.caseId, { confirm: true, orderId: "so-amz-1" }), "NOT_CANCELLABLE");
    assert.equal(writes(invoiced.h).length, 0);
    await invoiced.h.close();

    const shipped = await setup({ shipped: true });
    h = shipped.h;
    await setCreditNotesEnabled(shipped.h.ctx, shipped.s.owner, true);
    assert.match((await lookupOrderCancel(shipped.h.ctx, shipped.s.agent, shipped.caseId)).blocked!, /LS-5001 .*versendet/);
    await code(cancelCaseOrder(shipped.h.ctx, shipped.s.agent, shipped.caseId, { confirm: true, orderId: "so-amz-1" }), "NOT_CANCELLABLE");
    assert.equal(writes(shipped.h).length, 0);
  });

  it("stops when weclapp says the order is invoiced although no invoice was found", async () => {
    const { h, s, caseId } = await setup();
    await setCreditNotesEnabled(h.ctx, s.owner, true);
    h.weclapp.data.salesOrder.find((o) => o.id === "so-amz-1")!.invoiced = true;
    assert.match((await lookupOrderCancel(h.ctx, s.agent, caseId)).blocked!, /Rechnung/);
    await code(cancelCaseOrder(h.ctx, s.agent, caseId, { confirm: true, orderId: "so-amz-1" }), "NOT_CANCELLABLE");
    h.weclapp.data.salesOrder.find((o) => o.id === "so-amz-1")!.invoiced = false;
    // Invoiced between the check and the write: the adapter checks again and writes nothing.
    const order = h.weclapp.data.salesOrder.find((o) => o.id === "so-amz-1")!;
    let gets = 0;
    Object.defineProperty(order, "invoiced", { get: () => ++gets > 1, configurable: true, enumerable: true });
    const r = await cancelCaseOrder(h.ctx, s.agent, caseId, { confirm: true, orderId: "so-amz-1" });
    assert.equal(r.state, "failed");
    assert.match(r.error!, /schon berechnet/);
    assert.equal(writes(h).length, 0);
  });

  it("reports a read-only token and an unclear answer, which blocks a retry until settled", async () => {
    const { h, s, caseId } = await setup();
    await setCreditNotesEnabled(h.ctx, s.owner, true);
    h.weclapp.writeFault = "forbidden";
    const denied = await cancelCaseOrder(h.ctx, s.agent, caseId, { confirm: true, orderId: "so-amz-1" });
    assert.equal(denied.state, "failed");
    assert.match(denied.error!, /403/);

    h.weclapp.writeFault = "reset";
    const unclear = await cancelCaseOrder(h.ctx, s.agent, caseId, { confirm: true, orderId: "so-amz-1" });
    assert.equal(unclear.state, "uncertain");
    h.weclapp.writeFault = "none";
    // The fake cancelled the order before the connection dropped; settle as "cancelled".
    h.weclapp.data.salesOrder.find((o) => o.id === "so-amz-1")!.status = "ORDER_CONFIRMATION_PRINTED";
    await code(cancelCaseOrder(h.ctx, s.agent, caseId, { confirm: true, orderId: "so-amz-1" }), "UNCERTAIN");
    await settleUncertainOrderCancel(h.ctx, s.agent, caseId, unclear.id, { confirm: true, outcome: "cancelled" });
    await code(cancelCaseOrder(h.ctx, s.agent, caseId, { confirm: true, orderId: "so-amz-1" }), "ALREADY_CANCELLED");
  });
});
