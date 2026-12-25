import assert from "node:assert/strict";
import { after, afterEach, describe, it } from "node:test";
import { buildServer } from "../../apps/server/app.ts";
import type { ServiceError } from "../../packages/services/context.ts";
import { listPlugins, setPluginEnabled } from "../../packages/services/plugins.ts";
import { getReturnPortalSettings, portalCheck, portalSubmit, publicPortalInfo, rotateReturnPortalKey, saveReturnPortalSettings } from "../../packages/services/return-portal.ts";
import { many, one } from "../../packages/storage/db.ts";
import { closeDb, createHarness, seedWorkspace, type Harness } from "./harness.ts";

let h: Harness | null = null;
afterEach(async () => {
  await h?.close();
  h = null;
});
after(closeDb);

async function setup() {
  h = await createHarness();
  const s = await seedWorkspace(h);
  await setPluginEnabled(h.ctx, s.owner, "return_portal", true);
  await saveReturnPortalSettings(h.ctx, s.owner, { shopName: "Demo-Shop", returnDays: 30, allowExchange: true });
  const settings = await getReturnPortalSettings(h.ctx, s.owner);
  const key = settings.url!.split("/").at(-1)!;
  return { h, s, key };
}

describe("plugins", () => {
  it("are off by default, only owners switch them, planned ones cannot be switched on", async () => {
    h = await createHarness();
    const s = await seedWorkspace(h);
    const list = await listPlugins(h.ctx, s.agent);
    assert.equal(list.find((p) => p.id === "return_portal")?.enabled, false);
    assert.ok(list.some((p) => p.status === "planned"));
    await assert.rejects(setPluginEnabled(h.ctx, s.agent, "return_portal", true), (e: ServiceError) => e.code === "FORBIDDEN");
    await assert.rejects(setPluginEnabled(h.ctx, s.owner, "whatsapp", true), (e: ServiceError) => e.code === "PLANNED");
    await assert.rejects(setPluginEnabled(h.ctx, s.owner, "nope", true), (e: ServiceError) => e.code === "NOT_FOUND");
    await setPluginEnabled(h.ctx, s.owner, "return_portal", true);
    assert.equal((await listPlugins(h.ctx, s.viewer)).find((p) => p.id === "return_portal")?.enabled, true);
    const other = await seedWorkspace(h, "Anderer Händler");
    assert.equal((await listPlugins(h.ctx, other.owner)).find((p) => p.id === "return_portal")?.enabled, false, "per workspace");
  });
});

