import assert from "node:assert/strict";
import { after, afterEach, describe, it } from "node:test";
import { getCase } from "../../packages/services/cases.ts";
import { refreshOrderLink } from "../../packages/services/matching.ts";
import { caseByThread, closeDb, createHarness, loadDemoMails, seedWorkspace, syncAndDrain, type Harness } from "./harness.ts";

let h: Harness | null = null;
afterEach(async () => {
  await h?.close();
  h = null;
});
after(closeDb);

describe("Bestand bei den Positionen", () => {
  it("shows the stock from weclapp in the case and updates it on refresh without flagging the order as changed", async () => {
    h = await createHarness();
    const s = await seedWorkspace(h);
    loadDemoMails(h.graph);
    await syncAndDrain(h, s);
    const conv = await caseByThread(h, s, "conv-amazon-wismo");
    const lines = async () => ((await getCase(h!.ctx, s.agent, conv.id)).orderLink as { snapshot: { lines: Array<{ stock?: unknown; articleUrl?: string }> } }).snapshot.lines;

    assert.deepEqual((await lines())[0]!.stock, { state: "read", quantity: 15 });
    assert.match((await lines())[0]!.articleUrl ?? "", /\/webapp\/view\/products\/articles\/ArticleDetail\.page\?entityId=ART-soi-1$/);

    h.weclapp.data.warehouseStock!.push({ id: "ws-new", articleId: "ART-soi-1", warehouseId: "wh-1", storagePlaceId: "sp-9", quantity: "5" });
    const refreshed = await refreshOrderLink(h.ctx, s.agent, conv.id);
    assert.equal(refreshed.changed, false, "a stock change alone does not ask to reread the draft");
    assert.deepEqual((await lines())[0]!.stock, { state: "read", quantity: 20 });
  });
});
