import assert from "node:assert/strict";
import { after, afterEach, describe, it } from "node:test";
import type { ProposalInput } from "../../packages/core/contracts.ts";
import { getCase, getSettings } from "../../packages/services/cases.ts";
import { setSendEnabled, verifyReplyRoute } from "../../packages/services/connections.ts";
import { forgetReplyExamples, preDraftCandidates, queuePreDrafts } from "../../packages/services/learning.ts";
import { composeDraft, editDraft, requestRedraft, sendDraft } from "../../packages/services/replies.ts";
import { drainJobs, scheduleTick } from "../../packages/services/worker.ts";
import { enqueue } from "../../packages/services/jobs.ts";
import { many, one } from "../../packages/storage/db.ts";
import { RulesProvider } from "../../packages/ai/rules.ts";
import { caseByThread, closeDb, createHarness, currentDraft, loadDemoMails, seedWorkspace, type Harness, type SeededWorkspace } from "./harness.ts";

let h: Harness | null = null;
afterEach(async () => {
  await h?.close();
  h = null;
});
after(closeDb);

async function synced(sendMode: "drafts_only" | "enabled" = "drafts_only") {
  h = await createHarness({ sendMode });
  const s = await seedWorkspace(h);
  loadDemoMails(h.graph);
  await enqueue(h.ctx.db, { workspaceId: s.workspaceId, type: "mail.sync", payload: { connectionId: s.connectionId }, dedupeKey: `mail.sync:${s.connectionId}` });
  await drainJobs(h.ctx, { maxJobs: 500 });
  return s;
}

/** A Claude stand-in that records what it was given and answers with the template. */
function recordingAi(h: Harness): ProposalInput[] {
  const seen: ProposalInput[] = [];
  const rules = new RulesProvider();
  h.ctx.ai = { ...h.ctx.ai, id: "claude", model: "test", promptVersion: "t", propose: async (input) => { seen.push(input); return rules.propose(input); } };
  return seen;
}

async function drafts(s: SeededWorkspace, conversationId: string) {
  return many<{ status: string; decision: string | null; original_body: string | null }>(h!.ctx.db, "SELECT status, decision, original_body FROM drafts WHERE workspace_id = $1 AND conversation_id = $2 ORDER BY created_at", [s.workspaceId, conversationId]);
}

