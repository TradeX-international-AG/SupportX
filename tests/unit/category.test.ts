import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { OWN_COPY_REASON, SYSTEM_NOTICE_REASON, categorizeMail, systemNoticeOf } from "../../packages/core/category.ts";
import { isOrderNotice, isSystemMail, systemMailLabel } from "../../packages/core/order-notice.ts";
import { systemMailOf } from "../../packages/core/category.ts";

const mail = (over: Partial<Parameters<typeof categorizeMail>[0]> = {}) => ({
  from: { address: "kunde@example.invalid" }, subject: "Frage", bodyText: "Hallo", headers: {}, hasOrderReference: false, ...over,
});

describe("request or advertising", () => {
  it("files a marketplace promotion to partners as info", () => {
    const d = categorizeMail(mail({
      from: { address: "marketplace@partner-shop.example.invalid" },
      subject: "Singles Day 2026 – Jetzt für unsere Voucher-Aktionen anmelden!",
      bodyText: "Liebe Marketplace-Partner,\nder Singles Day steht vor der Tür! Die Voucher-Aktionen stehen ab sofort unter Promotions zur Anmeldung bereit.",
    }));
    assert.equal(d.category, "info");
    assert.match(d.reason, /Anrede an Händler/);
  });

  it("files English partner news and bulk mail headers as info", () => {
    assert.equal(categorizeMail(mail({ subject: "Top brands in demand on our marketplace", bodyText: "Dear partner, these brands sell well." })).category, "info");
    assert.equal(categorizeMail(mail({ headers: { "list-unsubscribe": "<https://x.invalid/u>" }, bodyText: "Unser neues Sortiment" })).category, "info");
  });

  it("keeps customer requests, even with promo words or a newsletter footer", () => {
    assert.equal(categorizeMail(mail({ subject: "Wo bleibt meine Bestellung?", bodyText: "Ich habe beim Singles Day bestellt, wann kommt mein Paket?" })).category, "support");
    assert.equal(categorizeMail(mail({ subject: "Rückfrage", bodyText: "Newsletter abbestellen hat nicht geklappt", hasOrderReference: true })).category, "support");
    assert.equal(categorizeMail(mail({ subject: "Produktfrage", bodyText: "Ist das Mittel auch für Kinder geeignet?" })).category, "support");
  });

  it("lets the operator's sender rules win, address before domain", () => {
    const rules = [
      { matchType: "from_domain" as const, pattern: "shop.example.invalid", category: "info" as const },
      { matchType: "from_address" as const, pattern: "support@shop.example.invalid", category: "support" as const },
    ];
    assert.equal(categorizeMail(mail({ from: { address: "news@mail.shop.example.invalid" } }), rules).category, "info");
    const d = categorizeMail(mail({ from: { address: "support@shop.example.invalid" }, bodyText: "Liebe Partner, Webinar" }), rules);
    assert.equal(d.category, "support");
    assert.equal(d.source, "rule");
  });
});

describe("own copies from Amazon", () => {
  const amazon = { address: "donotreply@amazon.com", name: "Amazon.de" };
  it("sorts out the copy of a message we sent, even with an order number in it", () => {
    const d = categorizeMail({ from: amazon, subject: "Deine E-Mail an Erika", bodyText: "[Amazon.com] Sehr geehrte(r) Demo-Händler,\nHier ist eine Kopie der E-Mail, die du an Erika gesendet hast.\nBestellnummer 302-1234567-7654321", headers: {}, hasOrderReference: true });
    assert.equal(d.category, "info");
    assert.equal(d.reason, OWN_COPY_REASON);
    assert.equal(categorizeMail({ from: amazon, subject: "Your e-mail to Max", bodyText: "Here is a copy of the e-mail you sent to Max.", headers: {}, hasOrderReference: true }).category, "info");
  });
  it("keeps a real buyer message a request", () => {
    const d = categorizeMail({ from: { address: "kunde@marketplace.amazon.de" }, subject: "Frage zur Bestellung", bodyText: "Ich habe eine Kopie der Rechnung gebraucht, die Sie mir gesendet haben.", headers: {}, hasOrderReference: true });
    assert.equal(d.category, "support");
  });
});

