import assert from "node:assert/strict";
import { after, afterEach, describe, it } from "node:test";
import { ImapMailChannel } from "../../packages/connectors/imap/imap-mail.ts";
import { buildChannel, checkChannel, setSendEnabled, verifyReplyRoute } from "../../packages/services/connections.ts";
import type { ServiceError } from "../../packages/services/context.ts";
import { createImapMailbox, listImapMailboxes, updateImapMailbox } from "../../packages/services/imap-mailboxes.ts";
import { runMailSync } from "../../packages/services/ingestion.ts";
import { setPluginEnabled } from "../../packages/services/plugins.ts";
import { approveDraft, dispatchOutbox, queueReply } from "../../packages/services/replies.ts";
import { many, one } from "../../packages/storage/db.ts";
import { drainJobs } from "../../packages/services/worker.ts";
import { fakeMailbox, rawMail, type FakeMailbox } from "../../packages/testing/fake-imap.ts";
import { closeDb, createHarness, currentDraft, seedWorkspace, type Harness } from "./harness.ts";

let h: Harness | null = null;
afterEach(async () => {
  await h?.close();
  h = null;
});
after(closeDb);

const ADDRESS = "shop@kleinhaendler.example.invalid";
const input = { address: ADDRESS, password: "abcd efgh ijkl mnop", imapHost: "localhost", smtpHost: "localhost" };

/** Every IMAP connection in this harness talks to the in-memory mailbox of its id. */
function withFakeMailboxes(h: Harness): Map<string, FakeMailbox> {
  const boxes = new Map<string, FakeMailbox>();
  const original = h.ctx.connectors.channel;
  h.ctx.connectors.channel = (row, secret) => {
    if (row.kind !== "imap_mail") return original(row, secret);
    const box = boxes.get(row.id) ?? fakeMailbox();
    boxes.set(row.id, box);
    const c = row.config;
    return new ImapMailChannel({
      address: c.mailbox, username: c.username ?? "", password: secret, imapHost: c.imapHost ?? "", imapPort: c.imapPort ?? 993, imapSecure: true,
      smtpHost: c.smtpHost ?? "", smtpPort: c.smtpPort ?? 465, smtpSecure: true, appendSent: c.appendSent, initialSyncDays: c.initialSyncDays, allowTestEndpoints: true, transport: box,
    });
  };
  return boxes;
}

async function setup(sendMode: "drafts_only" | "enabled" = "drafts_only") {
  h = await createHarness({ sendMode });
  const s = await seedWorkspace(h);
  const boxes = withFakeMailboxes(h);
  await setPluginEnabled(h.ctx, s.owner, "imap_mail", true);
  const id = await createImapMailbox(h.ctx, s.owner, input);
  // Make the mailbox exist before the first mail arrives.
  await checkChannel(h.ctx, s.owner, id);
  return { h, s, id, box: boxes.get(id)! };
}

const customerMail = (n: number, extra: Partial<Parameters<typeof rawMail>[0]> = {}) => rawMail({
  from: "Kim Kundin <kundin-demo@example.invalid>", to: ADDRESS, subject: "Wo bleibt Bestellung AU-10003?", body: "Hallo, wann kommt meine Bestellung AU-10003? Gruß Kim",
  messageId: `<kunde-${n}@example.invalid>`, ...extra,
});

