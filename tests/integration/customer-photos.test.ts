import assert from "node:assert/strict";
import { after, afterEach, describe, it } from "node:test";
import type { AiProvider, Proposal, ProposalInput } from "../../packages/core/contracts.ts";
import { RulesProvider } from "../../packages/ai/rules.ts";
import { renderCaseInput } from "../../packages/ai/prompt.ts";
import { getCase } from "../../packages/services/cases.ts";
import { asksForPhoto, requestRedraft } from "../../packages/services/replies.ts";
import { drainJobs } from "../../packages/services/worker.ts";
import { caseByThread, closeDb, createHarness, currentDraft, seedWorkspace, syncAndDrain, type Harness } from "./harness.ts";

let h: Harness | null = null;
afterEach(async () => {
  await h?.close();
  h = null;
});
after(closeDb);

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");

/** Stand-in for a model that can see images: records what it got and answers like the real prompt asks. */
class FakeVision implements AiProvider {
  readonly id = "claude";
  readonly model = "fake-vision";
  readonly promptVersion = "test";
  readonly vision = true;
  inputs: ProposalInput[] = [];
  reply = "Guten Tag,\n\nvielen Dank für Ihre Fotos. Als Entschädigung bieten wir Ihnen gern eine Erstattung von 20 % des Warenwerts an. Geben Sie uns kurz Bescheid, ob das für Sie passt.\n\nGrüße";
  async propose(input: ProposalInput): Promise<Proposal> {
    this.inputs.push(input);
    return {
      intent: "damaged_item", language: "de", summary: "Dose offen", replyText: this.reply, citedFactIds: [], missingInformation: [],
      suggestedActions: ["propose_refund"], risks: ["refund"],
      damageAssessment: { finding: "1 von 3 Dosen offen, etwa die Hälfte ausgelaufen.", refundPercent: 20 },
    };
  }
}

describe("customer photos in the reply draft", () => {
  it("gives the photos to a model that can see them, stores its damage estimate and never asks for a photo again", async () => {
    h = await createHarness();
    const s = await seedWorkspace(h);
    const vision = new FakeVision();
    (h.ctx as { ai: AiProvider }).ai = vision;
    h.graph.addInbound({
      from: "kunde@example.invalid", subject: "Dose aufgegangen – Bestellung #1002", body: "Leider ist eine Dose aufgegangen. Foto anbei. Bestellnummer 1002", conversationId: "photo",
      attachments: [
        { id: "p1", name: "image.jpg", contentType: "image/jpeg", contentBytes: PNG.toString("base64") },
        { id: "p2", name: "rechnung.pdf", contentType: "application/pdf", contentBytes: Buffer.from("%PDF-1.4").toString("base64") },
        { id: "p3", name: "logo.png", contentType: "image/png", contentBytes: PNG.toString("base64"), isInline: true },
      ],
    });
    await syncAndDrain(h, s);
    const conv = await caseByThread(h, s, "photo");
    await requestRedraft(h.ctx, s.agent, conv.id, "customer_right");
    await drainJobs(h.ctx);

    const input = vision.inputs.at(-1)!;
    assert.deepEqual(input.customerImages?.map((i) => [i.name, i.contentType, i.data?.equals(PNG)]), [["image.jpg", "image/jpeg", true]], "only the customer's photo, no PDF, no inline logo");
    assert.match(renderCaseInput(input), /<customer_images count="1" attached_above="1">/);

    const draft = (await currentDraft(h, s, conv.id))!;
    assert.match(draft.body, /20 % des Warenwerts/);
    const data = await getCase(h.ctx, s.agent, conv.id);
    const stored = data.drafts[0] as { damage_assessment: { finding: string; refundPercent: number; photos: number }; issues: Array<{ code: string }> };
    assert.deepEqual(stored.damage_assessment, { finding: "1 von 3 Dosen offen, etwa die Hälfte ausgelaufen.", refundPercent: 20, photos: 1 });
    assert.ok(!stored.issues.some((i) => i.code === "PHOTO_ALREADY_SENT"));

    // A model that still asks for a photo gets a visible warning.
    vision.reply = "Guten Tag,\n\nbitte senden Sie uns ein Foto der Dose.\n\nGrüße";
    await requestRedraft(h.ctx, s.agent, conv.id, "ask_customer");
    await drainJobs(h.ctx);
    const again = (await getCase(h.ctx, s.agent, conv.id)).drafts[0] as { issues: Array<{ code: string }> };
    assert.ok(again.issues.some((i) => i.code === "PHOTO_ALREADY_SENT"), JSON.stringify(again.issues));
  });

  it("the free templates thank for photos instead of asking for them, and download nothing", async () => {
    h = await createHarness();
    const s = await seedWorkspace(h);
    h.graph.addInbound({
      from: "kunde@example.invalid", subject: "Kaputt – Bestellung #1002", body: "Die Lieferung ist beschädigt angekommen. Bestellnummer 1002", conversationId: "photo-rules",
      attachments: [{ id: "p1", name: "schaden.jpg", contentType: "image/jpeg", contentBytes: PNG.toString("base64") }],
    });
    await syncAndDrain(h, s);
    const conv = await caseByThread(h, s, "photo-rules");
    await requestRedraft(h.ctx, s.agent, conv.id, "ask_customer");
    await drainJobs(h.ctx);
    const draft = (await currentDraft(h, s, conv.id))!;
    assert.ok(!asksForPhoto(draft.body), draft.body);
    assert.match(draft.body, /Ihre Fotos/);
    const stored = (await getCase(h.ctx, s.agent, conv.id)).drafts[0] as { damage_assessment: unknown };
    assert.equal(stored.damage_assessment, null, "no estimate without a model that saw the photos");
  });
});

describe("asking for photos", () => {
  it("recognises requests for photos, not other mentions", () => {
    assert.ok(asksForPhoto("Falls möglich, senden Sie uns gern ein Foto der betroffenen Dose."));
    assert.ok(asksForPhoto("Bitte schicken Sie uns Bilder der Verpackung."));
    assert.ok(asksForPhoto("Could you send us a photo of the label?"));
    assert.ok(!asksForPhoto("Vielen Dank für Ihre Fotos. Wir prüfen das."));
  });

  it("the templates still ask for photos when none were sent", async () => {
    const p = await new RulesProvider().propose({
      messages: [{ direction: "inbound", text: "Ware kaputt", at: "" }], facts: [{ id: "order", text: "Auftrag", source: "weclapp" }],
      orderStatus: "unique", sourcePlatform: "shopify", language: "de", tone: "", signature: "Grüße", decision: "ask_customer",
    });
    assert.ok(asksForPhoto(p.replyText));
  });
});
