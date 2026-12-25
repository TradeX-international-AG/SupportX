import assert from "node:assert/strict";
import { after, afterEach, describe, it } from "node:test";
import { buildServer } from "../../apps/server/app.ts";
import { setSendEnabled, verifyReplyRoute } from "../../packages/services/connections.ts";
import type { ServiceError } from "../../packages/services/context.ts";
import { chatMessages, chatSend, chatStart, getChatSettings, rotateChatKey, saveChatSettings } from "../../packages/services/live-chat.ts";
import { setPluginEnabled } from "../../packages/services/plugins.ts";
import { approveDraft, dispatchOutbox, queueReply } from "../../packages/services/replies.ts";
import { drainJobs } from "../../packages/services/worker.ts";
import { many, one } from "../../packages/storage/db.ts";
import { closeDb, createHarness, currentDraft, seedWorkspace, type Harness } from "./harness.ts";

let h: Harness | null = null;
afterEach(async () => {
  await h?.close();
  h = null;
});
after(closeDb);

const SHOP = "https://www.shop.example.invalid";

async function setup(sendMode: "drafts_only" | "enabled" = "drafts_only") {
  h = await createHarness({ sendMode });
  const s = await seedWorkspace(h);
  await setPluginEnabled(h.ctx, s.owner, "live_chat", true);
  await saveChatSettings(h.ctx, s.owner, { allowedOrigins: [`${SHOP}/irgendein/pfad`], greeting: "Moin!" });
  const settings = await getChatSettings(h.ctx, s.owner);
  return { h, s, key: settings.key!, connectionId: settings.connectionId! };
}

