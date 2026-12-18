import assert from "node:assert/strict";
import { after, afterEach, describe, it } from "node:test";
import { amazonOrderStatus } from "../../packages/services/amazon-orders.ts";
import { getAmazonListingSettings, saveAmazonListingConnection } from "../../packages/services/amazon-listings.ts";
import { ServiceError } from "../../packages/services/context.ts";
import { many } from "../../packages/storage/db.ts";
import { startFakeAmazon, type FakeAmazon } from "../../packages/testing/fake-amazon.ts";
import { closeDb, createHarness, seedWorkspace, type Harness } from "./harness.ts";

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
