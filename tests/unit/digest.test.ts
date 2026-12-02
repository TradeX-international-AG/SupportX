import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { cleanDigest, ruleDigest } from "../../packages/core/digest.ts";
import type { DigestInput } from "../../packages/core/contracts.ts";

const input: DigestInput = {
  tab: "system",
  mails: [
    { ref: "m1", from: "info@wawi.example.invalid", subject: "Fehler bei KAUFLAND Bestand Synchronisation", receivedAt: "2026-11-30T07:04:00Z", text: "Artikel 4711" },
    { ref: "m2", from: "info@wawi.example.invalid", subject: "Fehler bei KAUFLAND Bestand Synchronisation", receivedAt: "2026-11-30T10:27:00Z", text: "Artikel 4712" },
    { ref: "m3", from: "noreply@markt.example.invalid", subject: "Neuer Auftrag auf dem Demo Marktplatz: 1AB", receivedAt: "2026-11-30T11:00:00Z", text: "Neuer Auftrag" },
    { ref: "m4", from: "noreply@markt.example.invalid", subject: "Neuer Auftrag auf dem Demo Marktplatz: 2CD", receivedAt: "2026-11-30T12:00:00Z", text: "Neuer Auftrag" },
    { ref: "m5", from: "seller@markt.example.invalid", subject: "Ihr Konto", receivedAt: "2026-11-30T12:00:00Z", text: "Ihr Angebot wurde gesperrt. Bitte innerhalb der Frist reagieren." },
  ],
};

describe("tab digest without AI", () => {
  it("groups by subject pattern and keeps errors and account warnings open", () => {
    const d = ruleDigest(input);
    assert.equal(d.groups.length, 3);
    const sync = d.groups.find((g) => g.refs.includes("m1"))!;
    assert.deepEqual(sync.refs, ["m1", "m2"]);
    assert.ok(sync.important);
    assert.ok(d.groups.find((g) => g.refs.includes("m5"))!.important);
    const orders = d.groups.find((g) => g.refs.includes("m3"))!;
    assert.deepEqual(orders.refs, ["m3", "m4"]);
    assert.equal(orders.important, false);
    assert.match(d.overview, /5 Mails in 3 Gruppen. 3 davon/);
  });
});

describe("tab digest from a model", () => {
  it("drops unknown and duplicate refs and keeps forgotten mails open", () => {
    const d = cleanDigest(input, {
      overview: "Übersicht",
      groups: [
        { title: "Aufträge", summary: "2 neue Aufträge", important: false, reason: "egal", refs: ["m3", "m4", "m99"] },
        { title: "Sync", summary: "Kaufland-Sync", important: true, reason: "wiederholt", refs: ["m1", "m2", "m3"] },
      ],
    });
    assert.deepEqual(d.groups.map((g) => g.refs), [["m3", "m4"], ["m1", "m2"], ["m5"]]);
    assert.equal(d.groups[0]!.reason, "");
    assert.ok(d.groups[2]!.important, "a mail the model forgot stays open");
  });
});
