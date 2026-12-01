import assert from "node:assert/strict";
import { after, afterEach, describe, it } from "node:test";
import { getCase } from "../../packages/services/cases.ts";
import type { ServiceError } from "../../packages/services/context.ts";
import { composeDraft, polishDraft, refundReplyDraft, refundReplyText, requestRedraft } from "../../packages/services/replies.ts";
import { drainJobs } from "../../packages/services/worker.ts";
import { enqueue } from "../../packages/services/jobs.ts";
import { many } from "../../packages/storage/db.ts";
import { checkDraft } from "../../packages/core/draft-check.ts";
import { caseByThread, closeDb, createHarness, currentDraft, loadDemoMails, seedWorkspace, type Harness } from "./harness.ts";

let h: Harness | null = null;
afterEach(async () => {
  await h?.close();
  h = null;
});
after(closeDb);

describe("decision before the reply", () => {
  it("writes no reply on its own when pre-drafts are off, only after a person decided, and keeps the decision", async () => {
    h = await createHarness();
    const s = await seedWorkspace(h);
    await h.ctx.db.query("UPDATE workspaces SET pre_draft = false WHERE id = $1", [s.workspaceId]);
    loadDemoMails(h.graph);
    await enqueue(h.ctx.db, { workspaceId: s.workspaceId, type: "mail.sync", payload: { connectionId: s.connectionId }, dedupeKey: `mail.sync:${s.connectionId}` });
    await drainJobs(h.ctx, { maxJobs: 500 });
    assert.equal((await many(h.ctx.db, "SELECT id FROM drafts WHERE workspace_id = $1", [s.workspaceId])).length, 0, "no draft (and no AI cost) without a click");

    const conv = await caseByThread(h, s, "conv-shopify-wrong");
    await assert.rejects(requestRedraft(h.ctx, s.agent, conv.id, "gift" as never), (e: ServiceError) => e.code === "INVALID");
    await requestRedraft(h.ctx, s.agent, conv.id, "customer_right");
    await drainJobs(h.ctx);
    const draft = (await currentDraft(h, s, conv.id))!;
    assert.match(draft.body, /Sie haben recht/);
    const data = await getCase(h.ctx, s.agent, conv.id);
    assert.equal((data.drafts[0] as { decision: string }).decision, "customer_right");
    assert.equal(data.writer, "rules");

    // The demo order title says green, the linked weclapp article red: the case shows it.
    assert.ok(data.titleHints.some((t) => t.includes("Kissenbezug 40x40, rot")), JSON.stringify(data.titleHints));

    await requestRedraft(h.ctx, s.agent, conv.id, "customer_wrong");
    await drainJobs(h.ctx);
    assert.match((await currentDraft(h, s, conv.id))!.body, /sorgfältig geprüft/);
  });

  it("shows in the case that the reply is being written and why it failed, never silently", async () => {
    h = await createHarness();
    const s = await seedWorkspace(h);
    loadDemoMails(h.graph);
    await enqueue(h.ctx.db, { workspaceId: s.workspaceId, type: "mail.sync", payload: { connectionId: s.connectionId }, dedupeKey: `mail.sync:${s.connectionId}` });
    await drainJobs(h.ctx, { maxJobs: 500 });
    const conv = await caseByThread(h, s, "conv-shopify-wrong");
    assert.equal((await getCase(h.ctx, s.agent, conv.id)).draftJob, null);

    await requestRedraft(h.ctx, s.agent, conv.id, "customer_right");
    const writing = (await getCase(h.ctx, s.agent, conv.id)).draftJob;
    assert.equal(writing?.state, "writing");
    assert.equal(writing?.decision, "customer_right");

    // The worker gave up (e.g. Claude rejected the key): the case names the reason.
    await h.ctx.db.query("UPDATE jobs SET status = 'failed', last_error = 'Claude: credit balance too low', updated_at = now() WHERE type = 'case.draft' AND workspace_id = $1", [s.workspaceId]);
    const failed = (await getCase(h.ctx, s.agent, conv.id)).draftJob;
    assert.equal(failed?.state, "failed");
    assert.match(failed?.state === "failed" ? failed.error : "", /credit balance/);

    // A new click writes the reply; the old failure no longer shows.
    await requestRedraft(h.ctx, s.agent, conv.id, "customer_right");
    await drainJobs(h.ctx);
    assert.match((await currentDraft(h, s, conv.id))!.body, /Sie haben recht/);
    assert.equal((await getCase(h.ctx, s.agent, conv.id)).draftJob, null);
  });

  it("writes the refund reply when 'Bestellung erstatten' is clicked, without claiming the refund is done", async () => {
    for (const lang of ["de", "en"]) {
      const text = refundReplyText(lang, "302-1234567-1234567", "Ihr Team");
      const issues = checkDraft({ text, citedFactIds: [], facts: [], order: null, orderStatus: "unique", allowedLinkPrefixes: [] });
      assert.deepEqual(issues, [], `${lang}: ${JSON.stringify(issues)}`);
    }
    h = await createHarness();
    const s = await seedWorkspace(h);
    loadDemoMails(h.graph);
    await enqueue(h.ctx.db, { workspaceId: s.workspaceId, type: "mail.sync", payload: { connectionId: s.connectionId }, dedupeKey: `mail.sync:${s.connectionId}` });
    await drainJobs(h.ctx, { maxJobs: 500 });
    const conv = await caseByThread(h, s, "conv-shopify-wrong");
    await assert.rejects(refundReplyDraft(h.ctx, s.viewer, conv.id), (e: ServiceError) => e.code === "FORBIDDEN");
    await requestRedraft(h.ctx, s.agent, conv.id, "customer_right");
    await drainJobs(h.ctx);
    await refundReplyDraft(h.ctx, s.agent, conv.id);
    const draft = (await currentDraft(h, s, conv.id))!;
    assert.match(draft.body, /erstatten Ihnen .* umgehend/);
    const data = await getCase(h.ctx, s.agent, conv.id);
    assert.equal((data.drafts[0] as { decision: string }).decision, "refund");
    assert.equal(data.drafts.filter((d) => (d as { status: string }).status === "proposed" || (d as { status: string }).status === "edited").length, 1, "the earlier draft is replaced");
    assert.ok(!(draft.issues as Array<{ severity: string }>).some((i) => i.severity === "block"), JSON.stringify(draft.issues));
  });

  it("rewrites the person's own text only with a language model and saves it as an edit", async () => {
    h = await createHarness();
    const s = await seedWorkspace(h);
    loadDemoMails(h.graph);
    await enqueue(h.ctx.db, { workspaceId: s.workspaceId, type: "mail.sync", payload: { connectionId: s.connectionId }, dedupeKey: `mail.sync:${s.connectionId}` });
    await drainJobs(h.ctx, { maxJobs: 500 });
    const conv = await caseByThread(h, s, "conv-shopify-wrong");
    await requestRedraft(h.ctx, s.agent, conv.id, "ask_customer");
    await drainJobs(h.ctx);
    const draft = (await currentDraft(h, s, conv.id))!;
    await assert.rejects(polishDraft(h.ctx, s.agent, draft.id, { body: "schick foto", expectedVersion: draft.version }), (e: ServiceError) => e.code === "NO_AI");

    const seen: string[] = [];
    h.ctx.ai = { ...h.ctx.ai, id: "claude", model: "test", promptVersion: "t", propose: h.ctx.ai.propose.bind(h.ctx.ai), polish: async (input) => { seen.push(input.text); return `Guten Tag,\n\nkönnten Sie uns bitte ein Foto senden?\n\nViele Grüße`; } };
    await assert.rejects(polishDraft(h.ctx, s.viewer, draft.id, { body: "x", expectedVersion: draft.version }), (e: ServiceError) => e.code === "FORBIDDEN");
    const result = await polishDraft(h.ctx, s.agent, draft.id, { body: "schick foto", expectedVersion: draft.version });
    assert.deepEqual(seen, ["schick foto"]);
    assert.match(result.body, /könnten Sie uns bitte ein Foto senden/);
    assert.equal(result.version, draft.version + 1);
    const saved = (await currentDraft(h, s, conv.id))!;
    assert.equal(saved.status, "edited");
    assert.equal(saved.body, result.body);
  });

  it("turns what the person typed into the reply ('Individuell')", async () => {
    h = await createHarness();
    const s = await seedWorkspace(h);
    loadDemoMails(h.graph);
    await enqueue(h.ctx.db, { workspaceId: s.workspaceId, type: "mail.sync", payload: { connectionId: s.connectionId }, dedupeKey: `mail.sync:${s.connectionId}` });
    await drainJobs(h.ctx, { maxJobs: 500 });
    const conv = await caseByThread(h, s, "conv-shopify-wrong");
    await assert.rejects(composeDraft(h.ctx, s.agent, conv.id, "  "), (e: ServiceError) => e.code === "INVALID");
    await assert.rejects(composeDraft(h.ctx, s.viewer, conv.id, "x"), (e: ServiceError) => e.code === "FORBIDDEN");

    const plain = await composeDraft(h.ctx, s.agent, conv.id, "Die richtige Farbe geht heute raus.");
    assert.equal(plain.worded, false);
    const first = (await currentDraft(h, s, conv.id))!;
    assert.match(first.body, /^Guten Tag,\n\nDie richtige Farbe geht heute raus\.\n\n/);

    h.ctx.ai = { ...h.ctx.ai, id: "claude", model: "test", promptVersion: "t", propose: h.ctx.ai.propose.bind(h.ctx.ai), polish: async (input) => `Guten Tag,\n\nwir entschuldigen uns: ${input.text}\n\nViele Grüße` };
    const worded = await composeDraft(h.ctx, s.agent, conv.id, "sorry, richtige Farbe geht heute raus");
    assert.equal(worded.worded, true);
    const draft = (await currentDraft(h, s, conv.id))!;
    assert.equal(draft.id, worded.draftId);
    assert.match(draft.body, /wir entschuldigen uns: sorry, richtige Farbe geht heute raus/);
    const rows = await many<{ status: string; decision: string }>(h.ctx.db, "SELECT status, decision FROM drafts WHERE conversation_id = $1 ORDER BY created_at", [conv.id]);
    // First the proposal written on arrival (no decision), then the two typed replies.
    assert.deepEqual(rows.map((r) => [r.status, r.decision]), [["superseded", null], ["superseded", "custom"], ["edited", "custom"]]);
  });
});