describe("live chat (plugin)", () => {
  it("only owners set it up, only with the plugin on, only for https shop addresses", async () => {
    h = await createHarness();
    const s = await seedWorkspace(h);
    await assert.rejects(saveChatSettings(h.ctx, s.owner, { allowedOrigins: [SHOP] }), (e: ServiceError) => e.code === "PLUGIN_OFF");
    await setPluginEnabled(h.ctx, s.owner, "live_chat", true);
    await assert.rejects(saveChatSettings(h.ctx, s.agent, { allowedOrigins: [SHOP] }), (e: ServiceError) => e.code === "FORBIDDEN");
    await assert.rejects(saveChatSettings(h.ctx, s.owner, {}), (e: ServiceError) => e.code === "INVALID", "needs a shop address");
    await assert.rejects(saveChatSettings(h.ctx, s.owner, { allowedOrigins: ["http://www.shop.example.invalid"] }), (e: ServiceError) => e.code === "INVALID");
    await assert.rejects(saveChatSettings(h.ctx, s.owner, { allowedOrigins: ["kein shop"] }), (e: ServiceError) => e.code === "INVALID");
    await saveChatSettings(h.ctx, s.owner, { allowedOrigins: [`${SHOP}/kasse`] });
    const st = await getChatSettings(h.ctx, s.owner);
    assert.deepEqual(st.allowedOrigins, [SHOP], "stored as origin only");
    assert.match(st.snippet!, new RegExp(`data-supportx-chat="${st.key}"`));
    assert.equal(st.key!.includes(s.workspaceId), false);
    assert.equal(st.repliesOn, false, "replies start locked");
    await assert.rejects(saveChatSettings(h.ctx, s.owner, { allowedOrigins: [] }), (e: ServiceError) => e.code === "INVALID");
  });

  it("answers only the listed shop over CORS; unknown key, foreign shop and switched-off plugin read the same", async () => {
    const { h, s, key } = await setup();
    const app = await buildServer(h.ctx);
    try {
      const js = await app.inject({ method: "GET", url: "/chat/widget.js" });
      assert.equal(js.statusCode, 200);
      assert.match(String(js.headers["content-type"]), /javascript/);
      assert.match(js.body, /textContent/);
      assert.doesNotMatch(js.body, /innerHTML/, "no HTML from data");

      const ok = await app.inject({ method: "GET", url: `/chat/${key}`, headers: { origin: SHOP } });
      assert.equal(ok.statusCode, 200);
      assert.equal(ok.headers["access-control-allow-origin"], SHOP);
      assert.equal(ok.json().greeting, "Moin!");
      const pre = await app.inject({ method: "OPTIONS", url: `/chat/${key}/start`, headers: { origin: SHOP, "access-control-request-method": "POST" } });
      assert.equal(pre.statusCode, 204);
      assert.match(String(pre.headers["access-control-allow-headers"]), /x-supportx-chat-token/);
      assert.equal(pre.headers["access-control-allow-credentials"], undefined, "never with cookies");

      for (const [url, origin] of [[`/chat/${key}`, "https://evil.example.invalid"], [`/chat/${key}`, undefined], ["/chat/unbekannt-unbekannt-123", SHOP]] as const) {
        const r = await app.inject({ method: "GET", url, headers: origin ? { origin } : {} });
        assert.equal(r.statusCode, 404, `${url} ${origin}`);
        assert.equal(r.headers["access-control-allow-origin"], undefined);
      }
      const evilStart = await app.inject({ method: "POST", url: `/chat/${key}/start`, headers: { origin: "https://evil.example.invalid" }, payload: { text: "Hallo" } });
      assert.equal(evilStart.statusCode, 404);

      const start = await app.inject({ method: "POST", url: `/chat/${key}/start`, headers: { origin: SHOP }, payload: { name: "Kim", text: "Wo ist AU-10003?" } });
      assert.equal(start.statusCode, 200, start.body);
      const token = start.json().token as string;
      const msgs = await app.inject({ method: "GET", url: `/chat/${key}/messages`, headers: { origin: SHOP, "x-supportx-chat-token": token } });
      assert.equal(msgs.json().messages.length, 1);

      await setPluginEnabled(h.ctx, s.owner, "live_chat", false);
      assert.equal((await app.inject({ method: "GET", url: `/chat/${key}`, headers: { origin: SHOP } })).statusCode, 404);
      assert.equal((await app.inject({ method: "GET", url: `/chat/${key}/messages`, headers: { origin: SHOP, "x-supportx-chat-token": token } })).statusCode, 404);
    } finally {
      await app.close();
    }
  });

  it("turns a chat into one case; the visitor sees only their text and sent replies; limits per client", async () => {
    const { h, s, key, connectionId } = await setup();
    const started = (await chatStart(h.ctx, key, SHOP, "client-a", { name: "Kim <b>", email: "kim@example.invalid", text: "Hallo, wo bleibt Bestellung AU-10003?" }))!;
    assert.match(started.token, /^sxc_/);
    await drainJobs(h.ctx, { maxJobs: 200 });
    const conv = (await one<{ id: string; source_platform: string; customer_address: string | null; order_match_status: string }>(h.ctx.db, "SELECT * FROM conversations WHERE workspace_id = $1 AND connection_id = $2", [s.workspaceId, connectionId]))!;
    assert.equal(conv.source_platform, "chat");
    assert.match(conv.customer_address ?? "", /@chat\.invalid$/, "the entered e-mail is not used as the customer address");
    const first = (await one<{ body_text: string; from_name: string }>(h.ctx.db, "SELECT body_text, from_name FROM messages WHERE conversation_id = $1", [conv.id]))!;
    assert.match(first.body_text, /nicht geprüft: kim@example\.invalid/);
    assert.equal(first.from_name, "Kim b", "no markup in the name");

    const again = (await chatSend(h.ctx, key, SHOP, started.token, "Noch eine Frage."))!;
    assert.deepEqual(again.messages.map((m) => [m.from, m.text]), [["visitor", "Hallo, wo bleibt Bestellung AU-10003?"], ["visitor", "Noch eine Frage."]]);
    assert.equal((await many(h.ctx.db, "SELECT 1 FROM conversations WHERE connection_id = $1", [connectionId])).length, 1);
    await drainJobs(h.ctx, { maxJobs: 200 });
    const draft = await currentDraft(h, s, conv.id);
    assert.ok(draft, "a draft is prepared in the case");
    assert.equal((await chatMessages(h.ctx, key, SHOP, started.token))!.messages.length, 2, "drafts are not shown to the visitor");

    assert.equal(await chatSend(h.ctx, key, SHOP, "sxc_falsch_falsch_falsch_falsch", "x"), null);
    assert.equal(await chatSend(h.ctx, key, "https://evil.example.invalid", started.token, "x"), null);
    await assert.rejects(chatSend(h.ctx, key, SHOP, started.token, "   "), (e: ServiceError) => e.code === "INVALID");
    await assert.rejects(chatSend(h.ctx, key, SHOP, started.token, "x".repeat(4001)), (e: ServiceError) => e.code === "INVALID");

    // Another workspace's chat never sees this one.
    const other = await seedWorkspace(h, "Anderer Händler");
    await setPluginEnabled(h.ctx, other.owner, "live_chat", true);
    await saveChatSettings(h.ctx, other.owner, { allowedOrigins: [SHOP] });
    const otherKey = (await getChatSettings(h.ctx, other.owner)).key!;
    assert.equal(await chatMessages(h.ctx, otherKey, SHOP, started.token), null, "token belongs to one workspace");

    for (let i = 0; i < 4; i++) await chatStart(h.ctx, key, SHOP, "client-b", { text: `Frage ${i}` });
    await chatStart(h.ctx, key, SHOP, "client-b", { text: "Frage 5" });
    await assert.rejects(chatStart(h.ctx, key, SHOP, "client-b", { text: "Frage 6" }), (e: ServiceError) => e.code === "RATE_LIMITED");
    assert.ok(await chatStart(h.ctx, key, SHOP, "client-c", { text: "Andere Person" }), "other clients still get through");

    await rotateChatKey(h.ctx, s.owner);
    assert.equal(await chatMessages(h.ctx, key, SHOP, started.token), null, "old key ends the window");
  });

  it("an approved reply appears in the window once replies are unlocked, and confirms the outbox entry", async () => {
    const { h, s, key, connectionId } = await setup("enabled");
    const started = (await chatStart(h.ctx, key, SHOP, "client-a", { text: "Wo bleibt Bestellung AU-10003?" }))!;
    await drainJobs(h.ctx, { maxJobs: 200 });
    const conv = (await one<{ id: string }>(h.ctx.db, "SELECT id FROM conversations WHERE connection_id = $1", [connectionId]))!;
    const draft = (await currentDraft(h, s, conv.id))!;
    const approval = await approveDraft(h.ctx, s.agent, draft.id, { expectedVersion: draft.version, acknowledgeWarnings: true });
    assert.notEqual(await queueReply(h.ctx, s.agent, approval).then(() => "queued", (e: ServiceError) => e.code), "queued", "locked until the owner unlocks replies");

    await verifyReplyRoute(h.ctx, s.owner, connectionId, { sourcePlatform: "chat", evidenceNote: "Testchat auf der Startseite, Fall kam an" });
    await setSendEnabled(h.ctx, s.owner, connectionId, true);
    assert.equal((await getChatSettings(h.ctx, s.owner)).repliesOn, true);
    const fresh = (await currentDraft(h, s, conv.id))!;
    const approval2 = await approveDraft(h.ctx, s.agent, fresh.id, { expectedVersion: fresh.version, acknowledgeWarnings: true });
    const outboxId = await queueReply(h.ctx, s.agent, approval2);
    assert.equal(await dispatchOutbox(h.ctx, s.workspaceId, outboxId), "provider_accepted");
    const row = (await one<{ state: string; body: string }>(h.ctx.db, "SELECT state, body FROM outbox WHERE id = $1", [outboxId]))!;
    assert.equal(row.state, "confirmed");
    const seen = (await chatMessages(h.ctx, key, SHOP, started.token))!.messages;
    assert.deepEqual(seen.map((m) => m.from), ["visitor", "shop"]);
    assert.equal(seen[1]!.text, row.body);
    const conversation = (await one<{ status: string }>(h.ctx.db, "SELECT status FROM conversations WHERE id = $1", [conv.id]))!;
    assert.notEqual(conversation.status, "open", "case waits for the visitor after the reply");

    // A follow-up from the visitor lands in the same case.
    await chatSend(h.ctx, key, SHOP, started.token, "Danke!");
    assert.equal((await many(h.ctx.db, "SELECT 1 FROM conversations WHERE connection_id = $1", [connectionId])).length, 1);
  });
});
