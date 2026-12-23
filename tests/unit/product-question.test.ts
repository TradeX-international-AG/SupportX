import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { asinsFromText, buildProductFacts, marketplaceOfRelay } from "../../packages/core/product-question.ts";
import { AmazonListingsClient, parseCatalogItem } from "../../packages/connectors/amazon/listings.ts";

const catalogFixture = {
  asin: "B0013G3A7A",
  summaries: [{ marketplaceId: "A1PA6795UKMFR9", itemName: "Thymian Heilpflanzensaft 200 ml", brand: "Schoenenberger" }],
  attributes: {
    bullet_point: [{ value: "Bio-Qualität", marketplace_id: "A1PA6795UKMFR9" }, { value: "Ohne Alkohol", marketplace_id: "A1PA6795UKMFR9" }, { value: "Sans alcool", marketplace_id: "A13V1IB3VIYZZH" }],
    ingredients: [{ value: "100 % Presssaft aus frischem Thymiankraut", marketplace_id: "A1PA6795UKMFR9" }],
    item_volume: [{ value: 200, unit: "milliliters", marketplace_id: "A1PA6795UKMFR9" }],
    list_price: [{ value: 9.99, currency: "EUR" }],
  },
};

describe("product questions", () => {
  it("finds the ASIN in Amazon's buyer message and the marketplace of the relay", () => {
    assert.deepEqual(asinsFromText("Du hast eine Nachricht erhalten.\n\nASIN: B0013G3A7A\nNachricht:\n\nIst da alkohol drin"), ["B0013G3A7A"]);
    assert.deepEqual(asinsFromText("https://www.amazon.de/dp/B07XYZ1234?th=1"), ["B07XYZ1234"]);
    assert.deepEqual(asinsFromText("Bestellung 303-7646303-8568341"), []);
    assert.equal(marketplaceOfRelay("abc+x@marketplace.amazon.de"), "A1PA6795UKMFR9");
    assert.equal(marketplaceOfRelay("abc@marketplace.amazon.co.uk"), "A1F83G8C2ARO7P");
    assert.equal(marketplaceOfRelay("kunde@example.invalid"), null);
  });

  it("reads only the buyer-relevant attributes of the own marketplace", () => {
    const item = parseCatalogItem(catalogFixture, "A1PA6795UKMFR9");
    assert.equal(item.itemName, "Thymian Heilpflanzensaft 200 ml");
    assert.equal(item.brand, "Schoenenberger");
    assert.deepEqual(item.details.map((d) => d.key), ["bullet_point", "ingredients", "item_volume"]);
    assert.equal(item.details[0]!.text, "Bio-Qualität | Ohne Alkohol");
    assert.equal(item.details[2]!.text, "200 milliliters");
    const facts = buildProductFacts([item], "Amazon-Katalog", "2026-12-21T00:00:00Z");
    assert.equal(facts[0]!.id, "product.1");
    assert.match(facts.find((f) => f.id === "product.1.ingredients")!.text, /Presssaft/);
    assert.ok(!facts.some((f) => /9\.99/.test(f.text)), "no price in the facts");
  });

  it("says so when the catalog has nothing to cite", () => {
    const facts = buildProductFacts([{ asin: "B000000001", details: [] }], "Amazon-Katalog", "2026-12-21T00:00:00Z");
    assert.equal(facts.at(-1)!.id, "product.1.empty");
  });

  it("asks Amazon's Catalog Items API read-only and treats 404 as unknown", async () => {
    const calls: string[] = [];
    const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      calls.push(`${init?.method ?? "GET"} ${url.pathname}${url.search}`);
      if (url.pathname === "/auth/o2/token") return new Response(JSON.stringify({ access_token: "t", expires_in: 3600 }), { status: 200, headers: { "content-type": "application/json" } });
      if (url.pathname.endsWith("/B0013G3A7A")) return new Response(JSON.stringify(catalogFixture), { status: 200, headers: { "content-type": "application/json" } });
      return new Response(JSON.stringify({ errors: [{ code: "NOT_FOUND" }] }), { status: 404, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    const client = new AmazonListingsClient({ region: "eu", sellerId: "S1", clientId: "c", clientSecret: "s", refreshToken: "r", allowTestEndpoints: false, fetchImpl });
    const item = await client.getCatalogItem("B0013G3A7A", "A1PA6795UKMFR9");
    assert.equal(item?.asin, "B0013G3A7A");
    assert.equal(await client.getCatalogItem("B000000404", "A1PA6795UKMFR9"), null);
    assert.equal(await client.getCatalogItem("not-an-asin", "A1PA6795UKMFR9"), null);
    assert.ok(calls.some((c) => c === "GET /catalog/2022-04-01/items/B0013G3A7A?marketplaceIds=A1PA6795UKMFR9&includedData=summaries%2Cattributes"));
    assert.ok(calls.every((c) => c.startsWith("GET ") || c.startsWith("POST /auth/o2/token")));
  });
});
