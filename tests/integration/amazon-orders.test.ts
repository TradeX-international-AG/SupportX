import assert from "node:assert/strict";
import { after, afterEach, describe, it } from "node:test";
import { buildServer } from "../../apps/server/app.ts";
import { caseMarketplaceOrderInfo, lookupCaseMarketplaceOrder } from "../../packages/services/marketplace-orders.ts";
import { amazonOrderAccounts, amazonOrderStatus } from "../../packages/services/amazon-orders.ts";
import { getAmazonListingSettings, saveAmazonListingConnection } from "../../packages/services/amazon-listings.ts";
import { ServiceError } from "../../packages/services/context.ts";
import { many } from "../../packages/storage/db.ts";
import { startFakeAmazon, type FakeAmazon } from "../../packages/testing/fake-amazon.ts";
import { caseByThread, loadDemoMails, syncAndDrain, closeDb, createHarness, seedWorkspace, type Harness } from "./harness.ts";

const APP = { sellerId: "A1TESTSELLER01", clientId: "amzn1.application-oa2-client.test0000000000000000", clientSecret: "amzn1.oa2-cs.v1.test-secret-value", refreshToken: "Atzr|test-refresh-token-value" };
const DE = "A1PA6795UKMFR9", ID = "302-0000000-0000001";
let h: Harness | undefined;
const fakes: FakeAmazon[] = [];
afterEach(async () => { await h?.close(); h = undefined; for (const f of fakes.splice(0)) await f.close(); });
after(closeDb);
const fails = (p: Promise<unknown>, code: string) => assert.rejects(p, (e: ServiceError) => e.code === code);
async function setup() {
  h = await createHarness();
  const s = await seedWorkspace(h);
  const f = await startFakeAmazon({ ...APP, listings: [], orders: [{ orderId: ID, status: "Shipped", fulfillmentChannel: "MFN", marketplaceId: DE, currency: "EUR", latestShipDate: "2026-12-19T13:00:00Z", items: [] }] });
  fakes.push(f);
  await saveAmazonListingConnection(h.ctx, s.owner, { ...APP, region: "eu", marketplaceIds: [DE], apiBaseUrl: f.url, tokenUrl: f.tokenUrl });
  const accountId = (await getAmazonListingSettings(h.ctx, s.owner)).accounts[0]!.id;
  return { h, s, f, accountId };
}
describe("Amazon-Bestellstatus: Konto, Arbeitsbereich und Audit", () => {
  it("reads for viewers, deduplicates, reports unknown orders and audits identifiers only", async () => {
    const { h, s, f, accountId } = await setup();
    const result = await amazonOrderStatus(h.ctx, s.viewer, { orderIds: [ID, ` ${ID} `, "302-0000000-9999999"] });
    assert.equal(result.account.id, accountId);
    assert.equal(result.results.length, 2);
    const first = result.results[0]!;
    assert.ok(first.ok);
    assert.equal(first.order.shipped, "ja");
    assert.equal(first.order.latestShipDate, "2026-12-19T13:00:00Z");
    assert.equal(result.results[1]!.ok, false);
    assert.ok(!result.results[1]!.ok && result.results[1]!.code === "NOT_FOUND");
    assert.equal(f.requests.filter((r) => r.path === `/orders/v0/orders/${ID}`).length, 1);
    const events = await many<{ details: unknown }>(h.ctx.db, "SELECT details FROM audit_events WHERE workspace_id = $1 AND action = 'amazon.order_status_read'", [s.workspaceId]);
    assert.deepEqual(events.map((e) => e.details), [{ results: [{ orderId: ID, outcome: "ok" }, { orderId: "302-0000000-9999999", outcome: "NOT_FOUND" }] }]);
    assert.doesNotMatch(JSON.stringify({ result, events }), /Buyer|Address|OrderTotal|synthetic-buyer|Teststraße/);
    assert.ok(f.requests.every((r) => r.method === "GET" || r.path === "/auth/o2/token"));
  });
  it("rejects workers and invalid input before accessing Amazon", async () => {
    const { h, s, f } = await setup();
    const before = f.requests.length;
    await fails(amazonOrderStatus(h.ctx, { type: "worker", workspaceId: s.workspaceId }, { orderIds: [ID] }), "FORBIDDEN");
    for (const orderIds of [[], ["bad"], Array.from({ length: 51 }, () => ID)]) await fails(amazonOrderStatus(h.ctx, s.agent, { orderIds }), "INVALID");
    assert.equal(f.requests.length, before);
  });
  it("reports incomplete credentials as NOT_CONNECTED before accessing Amazon", async () => {
    const { h, s, f, accountId } = await setup();
    await h.ctx.db.query("UPDATE amazon_listing_connections SET client_id = ' ' WHERE id = $1", [accountId]);
    const before = f.requests.length;
    await assert.rejects(amazonOrderStatus(h.ctx, s.agent, { accountId, orderIds: [ID] }),
      (error: unknown) => error instanceof ServiceError && error.status === 409 && error.code === "NOT_CONNECTED" && error.message === "Amazon-Zugangsdaten unvollständig.");
    assert.equal(f.requests.length, before);
  });
  it("reports unsafe endpoints as NOT_CONNECTED before accessing Amazon", async () => {
    const { h, s, f, accountId } = await setup();
    await h.ctx.db.query("UPDATE amazon_listing_connections SET api_base_url = 'https://example.invalid' WHERE id = $1", [accountId]);
    const before = f.requests.length;
    await assert.rejects(amazonOrderStatus(h.ctx, s.agent, { accountId, orderIds: [ID] }),
      (error: unknown) => error instanceof ServiceError && error.status === 409 && error.code === "NOT_CONNECTED" && /Nicht erlaubter Endpunkt/.test(error.message));
    assert.equal(f.requests.length, before);
  });
  it("stops accessing Amazon for remaining orders after exhausting rate-limit retries", async () => {
    const { h, s, f } = await setup();
    const secondId = "302-0000000-0000002";
    f.orders.push({ ...f.orders[0]!, orderId: secondId });
    f.orderResponses.push(...Array.from({ length: 4 }, () => ({ status: 429, rateLimit: "100" })));
    const before = f.requests.length;
    const result = await amazonOrderStatus(h.ctx, s.agent, { orderIds: [ID, secondId] });
    assert.deepEqual(result.results.map((r) => ({ orderId: r.orderId, outcome: r.ok ? "ok" : r.code })),
      [{ orderId: ID, outcome: "RATE_LIMIT" }, { orderId: secondId, outcome: "RATE_LIMIT" }]);
    assert.deepEqual(f.requests.slice(before).filter((r) => r.path !== "/auth/o2/token").map((r) => r.path),
      Array.from({ length: 4 }, () => `/orders/v0/orders/${ID}`));
    const events = await many<{ details: unknown }>(h.ctx.db, "SELECT details FROM audit_events WHERE workspace_id = $1 AND action = 'amazon.order_status_read'", [s.workspaceId]);
    assert.deepEqual(events.map((e) => e.details), [{ results: [{ orderId: ID, outcome: "RATE_LIMIT" }, { orderId: secondId, outcome: "RATE_LIMIT" }] }]);
  });
  it("cannot see or use another workspace's account", async () => {
    const { h, s, f, accountId } = await setup();
    const other = await seedWorkspace(h, "Anderer Arbeitsbereich");
    assert.equal((await getAmazonListingSettings(h.ctx, other.owner)).accounts.length, 0);
    const before = f.requests.length;
    await fails(amazonOrderStatus(h.ctx, other.owner, { accountId, orderIds: [ID] }), "ACCOUNT_NOT_FOUND");
    await fails(amazonOrderStatus(h.ctx, other.owner, { orderIds: [ID] }), "NOT_CONNECTED");
    assert.equal(f.requests.length, before);
    assert.ok((await amazonOrderStatus(h.ctx, s.agent, { accountId, orderIds: [ID] })).results[0]!.ok);
  });
  it("requires a choice for two accounts with the same order number and contacts only that account", async () => {
    const { h, s, f, accountId } = await setup();
    const secondApp = { ...APP, sellerId: "A1TESTSELLER02", refreshToken: "Atzr|second-test-refresh" };
    const second = await startFakeAmazon({ ...secondApp, listings: [], orders: [{ ...f.orders[0]!, status: "Unshipped" }] });
    fakes.push(second);
    await saveAmazonListingConnection(h.ctx, s.owner, { ...secondApp, region: "eu", marketplaceIds: [DE], apiBaseUrl: second.url, tokenUrl: second.tokenUrl });
    const secondId = (await getAmazonListingSettings(h.ctx, s.owner)).accounts.find((a) => a.id !== accountId)!.id;
    const before = f.requests.length;
    await fails(amazonOrderStatus(h.ctx, s.agent, { orderIds: [ID] }), "ACCOUNT_REQUIRED");
    const result = (await amazonOrderStatus(h.ctx, s.agent, { accountId: secondId, orderIds: [ID] })).results[0]!;
    assert.ok(result.ok);
    assert.equal(result.order.shipped, "nein");
    assert.equal(f.requests.length, before);
    assert.equal(second.requests.filter((r) => r.path === `/orders/v0/orders/${ID}`).length, 1);
  });
  it("distinguishes forbidden, rate-limited, unknown and wrong-marketplace results", async () => {
    const { h, s, f } = await setup();
    const lookup = async () => (await amazonOrderStatus(h.ctx, s.agent, { orderIds: [ID] })).results[0]!;
    for (const [status, code] of [[403, "FORBIDDEN"], [429, "RATE_LIMIT"], [404, "NOT_FOUND"]] as const) {
      f.orderResponses.push({ status, retryAfter: "999999" });
      const result = await lookup();
      assert.ok(!result.ok);
      assert.equal(result.code, code);
      assert.doesNotMatch(result.message, /synthetic-buyer/);
    }
    f.orders[0]!.marketplaceId = "A13V1IB3VIYZZH";
    const result = await lookup();
    assert.ok(!result.ok);
    assert.equal(result.code, "WRONG_ACCOUNT");
  });
});


