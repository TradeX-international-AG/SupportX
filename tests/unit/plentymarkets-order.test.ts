import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isChildOf, mapPlentyOrder, originOrderId } from "../../packages/connectors/plentymarkets/adapter.ts";
import { returnSummary, returnStatusText } from "../../packages/core/returns.ts";

const eur = (priceGross: number) => [{ isSystemCurrency: true, currency: "EUR", priceGross }];
const sales = {
  id: 2001, typeId: 1, statusId: 7, referrerId: 4.01,
  properties: [{ typeId: 7, value: "028-1111111-2222222" }],
  amounts: [{ isSystemCurrency: true, currency: "EUR", invoiceTotal: 40 }],
  orderItems: [
    { id: 1, typeId: 2, itemVariationId: 10, quantity: 1, orderItemName: "Geschenkset", amounts: eur(30) },
    { id: 2, typeId: 3, itemVariationId: 11, quantity: 1, orderItemName: "Tee aus dem Set", amounts: eur(0), references: [{ orderItemId: 2, referenceOrderItemId: 1, referenceType: "bundle" }] },
    { id: 3, typeId: 4, quantity: 1, orderItemName: "Gutschein -5 €", amounts: eur(-5) },
    { id: 4, typeId: 7, quantity: 1, orderItemName: "Nachnahmegebühr", amounts: eur(2) },
    { id: 5, typeId: 6, quantity: 1, orderItemName: "Versand", amounts: eur(4.9) },
  ],
};

describe("plentymarkets order mapping", () => {
  it("keeps only goods as lines and links bundle components to their bundle", () => {
    const o = mapPlentyOrder(sales, "2026-12-01T00:00:00Z");
    assert.deepEqual(o.lines.map((l) => [l.id, l.title, l.parentLineId]), [["1", "Geschenkset", undefined], ["2", "Tee aus dem Set", "1"]]);
    assert.equal(o.shippingGrossAmount, 4.9);
    assert.equal(o.returns, undefined, "children not read: no return statement");
  });

  it("attaches returns and credit notes only when they point to the order", () => {
    const ret = { id: 2002, typeId: 3, statusId: 9, referrerId: 4.01, properties: sales.properties, orderReferences: [{ originOrderId: 2001, referenceOrderId: 2001, referenceType: "parent" }] };
    const other = { ...ret, id: 2003, orderReferences: [{ originOrderId: 1999, referenceOrderId: 1999, referenceType: "parent" }] };
    const noRefs = { id: 2004, typeId: 4, referrerId: 4.01, properties: sales.properties };
    const anotherSalesOrder = { ...sales, id: 2005 };
    assert.equal(isChildOf(ret, sales), true);
    assert.equal(isChildOf(other, sales), false, "references win over the shared number");
    assert.equal(isChildOf(noRefs, sales), true, "without references: same marketplace number and channel");
    assert.equal(isChildOf(anotherSalesOrder, sales), false, "a sales order is never a child");
    assert.equal(originOrderId(ret), "2001");

    const o = mapPlentyOrder(sales, "2026-12-01T00:00:00Z", { children: [ret, noRefs] });
    assert.equal(o.returns?.length, 1);
    assert.equal(o.invoices.filter((i) => i.type === "CREDIT_NOTE").length, 1);
    const rs = returnSummary(o);
    assert.equal(rs.state, "announced");
    assert.match(rs.advice, /In plentymarkets gibt es die Retoure 2002 \(\[9\] Retoure\)/);
    assert.match(rs.advice, /Gutschrift Gutschrift-Auftrag 2004/);
    assert.equal(returnStatusText(o.returns![0]!.erpStatus!), "[9] Retoure");
  });

  it("names plentymarkets in the return texts and reports an incomplete search", () => {
    const o = mapPlentyOrder(sales, "2026-12-01T00:00:00Z", { children: [], childrenError: "Retouren konnten nicht gelesen werden." });
    const rs = returnSummary(o);
    assert.equal(rs.state, "unknown");
    assert.match(rs.advice, /Bitte in plentymarkets nachsehen/);
    assert.equal(returnSummary(mapPlentyOrder(sales, "x", { children: [] })).advice, "In plentymarkets ist zu dieser Bestellung keine Retoure angelegt.");
  });
});
