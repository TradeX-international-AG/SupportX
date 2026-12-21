import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, afterEach, describe, it } from "node:test";
import { closeAllInTab } from "../../packages/services/cases.ts";
import { generateDraft, sendBlockers } from "../../packages/services/replies.ts";
import { one } from "../../packages/storage/db.ts";
import { caseByThread, closeDb, createHarness, seedWorkspace, syncAndDrain, type Harness } from "./harness.ts";

let h: Harness | null = null;
afterEach(async () => {
  await h?.close();
  h = null;
});
after(closeDb);

const QUESTION = "Du hast eine Nachricht erhalten.\n\nASIN: B0013G3A7A\nNachricht:\n\nIst da alkohol drin\n\nWar diese E-Mail hilfreich? unsubscribe";
const BULK = [{ name: "List-Unsubscribe", value: "<https://sellercentral.amazon.de/u>" }, { name: "Feedback-ID", value: "x:amazon" }];

const row = (id: string) => one<{ category: string; status: string; category_reason: string }>(h!.ctx.db, "SELECT category, status, category_reason FROM conversations WHERE id = $1", [id]);

describe("Amazon buyer requests", () => {
  it("a product question without order number is a request, despite Amazon's bulk headers", async () => {
    h = await createHarness();
    const s = await seedWorkspace(h);
    h.graph.addInbound({ from: "yc4b+abc@marketplace.amazon.de", fromName: "Auchter", subject: "Frage zu Produktdetails von Amazon-Kunde Auchter", body: QUESTION, conversationId: "q-1" }).headers.push(...BULK);
    await syncAndDrain(h, s);
    const conv = await caseByThread(h, s, "q-1");
    const r = (await row(conv.id))!;
    assert.equal(r.category, "support");
    assert.equal(r.status, "open");
    assert.ok(await one(h.ctx.db, "SELECT 1 FROM drafts WHERE conversation_id = $1", [conv.id]), "a reply is written ahead");
  });

  it("a cancellation request from donotreply@amazon is a request, but no reply goes to that address", async () => {
    h = await createHarness();
    const s = await seedWorkspace(h);
    h.graph.addInbound({ from: "donotreply@amazon.com", subject: "Kunde möchte Bestellung 303-7646303-8568341 stornieren.", body: "Der Käufer hat eine Stornierung angefordert.", conversationId: "st-1" });
    await syncAndDrain(h, s);
    const conv = await caseByThread(h, s, "st-1");
    assert.equal((await row(conv.id))!.category, "support");
    assert.equal(await generateDraft(h.ctx, s.workspaceId, conv.id, undefined, { auto: true }), null, "no reply written ahead to a mailbox nobody reads");
    const send = await sendBlockers(h.ctx, h.ctx.db, s.workspaceId, conv.id);
    assert.ok(send.blockers.some((b) => /niemand liest/.test(b)));
  });

  it("the migration moves wrongly filed cases and reopens those closed in bulk", async () => {
    h = await createHarness();
    const s = await seedWorkspace(h);
    h.graph.addInbound({ from: "aa@marketplace.amazon.de", subject: "Frage zu Produktdetails", body: QUESTION, conversationId: "m-1" });
    h.graph.addInbound({ from: "bb@marketplace.amazon.de", subject: "Frage zu Produktdetails", body: QUESTION, conversationId: "m-2" });
    h.graph.addInbound({ from: "donotreply@amazon.com", subject: "Kunde möchte Bestellung 303-1275774-3309119 stornieren.", body: "Stornierung", conversationId: "m-3" });
    h.graph.addInbound({ from: "donotreply@amazon.com", subject: "Rückerstattung veranlasst", body: "Bestellung 303-1", conversationId: "m-4" });
    await syncAndDrain(h, s);
    const [a, b, c, d] = await Promise.all(["m-1", "m-2", "m-3", "m-4"].map((t) => caseByThread(h!, s, t)));
    // As before this update.
    await h.ctx.db.query("UPDATE conversations SET category = 'info', category_source = 'auto', category_reason = 'Abmeldelink im Kopf der Mail' WHERE id = ANY($1::uuid[])", [[a!.id, b!.id]]);
    await h.ctx.db.query("UPDATE conversations SET category = 'system', category_source = 'auto', category_reason = 'Systemmeldung des Marktplatzes' WHERE id = $1", [c!.id]);
    await h.ctx.db.query("UPDATE conversations SET category = 'info', category_source = 'person' WHERE id = $1", [b!.id]);
    assert.equal(await closeAllInTab(h.ctx, s.agent, "info", new Date(Date.now() + 60_000).toISOString()), 2);
    await h.ctx.db.query(readFileSync(new URL("../../packages/storage/migrations/044_amazon_buyer_requests.sql", import.meta.url), "utf8"));
    assert.deepEqual({ ...(await row(a!.id)) }, { category: "support", status: "open", category_reason: "Käufernachricht über Amazon" });
    assert.equal((await row(b!.id))!.category, "info", "a person's choice stays");
    assert.equal((await row(c!.id))!.category, "support");
    assert.equal((await row(d!.id))!.category, "system");
    assert.ok(await one(h.ctx.db, "SELECT 1 FROM jobs WHERE type = 'case.enrich' AND payload->>'conversationId' = $1 AND status = 'queued'", [a!.id]));
  });
});

describe("product questions get the article data", () => {
  it("cites the Amazon catalog data of the ASIN in the reply draft", async () => {
    const { startFakeAmazon } = await import("../../packages/testing/fake-amazon.ts");
    const { saveAmazonListingConnection } = await import("../../packages/services/amazon-listings.ts");
    const APP = { sellerId: "A1TESTSELLER01", clientId: "amzn1.application-oa2-client.test0000000000000000", clientSecret: "amzn1.oa2-cs.v1.test-secret-value", refreshToken: "Atzr|test-refresh-token-value" };
    const amz = await startFakeAmazon({ ...APP, listings: [{ sku: "THY-200", marketplaceId: "A1PA6795UKMFR9", asin: "B0013G3A7A", itemName: "Thymian Saft 200 ml", productType: "HEALTH_PERSONAL_CARE", offers: [] }] });
    try {
      h = await createHarness();
      const s = await seedWorkspace(h);
      await saveAmazonListingConnection(h.ctx, s.owner, { region: "eu", marketplaceIds: ["A1PA6795UKMFR9"], ...APP, apiBaseUrl: amz.url, tokenUrl: amz.tokenUrl });
      h.graph.addInbound({ from: "cc@marketplace.amazon.de", subject: "Frage zu Produktdetails", body: QUESTION, conversationId: "p-1" });
      await syncAndDrain(h, s);
      const conv = await caseByThread(h, s, "p-1");
      const draft = (await one<{ facts: Array<{ id: string; text: string }> }>(h.ctx.db, "SELECT facts FROM drafts WHERE conversation_id = $1 ORDER BY created_at DESC LIMIT 1", [conv.id]))!;
      assert.ok(draft.facts.some((f) => f.id === "product.1.ingredients" && /Thymian/.test(f.text)));
      assert.ok(draft.facts.some((f) => f.id === "product.1.bullet_point" && /Ohne Alkohol/.test(f.text)));
      assert.ok(amz.requests.every((r) => r.method === "GET" || r.path.startsWith("/auth/")), "read only");
    } finally {
      await amz.close();
    }
  });
});
