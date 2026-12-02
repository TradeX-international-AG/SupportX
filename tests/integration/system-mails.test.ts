import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, afterEach, describe, it } from "node:test";
import { caseCounts, listCases, setCaseCategory, setCategoryRuleCategory } from "../../packages/services/cases.ts";
import { one } from "../../packages/storage/db.ts";
import { caseByThread, closeDb, createHarness, seedWorkspace, syncAndDrain, type Harness } from "./harness.ts";

let h: Harness | null = null;
afterEach(async () => {
  await h?.close();
  h = null;
});
after(closeDb);

const category = async (id: string) => (await one<{ category: string }>(h!.ctx.db, "SELECT category FROM conversations WHERE id = $1", [id]))!.category;
const ids = (rows: Array<Record<string, unknown>>) => rows.map((r) => r.id as string);

describe("system mails next to advertising", () => {
  it("files a sync error under Systemmails on arrival, without draft", async () => {
    h = await createHarness();
    const s = await seedWorkspace(h);
    h.graph.addInbound({ from: "info@wawi.example.invalid", subject: "Fehler bei KAUFLAND Bestand Synchronisation", body: "Artikel 4711: Bestand konnte nicht übertragen werden.", conversationId: "sync-1" });
    await syncAndDrain(h, s);
    const conv = await caseByThread(h, s, "sync-1");
    assert.equal(await category(conv.id), "system");
    assert.equal(await one(h.ctx.db, "SELECT 1 FROM drafts WHERE conversation_id = $1", [conv.id]), null);
    assert.ok(ids(await listCases(h.ctx, s.agent, "orders")).includes(conv.id));
    assert.ok(!ids(await listCases(h.ctx, s.agent, "info")).includes(conv.id));
    assert.equal((await caseCounts(h.ctx, s.agent) as { open: number }).open, 0);
  });

  it("lets a person sort as system mail with a subject rule, and the owner switch the rule to advertising", async () => {
    h = await createHarness();
    const s = await seedWorkspace(h);
    h.graph.addInbound({ from: "shop@partner.example.invalid", subject: "Hinweis zu Lagerplatz 12", body: "Bitte prüfen.", conversationId: "a" });
    h.graph.addInbound({ from: "shop@partner.example.invalid", subject: "Hinweis zu Lagerplatz 13", body: "Bitte prüfen.", conversationId: "b" });
    await syncAndDrain(h, s);
    const a = await caseByThread(h, s, "a");
    const b = await caseByThread(h, s, "b");
    const { moved } = await setCaseCategory(h.ctx, s.agent, a.id, { category: "system", remember: "subject", pattern: "Hinweis zu Lagerplatz *" });
    assert.equal(moved, 1);
    assert.equal(await category(a.id), "system");
    assert.equal(await category(b.id), "system");
    const rule = (await one<{ id: string; category: string }>(h.ctx.db, "SELECT id, category FROM category_rules WHERE workspace_id = $1", [s.workspaceId]))!;
    assert.equal(rule.category, "system");

    await assert.rejects(setCategoryRuleCategory(h.ctx, s.agent, rule.id, "info"), /403|Recht|erlaubt|Rolle/i);
    const changed = await setCategoryRuleCategory(h.ctx, s.owner, rule.id, "info");
    // The case a person decided stays; the one the rule sorted moves along.
    assert.equal(changed.moved, 1);
    assert.equal(await category(a.id), "system");
    assert.equal(await category(b.id), "info");
    assert.ok(ids(await listCases(h.ctx, s.agent, "info")).includes(b.id));
  });

  it("migration 037 moves order notices and sync errors out of Werbung & Infos, also their subject rules", async () => {
    h = await createHarness();
    const s = await seedWorkspace(h);
    h.graph.addInbound({ from: "info@marktplatz.example.invalid", subject: "Neuer Auftrag auf dem Demo Marktplatz: 1AB2CD", body: "Neuer Auftrag.", conversationId: "order" });
    h.graph.addInbound({ from: "info@wawi.example.invalid", subject: "Fehler bei KAUFLAND Bestand Synchronisation", body: "Fehler.", conversationId: "sync" });
    h.graph.addInbound({ from: "news@partner.example.invalid", subject: "Unser Webinar im Dezember", body: "Liebe Partner, jetzt anmelden.", conversationId: "ad" });
    h.graph.addInbound({ from: "kunde@example.invalid", subject: "Wo ist mein Paket?", body: "Ich habe bestellt.", conversationId: "customer" });
    await syncAndDrain(h, s);
    const c = Object.fromEntries(await Promise.all(["order", "sync", "ad", "customer"].map(async (k) => [k, (await caseByThread(h!, s, k)).id] as const)));
    // As before this update: rules said "Werbung/Info".
    await h.ctx.db.query("UPDATE conversations SET category = 'info', category_source = 'rule' WHERE workspace_id = $1 AND id = ANY($2)", [s.workspaceId, [c.order, c.sync, c.ad]]);
    await h.ctx.db.query(
      `INSERT INTO category_rules (workspace_id, match_type, pattern, category) VALUES
         ($1, 'subject_pattern', 'Neuer Auftrag auf dem DocMorris Marktplatz: *', 'info'),
         ($1, 'subject_pattern', 'Fehler bei KAUFLAND Bestand Synchronisation', 'info'),
         ($1, 'from_domain', 'loom.com', 'info')`,
      [s.workspaceId],
    );
    await h.ctx.db.query(readFileSync(new URL("../../packages/storage/migrations/037_system_mails.sql", import.meta.url), "utf8"));
    assert.equal(await category(c.order!), "system");
    assert.equal(await category(c.sync!), "system");
    assert.equal(await category(c.ad!), "info");
    assert.equal(await category(c.customer!), "support");
    const rules = await h.ctx.db.query<{ pattern: string; category: string }>("SELECT pattern, category FROM category_rules WHERE workspace_id = $1", [s.workspaceId]);
    assert.deepEqual(rules.rows.map((r) => [r.pattern, r.category]).sort((x, y) => x[0]!.localeCompare(y[0]!)), [
      ["Fehler bei KAUFLAND Bestand Synchronisation", "system"],
      ["loom.com", "info"],
      ["Neuer Auftrag auf dem DocMorris Marktplatz: *", "system"],
    ]);
  });
});
