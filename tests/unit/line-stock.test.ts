import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { mapPlentyOrder, plentyItemUrl, variationFact } from "../../packages/connectors/plentymarkets/adapter.ts";
import { mapOrder, weclappArticleUrl, WeclappOrderProvider } from "../../packages/connectors/weclapp/adapter.ts";
import { DEMO, demoWeclappData } from "../../packages/testing/demo-data.ts";
import { startFakeWeclapp, type FakeWeclapp } from "../../packages/testing/fake-weclapp.ts";
import { safeArticleHref, stockLabel } from "../../apps/web/src/line-stock.ts";

const fmt = (iso: string) => iso.slice(0, 10);

describe("stock and article link per position", () => {
  describe("weclapp", () => {
    let fake: FakeWeclapp;
    before(async () => { fake = await startFakeWeclapp(demoWeclappData(), { token: DEMO.weclappToken }); });
    after(() => fake.close());

    it("sums warehouseStock over all storage places and links the article", async () => {
      const provider = new WeclappOrderProvider({ baseUrl: fake.baseUrl, apiToken: DEMO.weclappToken, searchFields: ["orderNumberAtCustomer"], allowTestEndpoints: true });
      const found = await provider.findOrders([{ value: "302-1234567-7654321", kind: "order" }], { field: "none", value: "" });
      assert.equal(found.status, "unique");
      if (found.status !== "unique") return;
      const [teapot, strainer] = found.order.lines;
      assert.deepEqual(teapot!.stock, { state: "read", quantity: 15 });
      assert.deepEqual(strainer!.stock, { state: "read", quantity: 40 });
      assert.equal(teapot!.articleUrl, `${new URL(fake.baseUrl).origin}/webapp/view/products/articles/ArticleDetail.page?entityId=ART-soi-1`);
      // One stock request for all articles of the order, read only.
      const stockCalls = fake.requests.filter((r) => r.includes("/warehouseStock"));
      assert.ok(stockCalls.length >= 1 && stockCalls.every((r) => r.startsWith("GET ")));
      assert.match(decodeURIComponent(stockCalls[0]!), /articleId-in=\[ART-soi-1,ART-soi-2\]/);
    });

    it("no stock row means 0; a failed read and a non-stock article are named, not guessed", () => {
      const order = { id: "1", orderItems: [
        { id: "a", title: "Ohne Lagerzeile", articleId: "11", quantity: "1" },
        { id: "b", title: "Dienstleistung", articleId: "12", quantity: "1" },
        { id: "c", title: "Freitext", quantity: "1" },
      ] };
      const articles = [{ id: "11", articleType: "STORABLE" }, { id: "12", articleType: "SERVICE" }];
      const read = mapOrder(order, [], [], "2026-12-02T10:00:00Z", articles, undefined, true, undefined, { stock: new Map(), apiBaseUrl: "https://firma.weclapp.com/webapp/api/v2" });
      assert.deepEqual(read.lines.map((l) => l.stock), [{ state: "read", quantity: 0 }, { state: "not_stocked" }, undefined]);
      assert.equal(read.lines[0]!.articleUrl, "https://firma.weclapp.com/webapp/view/products/articles/ArticleDetail.page?entityId=11");
      assert.equal(read.lines[2]!.articleUrl, undefined);
      const failed = mapOrder(order, [], [], "2026-12-02T10:00:00Z", articles, undefined, true, undefined, { stock: "failed" });
      assert.deepEqual(failed.lines.map((l) => l.stock), [{ state: "failed" }, { state: "not_stocked" }, undefined]);
      assert.equal(failed.lines[0]!.articleUrl, undefined, "no link without the connection address");
      assert.equal(weclappArticleUrl("https://firma.weclapp.com/webapp/api/v2", "1/../x"), undefined);
    });
  });

  describe("plentymarkets", () => {
    it("uses netStock over all warehouses, physical stock beside it, and links item + variation", () => {
      const order = { id: 7, orderItems: [
        { id: 1, typeId: 1, itemVariationId: 2001, quantity: 1, orderItemName: "Tee" },
        { id: 2, typeId: 1, itemVariationId: 2002, quantity: 1, orderItemName: "Kanne" },
        { id: 3, typeId: 1, itemVariationId: 2003, quantity: 1, orderItemName: "Unbekannt" },
      ] };
      const variations = new Map([
        ["2001", variationFact({ id: 2001, itemId: 500, stock: [{ warehouseId: 1, netStock: 8, physicalStock: 10 }, { warehouseId: 2, netStock: 2, physicalStock: 2 }] })],
        ["2002", variationFact({ id: 2002, itemId: 501, stock: [] })],
      ]);
      const o = mapPlentyOrder(order, "2026-12-02T10:00:00Z", { variations, baseUrl: "https://shop.plentymarkets-cloud01.com" });
      assert.deepEqual(o.lines.map((l) => l.stock), [{ state: "read", quantity: 10, physical: 12 }, { state: "read", quantity: 0 }, { state: "failed" }]);
      assert.equal(o.lines[0]!.articleUrl, "https://shop.plentymarkets-cloud01.com/plenty/terra/item/item/500/variation/2001");
      assert.equal(o.lines[2]!.articleUrl, undefined, "no item id, no link");
      assert.equal(mapPlentyOrder(order, "x", { variations: "failed" }).lines[0]!.stock?.state, "failed");
      assert.equal(mapPlentyOrder(order, "x").lines[0]!.stock, undefined, "not read: nothing shown");
      assert.equal(plentyItemUrl("https://a.plentymarkets-cloud01.com", "5", "x"), undefined);
    });
  });

  describe("label in the case view", () => {
    it("shows the number, warns at zero and says when it was read", () => {
      const ok = stockLabel({ state: "read", quantity: 15 }, "weclapp", "2026-12-02T10:00:00Z", fmt)!;
      assert.equal(ok.text, "Bestand 15");
      assert.equal(ok.tone, "ok");
      assert.match(ok.title, /Stand weclapp 2026-12-02, über alle Lager/);
      assert.equal(stockLabel({ state: "read", quantity: 0 }, "weclapp", "x", fmt)!.tone, "warn");
      assert.equal(stockLabel({ state: "read", quantity: 10, physical: 12 }, "plentymarkets", "x", fmt)!.text, "Bestand 10 (12 im Lager)");
      assert.equal(stockLabel({ state: "not_stocked" }, "weclapp", "x", fmt)!.text, "kein Lagerartikel");
      assert.equal(stockLabel({ state: "failed" }, "weclapp", "x", fmt)!.text, "Bestand nicht lesbar");
      assert.equal(stockLabel(undefined, "weclapp", "x", fmt), null);
      assert.equal(stockLabel({ state: "read", quantity: 2.5 }, "weclapp", "x", fmt)!.text, "Bestand 2,5");
    });

    it("renders only http(s) article links", () => {
      assert.equal(safeArticleHref("javascript:alert(1)"), null);
      assert.equal(safeArticleHref("https://x.weclapp.com/a?b=1"), "https://x.weclapp.com/a?b=1");
      assert.equal(safeArticleHref(undefined), null);
    });
  });
});