describe("IMAP mailboxes (plugin)", () => {
  it("only owners connect them, only with the plugin on; the password never comes back and is replaced only on request", async () => {
    h = await createHarness();
    const s = await seedWorkspace(h);
    withFakeMailboxes(h);
    await assert.rejects(createImapMailbox(h.ctx, s.owner, input), (e: ServiceError) => e.code === "PLUGIN_OFF");
    await setPluginEnabled(h.ctx, s.owner, "imap_mail", true);
    await assert.rejects(createImapMailbox(h.ctx, s.agent, input), (e: ServiceError) => e.code === "FORBIDDEN");
    await assert.rejects(createImapMailbox(h.ctx, s.owner, { ...input, address: "kein-mail" }), (e: ServiceError) => e.code === "INVALID");
    const id = await createImapMailbox(h.ctx, s.owner, input);
    await assert.rejects(createImapMailbox(h.ctx, s.owner, { ...input, address: ADDRESS.toUpperCase() }), (e: ServiceError) => e.code === "DUPLICATE");
    const list = await listImapMailboxes(h.ctx, s.owner);
    assert.equal(list.mailboxes.length, 1);
    assert.equal(list.mailboxes[0]!.hasPassword, true);
    assert.equal(list.mailboxes[0]!.imapPort, 993);
    assert.equal(list.mailboxes[0]!.smtpPort, 465);
    assert.equal(JSON.stringify(list).includes("abcd efgh"), false, "password is never listed");
    const row = await one<{ config: Record<string, unknown>; secret_id: string }>(h.ctx.db, "SELECT config, secret_id FROM channel_connections WHERE id = $1", [id]);
    assert.equal(JSON.stringify(row!.config).includes("abcd"), false, "password is not in the plain config");
    const secret = await h.ctx.secrets.read(h.ctx.db, s.workspaceId, row!.secret_id);
    assert.equal(secret, "abcd efgh ijkl mnop");

    await updateImapMailbox(h.ctx, s.owner, id, { smtpPort: 587, smtpSecure: false });
    const same = await one<{ secret_id: string; config: { smtpPort: number } }>(h.ctx.db, "SELECT secret_id, config FROM channel_connections WHERE id = $1", [id]);
    assert.equal(same!.secret_id, row!.secret_id, "changing server settings keeps the password");
    assert.equal(same!.config.smtpPort, 587);
    await updateImapMailbox(h.ctx, s.owner, id, { password: "neues-passwort" });
    const changed = await one<{ secret_id: string }>(h.ctx.db, "SELECT secret_id FROM channel_connections WHERE id = $1", [id]);
    assert.notEqual(changed!.secret_id, row!.secret_id);
    assert.equal(await one(h.ctx.db, "SELECT 1 FROM secrets WHERE id = $1", [row!.secret_id]), null, "old password is deleted");

    const other = await seedWorkspace(h, "Anderer Händler");
    await assert.rejects(updateImapMailbox(h.ctx, other.owner, id, { password: "x" }), (e: ServiceError) => e.code === "NOT_FOUND");
    assert.equal((await listImapMailboxes(h.ctx, other.owner)).mailboxes.length, 0, "scoped to the workspace");
  });

  it("refuses private or unknown mail servers outside test mode", async () => {
    h = await createHarness();
    const s = await seedWorkspace(h);
    await setPluginEnabled(h.ctx, s.owner, "imap_mail", true);
    (h.ctx.config as { ALLOW_TEST_ENDPOINTS: boolean }).ALLOW_TEST_ENDPOINTS = false;
    for (const host of ["localhost", "127.0.0.1", "10.0.0.5", "192.168.1.10", "imap.does-not-exist.invalid"]) {
      await assert.rejects(createImapMailbox(h.ctx, s.owner, { ...input, imapHost: host }), (e: ServiceError) => e.code === "INVALID", host);
    }
    assert.throws(() => buildChannel({ kind: "imap_mail", config: { mailbox: ADDRESS, username: ADDRESS, imapHost: "x", smtpHost: "x" } } as never, "pw", { allowTestEndpoints: false }) && new ImapMailChannel({ address: ADDRESS, username: ADDRESS, password: "pw", imapHost: "x", imapPort: 993, imapSecure: true, smtpHost: "x", smtpPort: 465, smtpSecure: true, transport: fakeMailbox() }), /Testmodus/, "a test transport needs test mode");
  });

  it("reads inbox and sent folder into cases, continues after the last UID and starts over when UIDVALIDITY changes", async () => {
    const { h, s, id, box } = await setup();
    box.deliver("INBOX", customerMail(1));
    await runMailSync(h.ctx, s.workspaceId, id);
    await drainJobs(h.ctx, { maxJobs: 200 });
    const convs = await many<{ id: string; source_platform: string; order_match_status: string; customer_address: string }>(h.ctx.db, "SELECT * FROM conversations WHERE workspace_id = $1 AND connection_id = $2", [s.workspaceId, id]);
    assert.equal(convs.length, 1);
    assert.equal(convs[0]!.customer_address, "kundin-demo@example.invalid");
    assert.equal(convs[0]!.order_match_status, "unique");

    // The customer answers in the same thread; the same mail seen twice stays one message.
    box.deliver("INBOX", customerMail(2, { subject: "Re: Wo bleibt Bestellung AU-10003?", body: "Noch eine Frage dazu.", inReplyTo: "<kunde-1@example.invalid>", references: "<kunde-1@example.invalid>" }));
    await runMailSync(h.ctx, s.workspaceId, id);
    await runMailSync(h.ctx, s.workspaceId, id);
    const messages = await many(h.ctx.db, "SELECT 1 FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE c.connection_id = $1", [id]);
    assert.equal(messages.length, 2);
    assert.equal((await many(h.ctx.db, "SELECT 1 FROM conversations WHERE connection_id = $1", [id])).length, 1, "reply joins the case");
    const cursor = await one<{ cursor: string }>(h.ctx.db, "SELECT cursor FROM sync_cursors WHERE connection_id = $1 AND resource = 'INBOX'", [id]);
    assert.match(cursor!.cursor, /^\d+:2$/);

    box.resetValidity("INBOX");
    await runMailSync(h.ctx, s.workspaceId, id);
    assert.equal((await many(h.ctx.db, "SELECT 1 FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE c.connection_id = $1", [id])).length, 2, "renumbered mails are not taken twice");
  });

  it("stops reading and sending while the plugin is off", async () => {
    const { h, s, id, box } = await setup();
    await setPluginEnabled(h.ctx, s.owner, "imap_mail", false);
    box.deliver("INBOX", customerMail(3));
    assert.equal(await runMailSync(h.ctx, s.workspaceId, id), null);
    assert.equal((await many(h.ctx.db, "SELECT 1 FROM conversations WHERE connection_id = $1", [id])).length, 0);
  });

  it("replies to the customer in the thread with the marker, and finds a sent reply again by its marker in the sent folder", async () => {
    const { h, s, id, box } = await setup("enabled");
    box.deliver("INBOX", customerMail(4, { replyTo: "Kim <kim-antwort@example.invalid>" }));
    await runMailSync(h.ctx, s.workspaceId, id);
    await drainJobs(h.ctx, { maxJobs: 200 });
    const conv = (await one<{ id: string }>(h.ctx.db, "SELECT id FROM conversations WHERE connection_id = $1", [id]))!;
    const draft = (await currentDraft(h, s, conv.id))!;
    assert.ok(draft, "a draft is prepared");

    // Without a verified route nothing goes out.
    const approval = await approveDraft(h.ctx, s.agent, draft.id, { expectedVersion: draft.version, acknowledgeWarnings: true });
    const blocked = await queueReply(h.ctx, s.agent, approval).then(() => "queued", (e: ServiceError) => e.code);
    assert.notEqual(blocked, "queued");
    assert.equal(box.sent.length, 0);

    await verifyReplyRoute(h.ctx, s.owner, id, { sourcePlatform: "email", evidenceNote: "Testmail von privat, Antwort kam an" });
    await setSendEnabled(h.ctx, s.owner, id, true);
    const fresh = (await currentDraft(h, s, conv.id))!;
    const approval2 = await approveDraft(h.ctx, s.agent, fresh.id, { expectedVersion: fresh.version, acknowledgeWarnings: true });
    const outboxId = await queueReply(h.ctx, s.agent, approval2);
    assert.equal(await dispatchOutbox(h.ctx, s.workspaceId, outboxId), "provider_accepted");
    const sent = box.sent.at(-1)!;
    assert.deepEqual(sent.to, ["kim-antwort@example.invalid"], "Reply-To wins over From");
    assert.equal(sent.from, ADDRESS);
    assert.match(sent.raw, /^Subject: Re: Wo bleibt Bestellung AU-10003\?/m);
    assert.match(sent.raw, /^In-Reply-To: <kunde-4@example\.invalid>/m);
    assert.match(sent.raw, new RegExp(`^x-supportx-outbox-id: ${outboxId}`, "im"));
    assert.equal(box.folders.get("Gesendet")!.messages.size, 1, "a copy lands in the sent folder");

    // The copy in "Gesendet" is our own reply: the next sync records it, no new customer case.
    await runMailSync(h.ctx, s.workspaceId, id);
    assert.equal((await many(h.ctx.db, "SELECT 1 FROM conversations WHERE connection_id = $1", [id])).length, 1);

    const channel = h.ctx.connectors.channel((await one(h.ctx.db, "SELECT * FROM channel_connections WHERE id = $1", [id])) as never, "pw");
    assert.equal((await channel.reconcileReply(outboxId, new Date(0), "", "")).state, "found");
    assert.equal((await channel.reconcileReply("00000000-0000-0000-0000-000000000000", new Date(0), "", "")).state, "not_found");
  });
});