describe("marketplace system notices", () => {
  it("files seller notices from the bare amazon domain as system mails, despite order number and refund words", () => {
    for (const [address, subject] of [
      ["donotreply@amazon.com", "Dein SAFE-T-Antrag 10000-20000-3000000 wurde für die Bestellung 302-0000000-0000001 eingereicht"],
      ["seller-notification@amazon.de", "Benachrichtigung zur Rücksendegenehmigung für die Bestellung 302-0000000-0000002"],
      ["seller-notification@amazon.de", "9.99 EUR Rückerstattung veranlasst – Bestellung 302-0000000-0000003"],
    ] as const) {
      const d = categorizeMail(mail({ from: { address }, subject, bodyText: "Wir haben eine Rückerstattung veranlasst. Rücksendung: ja", hasOrderReference: true }));
      assert.equal(d.category, "system", subject);
      assert.equal(d.reason, SYSTEM_NOTICE_REASON);
    }
  });

  it("keeps buyer mails relayed by the marketplace and claims against us as requests", () => {
    assert.equal(systemNoticeOf({ from: { address: "abc123@marketplace.amazon.de" }, subject: "Frage zur Bestellung" }), null);
    assert.equal(categorizeMail(mail({ from: { address: "abc123@marketplace.amazon.de" }, subject: "Rücksendung", hasOrderReference: true })).category, "support");
    assert.equal(systemNoticeOf({ from: { address: "atoz-guarantee-no-reply@amazon.de" }, subject: "A-bis-z-Garantieantrag für Bestellung 302-0000000-0000004" }), null);
    assert.equal(systemNoticeOf({ from: { address: "x@notamazon.de" }, subject: "Hinweis" }), null);
  });

  it("lets an operator rule overrule the built-in notice detection", () => {
    const rules = [{ matchType: "from_address" as const, pattern: "donotreply@amazon.com", category: "support" as const }];
    assert.equal(categorizeMail(mail({ from: { address: "donotreply@amazon.com" }, subject: "Hinweis" }), rules).category, "support");
  });
});

describe("order notifications next to advertising", () => {
  const info = (subject: string, category_reason: string | null = null) => ({ category: "info", subject, category_reason });
  it("recognises order mails from marketplaces and shops", () => {
    for (const s of [
      "Neuer Auftrag auf dem DocMorris Marktplatz: 1PH5BD",
      "Neue Bestellung eingegangen: 123-456",
      "Bestellung erhalten – 4711",
      "New order: #1001",
      "[Auwald] Bestellung #1001 aufgegeben von Erika",
      "Sie haben verkauft: Artikel wurde verkauft",
      "You've sold your item",
    ]) assert.ok(isOrderNotice(info(s)), s);
  });
  it("puts marketplace system notices (refund issued) with the orders", () => {
    assert.ok(isOrderNotice(info("12.9 EUR Rückerstattung veranlasst – Bestellung 028-1", SYSTEM_NOTICE_REASON)));
  });
  it("keeps newsletters and webinars under Werbung & Infos", () => {
    for (const s of ["Your Weekly Webinar Digest: Upcoming Sessions & On-Demand Replays", "Tomorrow: your live AGL walkthrough. Quote, book, and track in Seller Central", "Singles Day 2026 – Jetzt anmelden"]) {
      assert.ok(!isOrderNotice(info(s)), s);
    }
  });
  it("never moves a customer request", () => {
    assert.ok(!isOrderNotice({ category: "support", subject: "Neue Bestellung kommt nicht an", category_reason: null }));
  });
});

