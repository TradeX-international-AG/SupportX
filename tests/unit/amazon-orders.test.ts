import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { AmazonOrdersClient, AmazonOrdersError, MAX_ORDER_PAGES, parseAmazonOrder, parseAmazonOrderItems, shippedFromStatus } from "../../packages/connectors/amazon/orders.ts";
import { startFakeAmazon, type FakeAmazon } from "../../packages/testing/fake-amazon.ts";

const APP = { sellerId: "TESTSELLER", clientId: "test-client", clientSecret: "test-secret", refreshToken: "test-refresh" };
const ID = "302-0000000-0000001", DE = "A1PA6795UKMFR9";
let fake: FakeAmazon | undefined;
afterEach(async () => { await fake?.close(); fake = undefined; });
const fails = (p: Promise<unknown>, code: string) => assert.rejects(p, (e: AmazonOrdersError) => e.code === code);
async function setup() {
  fake = await startFakeAmazon({ ...APP, listings: [], orders: [1, 2, 3].map((n) => ({
    orderId: `302-0000000-000000${n}`, status: "PartiallyShipped", fulfillmentChannel: "MFN", marketplaceId: DE, currency: "EUR",
    purchaseDate: "2026-12-01T10:00:00Z", lastUpdateDate: "2026-12-02T10:00:00Z", latestShipDate: "2026-12-03T10:00:00Z",
    items: [1, 2, 3].map((i) => ({ orderItemId: String(i), sku: `SKU-${i}`, title: "Synthetic", quantity: 2, quantityShipped: 1, itemPrice: "10.00" })),
  })) });
  fake.orderPageSize = 1;
  const waits: number[] = [];
  const config = { ...APP, region: "eu" as const, apiBaseUrl: fake.url, tokenUrl: fake.tokenUrl, allowTestEndpoints: true, wait: async (ms: number) => { waits.push(ms); } };
  return { f: fake, client: new AmazonOrdersClient(config), waits, config };
}
describe("Amazon Orders v0 (synthetic contracts)", () => {
  it("parses only approved fields and all shipment states", () => {
    const raw = { AmazonOrderId: ID, OrderStatus: "Shipped", FulfillmentChannel: "AFN", MarketplaceId: DE,
      PurchaseDate: "purchase", LastUpdateDate: "update", EarliestShipDate: "early", LatestShipDate: "late", LatestDeliveryDate: "delivery", ShipServiceLevel: "Standard",
      BuyerInfo: { BuyerEmail: "private" }, ShippingAddress: { Name: "private" }, OrderTotal: { Amount: "private" } };
    assert.deepEqual(parseAmazonOrder(raw), { orderId: ID, status: "Shipped", fulfillmentChannel: "AFN", marketplaceId: DE, purchaseDate: "purchase", lastUpdateDate: "update", earliestShipDate: "early", latestShipDate: "late", latestDeliveryDate: "delivery", shipServiceLevel: "Standard", shipped: "ja" });
    assert.deepEqual(parseAmazonOrderItems([{ SellerSKU: "sku", ASIN: "asin", QuantityOrdered: 2, QuantityShipped: 1, BuyerInfo: "private", ItemPrice: "private" }]), [{ sku: "sku", asin: "asin", quantityOrdered: 2, quantityShipped: 1 }]);
    assert.deepEqual(["Shipped", "InvoiceUnconfirmed", "PartiallyShipped", "Unshipped", "Canceled", "Pending", "PendingAvailability", "Unfulfillable"].map(shippedFromStatus), ["ja", "ja", "teilweise", "nein", "storniert", "offen (Pending)", "offen (Pending)", "nein"]);
    assert.throws(() => shippedFromStatus("FutureStatus"), AmazonOrdersError);
    assert.throws(() => parseAmazonOrder({}), AmazonOrdersError);
    assert.throws(() => parseAmazonOrderItems([{}]), AmazonOrdersError);
  });
  it("follows order and item pages, preserves filters, and never writes to SP-API", async () => {
    const { f, client } = await setup();
    const orders = await client.getOrders({ marketplaceIds: [DE], lastUpdatedAfter: "2026-12-01", orderStatuses: ["PartiallyShipped"] });
    assert.equal(orders.length, 3);
    assert.equal((await client.getOrderItems(ID)).length, 3);
    assert.equal((await client.getOrder(ID))?.shipped, "teilweise");
    assert.doesNotMatch(JSON.stringify(orders), /Buyer|Address|OrderTotal|synthetic-buyer/);
    const pages = f.requests.filter((r) => r.path.startsWith("/orders/v0/orders?"));
    assert.equal(pages.length, 3);
    assert.ok(pages.every((r) => r.path.includes("LastUpdatedAfter=") && r.path.includes("OrderStatuses=")));
    assert.ok(f.requests.every((r) => r.method === "GET" || r.path === "/auth/o2/token"));
    assert.equal((await client.getOrders({ marketplaceIds: [DE], amazonOrderIds: [ID] })).length, 1);
    await fails(client.getOrders({ marketplaceIds: [DE], createdAfter: "2026-12-01", maxPages: 1 }), "PAGE_LIMIT");
    await fails(client.getOrders({ marketplaceIds: [DE], createdAfter: "2026-12-01", maxPages: MAX_ORDER_PAGES + 1 }), "INVALID");
    await fails(client.getOrders({ marketplaceIds: [DE] }), "INVALID");
  });
  it("retries 429 with provider delays, stops after four attempts and sanitizes errors", async () => {
    const { f, client, waits } = await setup();
    f.orderResponses.push({ status: 429, retryAfter: "3", rateLimit: "0.25" }, { status: 429, retryAfter: "5" });
    assert.ok(await client.getOrder(ID));
    assert.deepEqual(waits, [4000, 5000]);
    f.orderResponses.push(...Array.from({ length: 4 }, () => ({ status: 429, rateLimit: "100" })));
    await fails(client.getOrder(ID), "RATE_LIMIT");
    assert.deepEqual(waits.slice(2), [1000, 2000, 4000]);
    f.orderResponses.push({ status: 403 });
    await assert.rejects(client.getOrder(ID), (e: AmazonOrdersError) => e.code === "FORBIDDEN" && /Inventory and Order Tracking/.test(e.message) && !e.message.includes("synthetic-buyer"));
    assert.equal(await client.getOrder("302-0000000-9999999"), null);
    await fails(client.getOrderItems("302-0000000-9999999"), "NOT_FOUND");
    f.orderResponses.push({ status: 429, retryAfter: "999999" });
    await fails(client.getOrder(ID), "RATE_LIMIT");
  });
  it("rejects unsafe endpoints, mismatched identities and looping pagination", async () => {
    const { config } = await setup();
    assert.throws(() => new AmazonOrdersClient({ ...config, apiBaseUrl: "https://example.invalid" }), /Nicht erlaubter Endpunkt/);
    const client = new AmazonOrdersClient({ ...config, fetchImpl: async (url) => new Response(JSON.stringify(String(url).includes("/auth/") ? { access_token: "synthetic" } : { payload: { AmazonOrderId: "302-0000000-0000002", OrderStatus: "Shipped", MarketplaceId: DE, Orders: [], NextToken: "same" } })) });
    await fails(client.getOrder(ID), "WRONG_ACCOUNT");
    await fails(client.getOrderItems(ID), "WRONG_ACCOUNT");
    await fails(client.getOrders({ marketplaceIds: [DE], createdAfter: "2026-01-01" }), "PAGE_LIMIT");
  });
});