describe("Amazon-Bestellstatus: Fallansicht und SendX API", () => {
  it("loads local account choices without Amazon and reads all detail fields only on request", async () => {
    const { h, s, f, accountId } = await setup();
    Object.assign(f.orders[0]!, { purchaseDate: "2026-12-17T10:00:00Z", lastUpdateDate: "2026-12-18T10:00:00Z", earliestShipDate: "2026-12-18T12:00:00Z", latestDeliveryDate: "2026-12-22T18:00:00Z", shipServiceLevel: "Standard",
      items: [{ orderItemId: "i1", sku: "SKU-1", title: "Synthetic item", quantity: 3, quantityShipped: 2, itemPrice: "10.00" }] });
    loadDemoMails(h.graph);
    await syncAndDrain(h, s);
    const c = await caseByThread(h, s, "conv-amazon-wismo");
    const before = f.requests.length;
    const info = await caseMarketplaceOrderInfo(h.ctx, s.viewer, c.id);
    assert.equal(info.available, true);
    assert.equal(info.accounts?.[0]?.id, accountId);
    assert.equal((await amazonOrderAccounts(h.ctx, s.viewer))[0]?.id, accountId);
    assert.equal(f.requests.length, before);
    const result = await lookupCaseMarketplaceOrder(h.ctx, s.viewer, c.id, { orderId: ID, accountId });
    assert.equal(result.order?.fulfillmentChannel, "FBM");
    assert.equal(result.order?.createdAt, f.orders[0]!.purchaseDate);
    assert.equal(result.order?.updatedAt, f.orders[0]!.lastUpdateDate);
    assert.equal(result.order?.earliestShipDate, f.orders[0]!.earliestShipDate);
    assert.equal(result.order?.latestShipDate, f.orders[0]!.latestShipDate);
    assert.equal(result.order?.latestDeliveryDate, f.orders[0]!.latestDeliveryDate);
    assert.equal(result.order?.shipServiceLevel, "Standard");
    assert.equal(result.order?.lines[0]?.sku, "SKU-1");
    assert.equal(result.order?.lines[0]?.quantity, 3);
    assert.equal(result.order?.lines[0]?.quantityShipped, 2);
    assert.doesNotMatch(JSON.stringify(result), /Buyer|Address|OrderTotal|synthetic-buyer|Teststraße/);
    const other = await seedWorkspace(h, "Andere");
    const count = f.requests.length;
    await fails(lookupCaseMarketplaceOrder(h.ctx, other.owner, c.id, { orderId: ID }), "NOT_FOUND");
    await fails(lookupCaseMarketplaceOrder(h.ctx, { type: "worker", workspaceId: s.workspaceId }, c.id, { orderId: ID }), "FORBIDDEN");
    assert.equal(f.requests.length, count);
    for (const [status, code] of [[403, "FORBIDDEN"], [429, "RATE_LIMIT"], [404, "NOT_FOUND"]] as const) {
      f.orderResponses.push({ status, retryAfter: "999999" });
      await fails(lookupCaseMarketplaceOrder(h.ctx, s.agent, c.id, { orderId: ID }), code);
    }
    f.orders[0]!.marketplaceId = "WRONG";
    await fails(lookupCaseMarketplaceOrder(h.ctx, s.agent, c.id, { orderId: ID }), "WRONG_ACCOUNT");
  });
  it("validates SendX requests, enforces workspace access, and returns per-order failures", async () => {
    const { h, s, f, accountId } = await setup();
    const other = await seedWorkspace(h, "Andere");
    const app = await buildServer(h.ctx);
    try {
      const login = await app.inject({ method: "POST", url: "/api/login", headers: { "x-supportx-request": "1" }, payload: { email: s.agentEmail, password: "test-passwort-123" } });
      assert.equal(login.statusCode, 200);
      const headers = { cookie: String(login.headers["set-cookie"]).split(";")[0]!, "x-supportx-request": "1" };
      const url = `/api/w/${s.workspaceId}/sendx/amazon-status`;
      const before = f.requests.length;
      const accounts = await app.inject({ method: "GET", url: `/api/w/${s.workspaceId}/amazon-orders/accounts`, headers });
      assert.equal(accounts.statusCode, 200);
      assert.deepEqual(accounts.json(), await amazonOrderAccounts(h.ctx, s.agent));
      assert.equal(f.requests.length, before);
      assert.equal((await app.inject({ method: "POST", url, headers: { "x-supportx-request": "1" }, payload: { orderIds: [ID] } })).statusCode, 401);
      for (const orderIds of [[], ["bad"], Array.from({ length: 51 }, () => ID)]) {
        assert.equal((await app.inject({ method: "POST", url, headers, payload: { orderIds } })).statusCode, 400);
      }
      assert.equal((await app.inject({ method: "POST", url: `/api/w/${other.workspaceId}/sendx/amazon-status`, headers, payload: { orderIds: [ID], accountId } })).statusCode, 404);
      assert.equal(f.requests.length, before);
      const response = await app.inject({ method: "POST", url, headers, payload: { orderIds: [ID, "302-0000000-9999999"], accountId } });
      assert.equal(response.statusCode, 200);
      assert.equal(response.json().results[0].order.shipped, "ja");
      assert.equal(response.json().results[1].code, "NOT_FOUND");
      assert.ok(!f.requests.some((r) => r.path.endsWith("/orderItems")), "SendX requests status only");
    } finally { await app.close(); }
  });
});