describe("reply written on arrival", () => {
  it("every open request has a neutral draft when it is opened, advertising none, and nothing twice", async () => {
    const s = await synced();
    const open = await many<{ id: string; category: string }>(h!.ctx.db, "SELECT id, category FROM conversations WHERE workspace_id = $1", [s.workspaceId]);
    const wrong = await caseByThread(h!, s, "conv-shopify-wrong");
    const rows = await drafts(s, wrong.id);
    assert.deepEqual(rows.map((r) => [r.status, r.decision]), [["proposed", null]]);
    assert.ok(rows[0]!.original_body, "the first text is kept to see later what the team changed");
    assert.equal((await getCase(h!.ctx, s.agent, wrong.id)).draftJob, null, "a finished proposal is no notice");

    const promo = open.find((c) => c.category === "info")!;
    assert.equal((await drafts(s, promo.id)).length, 0, "no reply for advertising");
    // Already answered in SupportX: no new proposal for the same message.
    const answered = await caseByThread(h!, s, "conv-amazon-wismo");
    await h!.ctx.db.query("DELETE FROM drafts WHERE conversation_id = $1", [answered.id]);
    await h!.ctx.db.query("DELETE FROM jobs WHERE type = 'case.draft' AND payload->>'conversationId' = $1", [answered.id]);
    assert.equal((await preDraftCandidates(h!.ctx.db, { conversationId: answered.id })).length, 1);
    await h!.ctx.db.query(
      "INSERT INTO messages (workspace_id, conversation_id, connection_id, direction, kind, external_message_id, from_address, subject, body_text, received_at) SELECT workspace_id, id, connection_id, 'outbound', 'manual_external', 'ext-answer', 'service@demo.invalid', 'Re', 'Antwort', now() FROM conversations WHERE id = $1",
      [answered.id],
    );
    assert.equal((await preDraftCandidates(h!.ctx.db, { conversationId: answered.id })).length, 0);

    const before = (await one<{ n: number }>(h!.ctx.db, "SELECT count(*)::int AS n FROM drafts WHERE workspace_id = $1", [s.workspaceId]))!.n;
    await scheduleTick(h!.ctx);
    await drainJobs(h!.ctx);
    assert.equal(await queuePreDrafts(h!.ctx, { workspaceId: s.workspaceId }), 0);
    assert.equal((await one<{ n: number }>(h!.ctx.db, "SELECT count(*)::int AS n FROM drafts WHERE workspace_id = $1", [s.workspaceId]))!.n, before, "the catch-up writes nothing twice");
  });

  it("a person who was faster wins: the proposal is not written over their draft", async () => {
    h = await createHarness();
    const s = await seedWorkspace(h);
    loadDemoMails(h.graph);
    await enqueue(h.ctx.db, { workspaceId: s.workspaceId, type: "mail.sync", payload: { connectionId: s.connectionId }, dedupeKey: `mail.sync:${s.connectionId}` });
    // Sync and order lookup only; the proposal job stays queued.
    await drainJobs(h.ctx, { maxJobs: 500 });
    const conv = await caseByThread(h, s, "conv-shopify-delivered");
    await h.ctx.db.query("DELETE FROM drafts WHERE conversation_id = $1", [conv.id]);
    await enqueue(h.ctx.db, { workspaceId: s.workspaceId, type: "case.draft", payload: { conversationId: conv.id, auto: true }, dedupeKey: `case.draft:${conv.id}:auto2` });
    const mine = await composeDraft(h.ctx, s.agent, conv.id, "Kommt morgen.");
    await drainJobs(h.ctx);
    const current = (await currentDraft(h, s, conv.id))!;
    assert.equal(current.id, mine.draftId);
  });

  it("can be switched off per workspace", async () => {
    h = await createHarness();
    const s = await seedWorkspace(h);
    await h.ctx.db.query("UPDATE workspaces SET pre_draft = false WHERE id = $1", [s.workspaceId]);
    loadDemoMails(h.graph);
    await enqueue(h.ctx.db, { workspaceId: s.workspaceId, type: "mail.sync", payload: { connectionId: s.connectionId }, dedupeKey: `mail.sync:${s.connectionId}` });
    await drainJobs(h.ctx, { maxJobs: 500 });
    await scheduleTick(h.ctx);
    await drainJobs(h.ctx);
    assert.equal((await many(h.ctx.db, "SELECT id FROM drafts WHERE workspace_id = $1", [s.workspaceId])).length, 0);
  });
});

