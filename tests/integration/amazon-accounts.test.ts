import assert from "node:assert/strict";
import { after, afterEach, describe, it } from "node:test";
import { closeAmazonOffer, getAmazonListingSettings, lookupAmazonListing, renameAmazonAccount, saveAmazonListingConnection, setAmazonRefundsEnabled, deleteAmazonListingConnection } from "../../packages/services/amazon-listings.ts";
import { completeAmazonConsent, continueAmazonConsent, startAmazonConsent } from "../../packages/services/amazon-oauth.ts";
import { checkAmazonRefund, issueAmazonRefund, lookupAmazonRefundOrder } from "../../packages/services/amazon-refunds.ts";
import { getCase } from "../../packages/services/cases.ts";
import type { ServiceError } from "../../packages/services/context.ts";
import { one } from "../../packages/storage/db.ts";
import { startFakeAmazon, type FakeAmazon } from "../../packages/testing/fake-amazon.ts";
import { caseByThread, closeDb, createHarness, loadDemoMails, seedWorkspace, syncAndDrain, type Harness } from "./harness.ts";

// Synthetic identifiers only: two seller accounts of one merchant.
const SHOP_A = { sellerId: "A1TESTSELLERAA", clientId: "amzn1.application-oa2-client.testaaaaaaaaaaaaaaaa", clientSecret: "amzn1.oa2-cs.v1.secret-a", refreshToken: "Atzr|refresh-a" };
const SHOP_B = { sellerId: "A1TESTSELLERBB", clientId: "amzn1.application-oa2-client.testbbbbbbbbbbbbbbbb", clientSecret: "amzn1.oa2-cs.v1.secret-b", refreshToken: "Atzr|refresh-b" };
const DE = "A1PA6795UKMFR9";
const FR = "A13V1IB3VIYZZH";
const ORDER_B = "302-0000000-0000077";
const listing = (asin: string) => ({ sku: "SAME-SKU", marketplaceId: DE, asin, itemName: `Artikel ${asin}`, productType: "HEALTH_PERSONAL_CARE", offers: [{ offerType: "B2C" as const, currency: "EUR", amount: "9.90" }] });

let h: Harness | null = null;
const fakes: FakeAmazon[] = [];
afterEach(async () => {
  await h?.close();
  h = null;
  for (const f of fakes.splice(0)) await f.close();
});
after(closeDb);

const code = (p: Promise<unknown>, expected: string) => assert.rejects(p, (e: ServiceError) => e.code === expected);

async function setup() {
  h = await createHarness();
  const a = await startFakeAmazon({ ...SHOP_A, listings: [listing("B0AAAAAAAA")] });
  const b = await startFakeAmazon({
    ...SHOP_B,
    listings: [listing("B0BBBBBBBB")],
    orders: [{ orderId: ORDER_B, status: "Shipped", fulfillmentChannel: "MFN", marketplaceId: DE, currency: "EUR", items: [{ orderItemId: "77", sku: "SAME-SKU", title: "Artikel B", quantity: 1, itemPrice: "9.90" }] }],
  });
  fakes.push(a, b);
  const s = await seedWorkspace(h);
  loadDemoMails(h.graph);
  await syncAndDrain(h, s);
  const conv = await caseByThread(h, s, "conv-amazon-wismo");
  return { h, a, b, s, caseId: conv.id };
}

