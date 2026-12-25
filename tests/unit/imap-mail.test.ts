import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { assertPublicMailHost, ImapMailChannel, mapImapMessage, parseExternalId, externalId, providerFilesSent, threadKeyOf } from "../../packages/connectors/imap/imap-mail.ts";
import { fakeMailbox, rawMail } from "../../packages/testing/fake-imap.ts";

const ADDRESS = "shop@example.invalid";
const channel = (box = fakeMailbox(), smtpHost = "smtp.example.invalid") =>
  new ImapMailChannel({ address: ADDRESS, username: ADDRESS, password: "pw", imapHost: "imap.example.invalid", imapPort: 993, imapSecure: true, smtpHost, smtpPort: 465, smtpSecure: true, allowTestEndpoints: true, transport: box });

describe("IMAP adapter", () => {
  it("keeps one thread key across a reply chain and round-trips external ids", () => {
    assert.equal(threadKeyOf({ messageId: "<a@x>" }, "f"), "mail:<a@x>");
    assert.equal(threadKeyOf({ messageId: "<c@x>", inReplyTo: "<b@x>", references: ["<a@x>", "<b@x>"] }, "f"), "mail:<a@x>");
    assert.equal(threadKeyOf({ messageId: "<c@x>", inReplyTo: "<b@x>" }, "f"), "mail:<b@x>");
    assert.deepEqual(parseExternalId(externalId("INBOX", "77", 12)), { folder: "INBOX", uidValidity: "77", uid: 12 });
    assert.equal(parseExternalId("graph-id"), null);
  });

  it("marks mail from the own address or the sent folder as outbound", async () => {
    const raw = Buffer.from(rawMail({ from: ADDRESS, to: "k@example.invalid", subject: "x", body: "y", messageId: "<o@x>" }));
    assert.equal((await mapImapMessage(raw, "imap:INBOX:1:1", "inbox", [ADDRESS])).direction, "outbound");
    const customer = Buffer.from(rawMail({ from: "k@example.invalid", to: ADDRESS, subject: "x", body: "y", messageId: "<k@x>" }));
    assert.equal((await mapImapMessage(customer, "imap:INBOX:1:2", "inbox", [ADDRESS])).direction, "inbound");
  });

  it("does not file a second copy for Gmail, which keeps sent mail itself", async () => {
    assert.equal(providerFilesSent("smtp.gmail.com"), true);
    assert.equal(providerFilesSent("smtp.ionos.de"), false);
    const box = fakeMailbox();
    const r = await channel(box, "smtp.gmail.com").sendReply({ newMail: { to: "k@example.invalid", subject: "Hallo" }, bodyText: "Text", outboxMarker: "m-1" } as never);
    assert.equal(r.state, "provider_accepted");
    assert.equal(box.folders.get("Gesendet")!.messages.size, 0);
  });

  it("reports an SMTP drop after DATA as uncertain and a refusal as rejected", async () => {
    const box = fakeMailbox();
    box.failNextSend = { uncertain: true, permanent: false };
    assert.equal((await channel(box).sendReply({ newMail: { to: "k@example.invalid", subject: "x" }, bodyText: "t", outboxMarker: "m" } as never)).state, "uncertain");
    box.failNextSend = { uncertain: false, permanent: true };
    const r = await channel(box).sendReply({ newMail: { to: "k@example.invalid", subject: "x" }, bodyText: "t", outboxMarker: "m" } as never);
    assert.equal(r.state, "rejected");
  });

  it("refuses to answer when the original mail is gone", async () => {
    const r = await channel().sendReply({ inReplyToExternalId: "imap:INBOX:1001:99", bodyText: "t", outboxMarker: "m" } as never);
    assert.equal(r.state, "rejected");
  });

  it("blocks private and loopback servers unless in test mode", async () => {
    for (const host of ["localhost", "127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.0.1", "169.254.1.1", "::1"]) {
      await assert.rejects(assertPublicMailHost(host, false), Error, host);
    }
    await assertPublicMailHost("localhost", true);
  });
});
