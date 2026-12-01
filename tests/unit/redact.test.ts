import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { meaningfullyEdited, redactForExample } from "../../packages/core/redact.ts";
import { renderCaseInput } from "../../packages/ai/prompt.ts";

describe("examples without other customers' data", () => {
  it("replaces names, addresses, numbers, links and the signature", () => {
    const text = [
      "Hallo Frau Beispiel,",
      "Ihre Bestellung 302-1234567-7654321 (Paket 00340434161094042557) geht an Musterstraße 12, 12345 Berlin.",
      "Rückfragen an erika@kunde.example oder +49 170 1234567, Sendung: https://tracking.example/abc?id=1.",
      "Liebe Grüße an Erika!",
      "",
      "Viele Grüße\nIhr Team",
    ].join("\n");
    const out = redactForExample({ text, customerName: "Erika Beispiel", signature: "Viele Grüße\nIhr Team" });
    for (const leak of ["Beispiel", "Erika", "302-1234567", "00340434161094042557", "Musterstraße", "12345", "erika@", "170 1234567", "tracking.example", "Ihr Team"]) {
      assert.ok(!out.includes(leak), `${leak} in ${out}`);
    }
    assert.match(out, /Frau \[Name\]/);
    assert.match(out, /\[Signatur\]$/);
    assert.match(out, /geht an/);
  });

  it("keeps ordinary words and short names apart", () => {
    const out = redactForExample({ text: "Hallo,\nder Artikel ist unterwegs. Alles Gute!", customerName: "Al Teo" });
    assert.equal(out, "Hallo,\nder Artikel ist unterwegs. Alles Gute!");
  });

  it("treats only real changes as an edit", () => {
    assert.equal(meaningfullyEdited("a  b\n", "a b"), false);
    assert.equal(meaningfullyEdited("a b", "a c"), true);
    assert.equal(meaningfullyEdited(null, "a"), true);
  });

  it("puts examples into the case input as guidance, after the rules and before the conversation", () => {
    const base = { messages: [{ direction: "inbound" as const, text: "Wo ist mein Paket?", at: "2026-12-01T08:00:00Z" }], facts: [], orderStatus: "unique" as const, sourcePlatform: "shopify" as const, language: "de", tone: "freundlich", signature: "Team" };
    assert.doesNotMatch(renderCaseInput(base), /team_examples/);
    const withEx = renderCaseInput({ ...base, examples: [{ topic: "parcel_status", decision: null, customerText: "Wo bleibt es?", finalText: "Ihr Paket ist laut [Link] unterwegs.", edited: true }] });
    assert.match(withEx, /<team_examples note="[^"]*Never take facts/);
    assert.match(withEx, /corrected_by_team="true"/);
    assert.ok(withEx.indexOf("<team_examples") < withEx.indexOf("<customer_conversation>"));
  });
});
