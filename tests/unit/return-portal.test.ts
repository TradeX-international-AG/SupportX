import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { OrderRecord } from "../../packages/core/contracts.ts";
import { canEnablePlugin, PLUGINS } from "../../packages/core/plugins.ts";
import { checkSelection, cleanComment, exchangeCheck, portalLines, returnableQuantity, returnWindow } from "../../packages/core/return-portal.ts";

const order = (over: Partial<OrderRecord> = {}): OrderRecord => ({
  provider: "weclapp", id: "o1", orderNumber: "A-1", orderDate: "2026-12-01T09:00:00Z", tags: [], invoices: [], retrievedAt: "2026-12-20T09:00:00Z",
  shipments: [{ id: "s1", statusHistory: [], shippingDate: "2026-12-02T09:00:00Z", items: [], parcels: [] }],
  lines: [
    { id: "l1", title: "Becher", quantity: 3, shippedQuantity: 3, returnedQuantity: 1, stock: { state: "read", quantity: 1 } },
    { id: "l2", title: "Set", quantity: 1, shippedQuantity: 1, stock: { state: "not_stocked" } },
    { id: "l3", title: "Teil vom Set", quantity: 1, shippedQuantity: 1, parentLineId: "l2" },
    { id: "l4", title: "Noch nicht versendet", quantity: 2, shippedQuantity: 0 },
  ],
  ...over,
});

describe("return portal rules", () => {
  it("offers shipped minus returned pieces, never set parts or unshipped lines", () => {
    assert.equal(returnableQuantity(order().lines[0]!), 2);
    assert.deepEqual(portalLines(order()).map((l) => [l.lineId, l.returnable, l.exchange]), [["l1", 2, "available"], ["l2", 1, "unknown"]]);
  });

  it("exchange: available only when the read stock covers the quantity; unknown stock is never available", () => {
    const [l1, l2] = order().lines;
    assert.equal(exchangeCheck(l1!, 1), "available");
    assert.equal(exchangeCheck(l1!, 2), "not_available");
    assert.equal(exchangeCheck(l2!, 1), "unknown");
    assert.equal(exchangeCheck({ id: "x", title: "x", quantity: 1, stock: { state: "failed" } }, 1), "unknown");
  });

  it("window counts from the last shipping date, else the order date, else not checkable", () => {
    const w = returnWindow(order(), 14, new Date("2026-12-16T09:00:00Z"))!;
    assert.equal(w.basis, "shipping");
    assert.equal(w.inside, true);
    assert.equal(returnWindow(order(), 14, new Date("2026-12-17T09:00:00Z"))!.inside, false);
    assert.equal(returnWindow(order({ shipments: [] }), 14, new Date("2026-12-10T09:00:00Z"))!.basis, "order");
    assert.equal(returnWindow(order({ shipments: [], orderDate: undefined }), 14, new Date()), null);
  });

  it("checks the choice against the order", () => {
    const o = order();
    assert.equal(checkSelection(o, [], { allowExchange: true }).ok, false);
    assert.equal(checkSelection(o, [{ lineId: "l3", quantity: 1, reason: "defect", wish: "refund" }], { allowExchange: true }).ok, false, "set part alone");
    assert.equal(checkSelection(o, [{ lineId: "l1", quantity: 3, reason: "defect", wish: "refund" }], { allowExchange: true }).ok, false, "more than may go back");
    assert.equal(checkSelection(o, [{ lineId: "l1", quantity: 1, reason: "defect", wish: "refund" }, { lineId: "l1", quantity: 1, reason: "defect", wish: "refund" }], { allowExchange: true }).ok, false, "same line twice");
    assert.equal(checkSelection(o, [{ lineId: "l1", quantity: 1, reason: "nope" as never, wish: "refund" }], { allowExchange: true }).ok, false);
    assert.equal(checkSelection(o, [{ lineId: "l1", quantity: 1, reason: "size", wish: "exchange" }], { allowExchange: false }).ok, false);
    const ok = checkSelection(o, [{ lineId: "l1", quantity: 2, reason: "size", wish: "exchange" }, { lineId: "l2", quantity: 1, reason: "dislike", wish: "refund" }], { allowExchange: true });
    assert.ok(ok.ok);
    assert.deepEqual(ok.items.map((i) => i.exchange), ["not_available", null]);
  });

  it("cleans the comment", () => {
    assert.equal(cleanComment(" a\u0000b\u0007 "), "ab");
    assert.equal(cleanComment("x".repeat(5000)).length, 2000);
  });

  it("only available plugins can be switched on; ids are unique and fit the database check", () => {
    assert.equal(canEnablePlugin("return_portal"), true);
    assert.equal(canEnablePlugin("whatsapp"), false);
    assert.equal(canEnablePlugin("unknown"), false);
    assert.equal(new Set(PLUGINS.map((p) => p.id)).size, PLUGINS.length);
    for (const p of PLUGINS) assert.match(p.id, /^[a-z][a-z0-9_]{1,40}$/);
  });
});