describe("Mehrere Amazon-Konten in einem Arbeitsbereich", () => {
  it("keeps each seller account apart, asks which one in the case and never picks one by itself", async () => {
    const { h, a, b, s, caseId } = await setup();
    await saveAmazonListingConnection(h.ctx, s.owner, { label: "Shop A", region: "eu", marketplaceIds: [DE], ...SHOP_A, apiBaseUrl: a.url, tokenUrl: a.tokenUrl });
    // One account: works without choosing, as before.
    assert.equal((await lookupAmazonListing(h.ctx, s.agent, caseId, { sku: "SAME-SKU", marketplaceId: DE })).asin, "B0AAAAAAAA");

    await saveAmazonListingConnection(h.ctx, s.owner, { label: "Shop B", region: "eu", marketplaceIds: [DE, FR], ...SHOP_B, apiBaseUrl: b.url, tokenUrl: b.tokenUrl });
    // The same seller twice is refused, not silently overwritten.
    await code(saveAmazonListingConnection(h.ctx, s.owner, { region: "eu", marketplaceIds: [DE], ...SHOP_B, apiBaseUrl: b.url, tokenUrl: b.tokenUrl }), "ACCOUNT_EXISTS");

    const view = await getAmazonListingSettings(h.ctx, s.owner);
    assert.deepEqual(view.accounts.map((x) => x.name), ["Shop A", "Shop B"]);
    const [accA, accB] = view.accounts;
    const access = (await getCase(h.ctx, s.agent, caseId)).amazonListings!;
    assert.deepEqual(access.accounts.map((x) => [x.name, x.marketplaceIds]), [["Shop A", [DE]], ["Shop B", [DE, FR]]]);
    assert.deepEqual(access.marketplaceIds, [DE, FR]);

    // Two accounts, same SKU: the person must choose.
    await code(lookupAmazonListing(h.ctx, s.agent, caseId, { sku: "SAME-SKU", marketplaceId: DE }), "ACCOUNT_REQUIRED");
    await code(lookupAmazonListing(h.ctx, s.agent, caseId, { sku: "SAME-SKU", marketplaceId: FR, accountId: accA!.id }), "INVALID");
    assert.equal((await lookupAmazonListing(h.ctx, s.agent, caseId, { sku: "SAME-SKU", marketplaceId: DE, accountId: accB!.id })).asin, "B0BBBBBBBB");

    const closed = await closeAmazonOffer(h.ctx, s.agent, caseId, { sku: "SAME-SKU", marketplaceId: DE, accountId: accB!.id, confirm: true, expectedAsin: "B0BBBBBBBB" });
    assert.equal(closed.state, "accepted");
    assert.equal(a.requests.filter((r) => r.method === "PATCH").length, 0, "account A untouched");
    assert.equal(b.requests.filter((r) => r.method === "PATCH").length, 1);
    const actions = (await getCase(h.ctx, s.agent, caseId)).listingActions as Array<{ account_name: string }>;
    assert.equal(actions[0]!.account_name, "Shop B");

    // An account of another workspace is unknown here.
    const other = await seedWorkspace(h, "Anderer Händler");
    await code(renameAmazonAccount(h.ctx, other.owner, accA!.id, "fremd"), "NOT_FOUND");
    await code(lookupAmazonListing(h.ctx, s.agent, caseId, { sku: "SAME-SKU", marketplaceId: DE, accountId: "00000000-0000-0000-0000-000000000000" }), "ACCOUNT_NOT_FOUND");

    // Removing one account keeps the other and the history.
    await deleteAmazonListingConnection(h.ctx, s.owner, accB!.id);
    assert.deepEqual((await getAmazonListingSettings(h.ctx, s.owner)).accounts.map((x) => x.name), ["Shop A"]);
    const kept = (await getCase(h.ctx, s.agent, caseId)).listingActions as Array<{ account_name: string | null }>;
    assert.equal(kept.length, 1);
    assert.equal(kept[0]!.account_name, null);
  });

  it("finds the account that has the order for a refund and fetches the result from it", async () => {
    const { h, a, b, s, caseId } = await setup();
    await saveAmazonListingConnection(h.ctx, s.owner, { label: "Shop A", region: "eu", marketplaceIds: [DE], ...SHOP_A, apiBaseUrl: a.url, tokenUrl: a.tokenUrl });
    await saveAmazonListingConnection(h.ctx, s.owner, { label: "Shop B", region: "eu", marketplaceIds: [DE], ...SHOP_B, apiBaseUrl: b.url, tokenUrl: b.tokenUrl });
    const [accA, accB] = (await getAmazonListingSettings(h.ctx, s.owner)).accounts;
    await code(lookupAmazonRefundOrder(h.ctx, s.agent, caseId, { orderId: ORDER_B }), "REFUNDS_OFF");
    await setAmazonRefundsEnabled(h.ctx, s.owner, accA!.id, true);
    // Only A is switched on and does not have the order.
    await code(lookupAmazonRefundOrder(h.ctx, s.agent, caseId, { orderId: ORDER_B }), "ORDER_NOT_FOUND");
    await setAmazonRefundsEnabled(h.ctx, s.owner, accB!.id, true);

    const view = await lookupAmazonRefundOrder(h.ctx, s.agent, caseId, { orderId: ORDER_B });
    assert.deepEqual(view.account, { id: accB!.id, name: "Shop B" });
    // Sending needs the account when several are connected.
    const input = { orderId: ORDER_B, reason: "CustomerReturn", lines: [{ orderItemId: "77", principal: "9,90" }], confirm: true as const, expectedTotalCents: 990 };
    await code(issueAmazonRefund(h.ctx, s.agent, caseId, input), "ACCOUNT_REQUIRED");
    await code(issueAmazonRefund(h.ctx, s.agent, caseId, { ...input, accountId: accA!.id }), "ORDER_NOT_FOUND");
    const sent = await issueAmazonRefund(h.ctx, s.agent, caseId, { ...input, accountId: accB!.id });
    assert.equal(sent.state, "submitted");
    assert.equal(a.feeds.length, 0);
    assert.equal(b.feeds.length, 1);
    const row = await one<{ connection_id: string }>(h.ctx.db, "SELECT connection_id FROM marketplace_refunds WHERE id = $1", [sent.id]);
    assert.equal(row!.connection_id, accB!.id);
    assert.equal((await checkAmazonRefund(h.ctx, s.agent, caseId, sent.id)).state, "accepted");
  });

  it("adds a further account on sign-in with another seller and renews the same seller", async () => {
    h = await createHarness();
    const s = await seedWorkspace(h);
    Object.assign(h.ctx.config as unknown as Record<string, unknown>, {
      AMAZON_SP_APP_ID: "amzn1.sp.solution.test", AMAZON_SP_CLIENT_ID: "amzn1.application-oa2-client.operator", AMAZON_SP_CLIENT_SECRET: "amzn1.oa2-cs.v1.operator", AMAZON_SP_APP_DRAFT: true,
    });
    let n = 0;
    const lwa = (async () => new Response(JSON.stringify({ refresh_token: `Atzr|op-${++n}`, access_token: "x", token_type: "bearer", expires_in: 3600 }), { status: 200, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
    const signIn = async (seller: string, label?: string) => {
      await startAmazonConsent(h!.ctx, s.owner, { region: "eu", marketplaceIds: [DE], label });
      const back = new URL(await continueAmazonConsent(h!.ctx, s.ownerUserId, { amazonCallbackUri: "https://sellercentral-europe.amazon.com/apps/authorize/confirm/x", amazonState: "amz" }));
      return completeAmazonConsent(h!.ctx, s.ownerUserId, { code: "c", state: back.searchParams.get("state")!, sellingPartnerId: seller }, lwa);
    };
    assert.equal((await signIn("A1OPSELLERONE", "Erstes")).added, true);
    assert.equal((await signIn("A1OPSELLERTWO", "Zweites")).added, true);
    assert.equal((await signIn("A1OPSELLERTRE")).added, true);
    // Renewing the first keeps its name when none is given.
    assert.equal((await signIn("A1OPSELLERONE")).added, false);
    const accounts = (await getAmazonListingSettings(h.ctx, s.owner)).accounts;
    assert.equal(accounts.length, 3);
    assert.deepEqual(accounts.map((x) => x.label), ["Erstes", "Zweites", null]);
    assert.match(accounts[2]!.name, /^Konto A1OPSE…RTRE$/);
    await renameAmazonAccount(h.ctx, s.owner, accounts[2]!.id, "  Drittes  ");
    assert.equal((await getAmazonListingSettings(h.ctx, s.owner)).accounts[2]!.name, "Drittes");
    const secrets = await one<{ n: string }>(h.ctx.db, "SELECT count(*) AS n FROM secrets WHERE purpose = 'amazon_sp_api'");
    assert.equal(Number(secrets!.n), 3, "the renewed account's old token is removed");
  });
});