describe("system mails", () => {
  it("files sync and import errors of connected systems as system mails, whoever sends them", () => {
    for (const subject of [
      "Fehler bei KAUFLAND Bestand Synchronisation",
      "Synchronisation fehlgeschlagen: Otto Preise",
      "Import fehlgeschlagen (Artikel)",
      "Error: feed upload failed",
      "Warnung beim Bestandsabgleich",
    ]) {
      const d = categorizeMail(mail({ from: { address: "info@wawi.example.invalid" }, subject, hasOrderReference: true }));
      assert.equal(d.category, "system", subject);
      assert.equal(d.reason, "Fehlermeldung eines Systems");
    }
  });

  it("files order notifications from an automatic sender as system mails", () => {
    const d = categorizeMail(mail({ from: { address: "noreply@marktplatz.example.invalid" }, subject: "Neuer Auftrag auf dem Demo Marktplatz: 1AB2CD", hasOrderReference: true }));
    assert.equal(d.category, "system");
    assert.equal(categorizeMail(mail({ from: { address: "shop@example.invalid" }, subject: "Bestellung #1001 aufgegeben", headers: { "auto-submitted": "auto-generated" } })).category, "system");
  });

  it("files bounces from the mail server as system mails", () => {
    assert.equal(categorizeMail(mail({ from: { address: "MAILER-DAEMON@mail.example.invalid" }, subject: "Unzustellbar: Ihre Bestellung 4711" })).category, "system");
  });

  it("keeps customers who write about an order a request", () => {
    assert.equal(categorizeMail(mail({ subject: "Neue Bestellung kommt nicht an", hasOrderReference: true })).category, "support");
    assert.equal(categorizeMail(mail({ from: { address: "noreply@shop.example.invalid" }, subject: "Neue Bestellung - wo ist mein Paket?" })).category, "support");
    assert.equal(systemMailOf({ from: { address: "kunde@example.invalid" }, subject: "Fehler in meiner Bestellung", headers: {} }), null);
    assert.equal(systemMailOf({ from: { address: "kunde@example.invalid" }, subject: "Papier fehlt, Fehler bei der Lieferung", headers: {} }), null);
  });

  it("keeps Amazon buyer messages as requests despite Amazon's bulk headers", () => {
    const d = categorizeMail(mail({
      from: { address: "yc4br6n97h2mwzf+abc@marketplace.amazon.de", name: "Auchter" },
      subject: "Frage zu Produktdetails von Amazon-Kunde Auchter",
      bodyText: "Du hast eine Nachricht erhalten.\n\nASIN: B0013G3A7A\nNachricht:\n\nIst da alkohol drin\n\nunsubscribe",
      headers: { "list-unsubscribe": "<https://sellercentral.amazon.de/u>", "feedback-id": "x:amazon" },
    }));
    assert.equal(d.category, "support");
    assert.equal(d.reason, "Käufernachricht über Amazon");
    // Amazon's copy of our own message still is no request.
    assert.equal(categorizeMail(mail({ from: { address: "x@marketplace.amazon.de" }, bodyText: "Hier ist eine Kopie der E-Mail, die du an Erika gesendet hast." })).category, "info");
  });

  it("keeps a buyer's cancellation request from Amazon as a request", () => {
    assert.equal(categorizeMail(mail({ from: { address: "donotreply@amazon.de" }, subject: "Kunde möchte Bestellung 303-7646303-8568341 stornieren." })).category, "support");
    assert.equal(categorizeMail(mail({ from: { address: "donotreply@amazon.de" }, subject: "Rückerstattung für Bestellung 303-1 veranlasst" })).category, "system");
  });

  it("lets an operator rule sort as system mail and win over the detection", () => {
    const rules = [
      { matchType: "subject_pattern" as const, pattern: "Neuer Auftrag auf dem DocMorris Marktplatz: *", category: "system" as const },
      { matchType: "from_domain" as const, pattern: "wawi.example.invalid", category: "support" as const },
    ];
    assert.equal(categorizeMail(mail({ subject: "Neuer Auftrag auf dem DocMorris Marktplatz: 1PH5BD" }), rules).category, "system");
    assert.equal(categorizeMail(mail({ from: { address: "a@wawi.example.invalid" }, subject: "Fehler bei KAUFLAND Bestand Synchronisation" }), rules).category, "support");
  });

  it("labels system mails by kind", () => {
    assert.ok(isSystemMail({ category: "system", subject: "irgendwas", category_reason: null }));
    assert.equal(systemMailLabel("Neuer Auftrag auf dem DocMorris Marktplatz: 1PH5BD"), "Auftragsbenachrichtigung");
    assert.equal(systemMailLabel("Fehler bei KAUFLAND Bestand Synchronisation"), "Fehlermeldung eines Systems");
    assert.equal(systemMailLabel("Hinweis"), "Systemmail");
  });
});