describe("learning from sent replies", () => {
  it("keeps what a person sent (anonymised, with the change) and shows it to the next draft of the same topic", async () => {
    const s = await synced("enabled");
    await verifyReplyRoute(h!.ctx, s.owner, s.connectionId, { sourcePlatform: "shopify", evidenceNote: "Testantwort kam an" });
    await setSendEnabled(h!.ctx, s.owner, s.connectionId, true);
    const sent = await caseByThread(h!, s, "conv-shopify-wrong");
    const next = await caseByThread(h!, s, "conv-unknown-sender");
    await h!.ctx.db.query("UPDATE conversations SET topic = 'wrong_item', customer_name = 'Lena Test' WHERE id = ANY($1)", [[sent.id, next.id]]);

    await requestRedraft(h!.ctx, s.agent, sent.id, "customer_right");
    await drainJobs(h!.ctx);
    const draft = (await currentDraft(h!, s, sent.id))!;
    const body = "Hallo Frau Test,\n\nwir senden Ihnen den grünen Bezug heute kostenlos zu (Bestellung 1002, Paket 00340434161094042557). Den roten dürfen Sie behalten.\n\nIhr Demo-Team";
    const edited = await editDraft(h!.ctx, s.agent, draft.id, { body, expectedVersion: draft.version });
    await sendDraft(h!.ctx, s.agent, draft.id, { expectedVersion: edited.version, acknowledgeWarnings: true });

    const ex = (await one<{ topic: string; decision: string; edited: boolean; final_text: string; customer_text: string; proposed_text: string }>(h!.ctx.db, "SELECT * FROM reply_examples WHERE workspace_id = $1", [s.workspaceId]))!;
    assert.equal(ex.topic, "wrong_item");
    assert.equal(ex.decision, "customer_right");
    assert.equal(ex.edited, true);
    assert.match(ex.final_text, /Den roten dürfen Sie behalten/);
    assert.doesNotMatch(ex.final_text, /Test|1002|00340434161094042557/, ex.final_text);
    assert.match(ex.final_text, /Frau \[Name\]/);
    assert.ok(ex.proposed_text && ex.proposed_text !== ex.final_text);

    const seen = recordingAi(h!);
    await requestRedraft(h!.ctx, s.agent, next.id, "customer_right");
    await drainJobs(h!.ctx);
    const input = seen.at(-1)!;
    assert.equal(input.examples?.length, 1);
    assert.match(input.examples![0]!.finalText, /Den roten dürfen Sie behalten/);
    assert.equal(input.examples![0]!.edited, true);
    const used = (await one<{ n: number }>(h!.ctx.db, "SELECT cardinality(example_ids)::int AS n FROM drafts WHERE conversation_id = $1 AND status = 'proposed'", [next.id]))!;
    assert.equal(used.n, 1);
    const shown = await getCase(h!.ctx, s.agent, next.id);
    assert.equal((shown.drafts[0] as { example_count: number }).example_count, 1);

    // Another topic sees nothing, another workspace sees nothing.
    const other = await caseByThread(h!, s, "conv-shopify-delivered");
    await h!.ctx.db.query("UPDATE conversations SET topic = 'parcel_status' WHERE id = $1", [other.id]);
    await requestRedraft(h!.ctx, s.agent, other.id, "customer_right");
    await drainJobs(h!.ctx);
    assert.equal(seen.at(-1)!.examples, undefined);

    const settings = await getSettings(h!.ctx, s.owner);
    assert.deepEqual(settings.learning, { total: 1, edited: 1, byTopic: [{ topic: "wrong_item", count: 1 }] });
    await assert.rejects(forgetReplyExamples(h!.ctx, s.agent));
    assert.equal(await forgetReplyExamples(h!.ctx, s.owner), 1);
  });

  it("learns nothing when switched off, and nothing from an unchanged template", async () => {
    const s = await synced("enabled");
    await verifyReplyRoute(h!.ctx, s.owner, s.connectionId, { sourcePlatform: "shopify", evidenceNote: "Testantwort kam an" });
    await setSendEnabled(h!.ctx, s.owner, s.connectionId, true);
    const conv = await caseByThread(h!, s, "conv-shopify-wrong");
    const draft = (await currentDraft(h!, s, conv.id))!;
    await sendDraft(h!.ctx, s.agent, draft.id, { expectedVersion: draft.version, acknowledgeWarnings: true });
    assert.equal((await many(h!.ctx.db, "SELECT id FROM reply_examples WHERE workspace_id = $1", [s.workspaceId])).length, 0, "an untouched template teaches nothing");

    await h!.ctx.db.query("UPDATE workspaces SET learn_from_replies = false WHERE id = $1", [s.workspaceId]);
    const other = await caseByThread(h!, s, "conv-shopify-delivered");
    await composeDraft(h!.ctx, s.agent, other.id, "Kommt morgen.");
    const mine = (await currentDraft(h!, s, other.id))!;
    await sendDraft(h!.ctx, s.agent, mine.id, { expectedVersion: mine.version, acknowledgeWarnings: true });
    assert.equal((await many(h!.ctx.db, "SELECT id FROM reply_examples WHERE workspace_id = $1", [s.workspaceId])).length, 0);
  });
});
