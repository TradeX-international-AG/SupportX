import assert from "node:assert/strict";
import { after, afterEach, describe, it } from "node:test";
import type { AiProvider, DigestInput } from "../../packages/core/contracts.ts";
import { digestAndCloseTab, listTabDigests } from "../../packages/services/digests.ts";
import { one } from "../../packages/storage/db.ts";
import { caseByThread, closeDb, createHarness, seedWorkspace, syncAndDrain, type Harness } from "./harness.ts";

let h: Harness | null = null;
afterEach(async () => {
  await h?.close();
  h = null;
});
after(closeDb);

const status = async (id: string) => (await one<{ status: string }>(h!.ctx.db, "SELECT status FROM conversations WHERE id = $1", [id]))!.status;
const FAR = "2100-01-01T00:00:00.000Z";

async function seedSystemMails() {
  h = await createHarness();
  const s = await seedWorkspace(h);
  h.graph.addInbound({ from: "info@wawi.example.invalid", subject: "Fehler bei KAUFLAND Bestand Synchronisation", body: "Artikel 4711.", conversationId: "sync-1" });
  h.graph.addInbound({ from: "info@wawi.example.invalid", subject: "Fehler bei KAUFLAND Bestand Synchronisation", body: "Artikel 4712.", conversationId: "sync-2" });
  h.graph.addInbound({ from: "noreply@markt.example.invalid", subject: "Neuer Auftrag auf dem Demo Marktplatz: 1AB2CD", body: "Neuer Auftrag.", conversationId: "order-1" });
  await syncAndDrain(h, s);
  const ids = Object.fromEntries(await Promise.all(["sync-1", "sync-2", "order-1"].map(async (k) => [k, (await caseByThread(h!, s, k)).id] as const)));
  return { s, ids };
}

describe("Zusammenfassung erstellen und schließen", () => {
  it("without AI: groups, closes order notices and keeps the sync errors open", async () => {
    const { s, ids } = await seedSystemMails();
    const d = await digestAndCloseTab(h!.ctx, s.agent, "orders", FAR);
    assert.equal(d.writtenBy, "rules");
    assert.equal(d.mailCount, 3);
    assert.equal(d.closedCount, 1);
    assert.equal(d.keptOpenCount, 2);
    assert.equal(await status(ids["order-1"]!), "closed");
    assert.equal(await status(ids["sync-1"]!), "open");
    const stored = await listTabDigests(h!.ctx, s.viewer, "orders");
    assert.equal(stored.length, 1);
    assert.equal(stored[0]!.groups.reduce((n, g) => n + g.cases.length, 0), 3);
    await assert.rejects(digestAndCloseTab(h!.ctx, s.viewer, "orders", FAR));
  });

  it("uses the workspace's AI, keeps what it marks important, and falls back to the rules when it fails", async () => {
    const { s, ids } = await seedSystemMails();
    let seen: DigestInput | null = null;
    h!.ctx.ai = {
      ...h!.ctx.ai,
      digest: async (input: DigestInput) => {
        seen = input;
        return {
          overview: "Zwei Sync-Fehler und ein Auftrag.",
          groups: [{ title: "Alles", summary: "Routine", important: false, reason: "", refs: input.mails.filter((m) => m.subject.startsWith("Neuer")).map((m) => m.ref) },
            { title: "Sync", summary: "Kaufland", important: true, reason: "Bestand wird nicht übertragen", refs: input.mails.filter((m) => m.subject.startsWith("Fehler")).map((m) => m.ref) }],
        };
      },
    } as AiProvider;
    await h!.ctx.db.query("UPDATE workspaces SET ai_enabled = true WHERE id = $1", [s.workspaceId]);
    const d = await digestAndCloseTab(h!.ctx, s.agent, "orders", FAR);
    assert.equal(d.writtenBy, "claude");
    assert.ok(seen!.mails.every((m) => /^m\d+$/.test(m.ref)), "the model sees refs, no ids");
    assert.equal(await status(ids["sync-2"]!), "open");
    assert.equal(await status(ids["order-1"]!), "closed");

    // Nothing open any more except the two kept ones; a failing provider still gives an overview.
    h!.ctx.ai = { ...h!.ctx.ai, digest: async () => { throw new Error("down"); } } as AiProvider;
    const again = await digestAndCloseTab(h!.ctx, s.agent, "orders", FAR);
    assert.equal(again.writtenBy, "rules");
    assert.equal(again.mailCount, 2);
    await assert.rejects(digestAndCloseTab(h!.ctx, s.agent, "info", FAR), /nichts Offenes/);
  });
});