describe("return portal", () => {
  it("settings are owner-only; the page answers only while the plugin is on; a new key retires the old address", async () => {
    const { h, s, key } = await setup();
    await assert.rejects(getReturnPortalSettings(h.ctx, s.agent), (e: ServiceError) => e.code === "FORBIDDEN");
    assert.equal((await publicPortalInfo(h.ctx, key))?.shopName, "Demo-Shop");
    assert.equal(key.includes(s.workspaceId), false, "the address does not reveal the workspace");
    await setPluginEnabled(h.ctx, s.owner, "return_portal", false);
    assert.equal(await publicPortalInfo(h.ctx, key), null);
    assert.equal(await portalCheck(h.ctx, key, "c1", { orderNumber: "AU-10001", check: "10115" }), null);
    await setPluginEnabled(h.ctx, s.owner, "return_portal", true);
    const { url } = await rotateReturnPortalKey(h.ctx, s.owner);
    assert.equal(await publicPortalInfo(h.ctx, key), null, "old key stops working");
    assert.ok(await publicPortalInfo(h.ctx, url.split("/").at(-1)!));
  });

  it("unknown order and wrong postal code read the same; misses are limited per client", async () => {
    const { h, key } = await setup();
    const unknown = await portalCheck(h.ctx, key, "c1", { orderNumber: "AU-99999", check: "10115" });
    const wrong = await portalCheck(h.ctx, key, "c1", { orderNumber: "AU-10001", check: "99999" });
    assert.equal(unknown!.ok, false);
    assert.deepEqual(wrong, unknown);
    for (let i = 0; i < 6; i++) await portalCheck(h.ctx, key, "c1", { orderNumber: "AU-10001", check: "99999" });
    const blocked = await portalCheck(h.ctx, key, "c1", { orderNumber: "AU-10001", check: "10115" });
    assert.equal(blocked!.ok, false, "even the right answer is refused after too many misses");
    const otherClient = await portalCheck(h.ctx, key, "c2", { orderNumber: "AU-10001", check: "10115" });
    assert.equal(otherClient!.ok, true);
  });

  it("shows only lines that can go back, checks stock for an exchange and opens a case; nothing is refunded or labelled", async () => {
    const { h, s, key } = await setup();
    const checked = await portalCheck(h.ctx, key, "c1", { orderNumber: "AU-10001", check: "Müller-Beispiel" });
    assert.ok(checked && checked.ok);
    // soi-2 is not shipped yet: not offered. soi-1 is in stock (15).
    assert.deepEqual(checked.lines.map((l) => [l.lineId, l.returnable, l.exchange]), [["soi-1", 1, "available"]]);
    assert.deepEqual(Object.keys(checked.lines[0]!).sort(), ["exchange", "lineId", "returnable", "title"], "no stock number, no price on the page");
    assert.equal(checked.window?.inside, false, "shipped 15.10., 30 days: window over");

    const refused = await portalSubmit(h.ctx, key, { token: checked.token, items: [{ lineId: "soi-2", quantity: 1, reason: "defect", wish: "refund" }] });
    assert.equal(refused!.ok, false, "a line that was not shipped cannot go back");
    const tooMany = await portalSubmit(h.ctx, key, { token: checked.token, items: [{ lineId: "soi-1", quantity: 2, reason: "defect", wish: "refund" }] });
    assert.equal(tooMany!.ok, false);

    const done = await portalSubmit(h.ctx, key, { token: checked.token, items: [{ lineId: "soi-1", quantity: 1, reason: "damaged", wish: "exchange" }], comment: "Deckel war gesprungen.", email: "andere@example.invalid" });
    assert.ok(done && done.ok);
    assert.deepEqual(done.exchange, [{ title: "Demo-Teekanne Glas 1,2 l", state: "available" }]);
    const again = await portalSubmit(h.ctx, key, { token: checked.token, items: [{ lineId: "soi-1", quantity: 1, reason: "damaged", wish: "exchange" }] });
    assert.equal(again!.ok, false, "one registration per check");

    const conv = await one<{ id: string; source_platform: string; customer_address: string; subject: string; order_match_status: string }>(h.ctx.db, "SELECT id, source_platform, customer_address, subject, order_match_status FROM conversations WHERE workspace_id = $1 AND source_platform = 'portal'", [s.workspaceId]);
    assert.equal(conv!.customer_address, "kundin-demo@example.invalid", "answer goes to the ERP address, not the typed one");
    assert.match(conv!.subject, /Umtausch angemeldet · Bestellung AU-10001/);
    assert.equal(conv!.order_match_status, "unique");
    const msg = await one<{ body_text: string }>(h.ctx.db, "SELECT body_text FROM messages WHERE conversation_id = $1", [conv!.id]);
    assert.match(msg!.body_text, /1 × Demo-Teekanne Glas 1,2 l · Grund: Beschädigt angekommen · Wunsch: Umtausch/);
    assert.match(msg!.body_text, /Umtausch möglich/);
    assert.match(msg!.body_text, /Rückgabefrist .* endete/);
    assert.match(msg!.body_text, /andere@example\.invalid angegeben; diese Adresse ist nicht bestätigt/);
    assert.match(msg!.body_text, /Deckel war gesprungen\./);
    assert.equal((await many(h.ctx.db, "SELECT 1 FROM return_labels WHERE workspace_id = $1", [s.workspaceId])).length, 0);
    assert.equal((await many(h.ctx.db, "SELECT 1 FROM marketplace_refunds WHERE workspace_id = $1", [s.workspaceId])).length, 0);
    assert.equal((await getReturnPortalSettings(h.ctx, s.owner)).requests.length, 1);
  });

  it("a token from one workspace does nothing on another workspace's portal", async () => {
    const { h, key } = await setup();
    const s2 = await seedWorkspace(h, "Zweiter Händler");
    await setPluginEnabled(h.ctx, s2.owner, "return_portal", true);
    await saveReturnPortalSettings(h.ctx, s2.owner, {});
    const key2 = (await getReturnPortalSettings(h.ctx, s2.owner)).url!.split("/").at(-1)!;
    const checked = await portalCheck(h.ctx, key, "c1", { orderNumber: "AU-10001", check: "10115" });
    assert.ok(checked && checked.ok);
    const cross = await portalSubmit(h.ctx, key2, { token: checked.token, items: [{ lineId: "soi-1", quantity: 1, reason: "dislike", wish: "refund" }] });
    assert.equal(cross!.ok, false);
  });

  it("public HTTP routes need no login but the same-origin header, and 404 for an unknown key", async () => {
    const { h, key } = await setup();
    const app = await buildServer(h.ctx);
    try {
      assert.equal((await app.inject({ method: "GET", url: `/portal/returns/${key}` })).statusCode, 200);
      assert.equal((await app.inject({ method: "GET", url: "/portal/returns/unbekannt-unbekannt-123" })).statusCode, 404);
      assert.equal((await app.inject({ method: "POST", url: `/portal/returns/${key}/check`, payload: { orderNumber: "AU-10001", check: "10115" } })).statusCode, 403);
      const ok = await app.inject({ method: "POST", url: `/portal/returns/${key}/check`, headers: { "x-supportx-request": "1" }, payload: { orderNumber: "AU-10001", check: "10115" } });
      assert.equal(ok.statusCode, 200);
      assert.equal(ok.json().ok, true);
    } finally {
      await app.close();
    }
  });
});
