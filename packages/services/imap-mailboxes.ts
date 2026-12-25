import { assertPublicMailHost, providerFilesSent } from "../connectors/imap/imap-mail.ts";
import { many, one, withTx } from "../storage/db.ts";
import { audit } from "./audit.ts";
import { buildChannel, insertChannel, loadChannelConnection, type ChannelConnectionRow, type ImapConnectionSettings } from "./connections.ts";
import { requireRole, ServiceError, type Actor, type AppContext } from "./context.ts";
import { pluginEnabled } from "./plugins.ts";

/**
 * Plugin "IMAP-Postfächer" (#764F): owner setup of IMAP/SMTP mailboxes. The password is
 * stored encrypted and never returned; changing it needs the explicit "Passwort ändern"
 * step. Receiving, replies, forwards and reconciliation run through the same services
 * as the Microsoft mailbox.
 */

export const IMAP_PLUGIN = "imap_mail";
const EMAIL = /^[^\s@<>,;"]{1,64}@[^\s@<>,;"]{1,190}\.[A-Za-z]{2,}$/;

export interface ImapMailboxInput {
  displayName?: string;
  address: string;
  username?: string;
  password: string;
  imapHost: string;
  imapPort?: number;
  imapSecure?: boolean;
  smtpHost: string;
  smtpPort?: number;
  smtpSecure?: boolean;
  sentFolder?: string;
  initialSyncDays?: number;
}

async function requirePlugin(ctx: AppContext, workspaceId: string): Promise<void> {
  if (!(await pluginEnabled(ctx.db, workspaceId, IMAP_PLUGIN))) throw new ServiceError(409, "PLUGIN_OFF", "Das Plugin „IMAP-Postfächer“ ist ausgeschaltet. Bitte zuerst unter Einstellungen → Plugins einschalten.");
}

function port(value: number | undefined, fallback: number): number {
  const p = value ?? fallback;
  if (!Number.isInteger(p) || p < 1 || p > 65535) throw new ServiceError(400, "INVALID", "Ungültiger Port.");
  return p;
}

async function checkedSettings(ctx: AppContext, input: Omit<ImapMailboxInput, "password">): Promise<ImapConnectionSettings> {
  const address = input.address.trim().toLowerCase();
  if (!EMAIL.test(address)) throw new ServiceError(400, "INVALID", "Bitte eine gültige E-Mail-Adresse eintragen.");
  const imapHost = input.imapHost.trim().toLowerCase();
  const smtpHost = input.smtpHost.trim().toLowerCase();
  try {
    await assertPublicMailHost(imapHost, ctx.config.ALLOW_TEST_ENDPOINTS);
    await assertPublicMailHost(smtpHost, ctx.config.ALLOW_TEST_ENDPOINTS);
  } catch (error) {
    throw new ServiceError(400, "INVALID", (error as Error).message);
  }
  const imapSecure = input.imapSecure ?? true;
  const smtpSecure = input.smtpSecure ?? true;
  const days = input.initialSyncDays ?? 14;
  if (!Number.isInteger(days) || days < 1 || days > 90) throw new ServiceError(400, "INVALID", "Erster Abruf: 1 bis 90 Tage.");
  return {
    mailbox: address,
    username: (input.username?.trim() || address).slice(0, 320),
    imapHost, imapPort: port(input.imapPort, imapSecure ? 993 : 143), imapSecure,
    smtpHost, smtpPort: port(input.smtpPort, smtpSecure ? 465 : 587), smtpSecure,
    ...(input.sentFolder?.trim() ? { sentFolder: input.sentFolder.trim().slice(0, 200) } : {}),
    appendSent: !providerFilesSent(smtpHost),
    initialSyncDays: days,
  };
}

function checkedPassword(raw: string): string {
  // App passwords are often shown in groups ("abcd efgh ijkl mnop"); spaces inside are part of the copy, not the password.
  const pw = raw.replace(/^\s+|\s+$/g, "");
  if (!pw || pw.length > 500) throw new ServiceError(400, "INVALID", "Passwort fehlt.");
  return pw;
}

export async function listImapMailboxes(ctx: AppContext, actor: Actor) {
  requireRole(actor, ["owner"]);
  const rows = await many<ChannelConnectionRow>(ctx.db, "SELECT * FROM channel_connections WHERE workspace_id = $1 AND kind = 'imap_mail' ORDER BY created_at", [actor.workspaceId]);
  const routes = await many<{ connection_id: string }>(ctx.db, "SELECT connection_id FROM reply_route_verifications WHERE workspace_id = $1 AND source_platform = 'email' AND revoked_at IS NULL", [actor.workspaceId]);
  const verified = new Set(routes.map((r) => r.connection_id));
  return {
    enabled: await pluginEnabled(ctx.db, actor.workspaceId, IMAP_PLUGIN),
    mailboxes: rows.map((r) => ({
      id: r.id, displayName: r.display_name, address: r.config.mailbox, username: r.config.username,
      imapHost: r.config.imapHost, imapPort: r.config.imapPort, imapSecure: r.config.imapSecure,
      smtpHost: r.config.smtpHost, smtpPort: r.config.smtpPort, smtpSecure: r.config.smtpSecure, sentFolder: r.config.sentFolder ?? null,
      hasPassword: !!r.secret_id, health: r.health, lastSyncAt: r.last_sync_at, lastError: r.last_error, paused: r.paused, sendEnabled: r.send_enabled, emailRouteVerified: verified.has(r.id),
    })),
  };
}

export async function createImapMailbox(ctx: AppContext, actor: Actor, input: ImapMailboxInput): Promise<string> {
  requireRole(actor, ["owner"]);
  await requirePlugin(ctx, actor.workspaceId);
  const config = await checkedSettings(ctx, input);
  const password = checkedPassword(input.password);
  try {
    buildChannel({ kind: "imap_mail", config } as ChannelConnectionRow, password, { allowTestEndpoints: ctx.config.ALLOW_TEST_ENDPOINTS });
  } catch (error) {
    throw new ServiceError(400, "INVALID", (error as Error).message);
  }
  return withTx(ctx.db, async (tx) => {
    const existing = await one(tx, "SELECT 1 FROM channel_connections WHERE workspace_id = $1 AND NOT paused AND config->>'mailbox' = $2", [actor.workspaceId, config.mailbox]);
    if (existing) throw new ServiceError(409, "DUPLICATE", "Dieses Postfach ist schon verbunden.");
    return insertChannel(tx, actor, { kind: "imap_mail", displayName: input.displayName?.trim() || config.mailbox, config, secretPurpose: "imap_password", secret: password, platform: "email" }, ctx);
  });
}

/** Server settings; the password only when given (explicit "Passwort ändern"). Cases and rules stay. */
export async function updateImapMailbox(ctx: AppContext, actor: Actor, connectionId: string, input: Partial<ImapMailboxInput>): Promise<void> {
  requireRole(actor, ["owner"]);
  await withTx(ctx.db, async (tx) => {
    const row = await loadChannelConnection(tx, actor.workspaceId, connectionId);
    if (row.kind !== "imap_mail") throw new ServiceError(400, "INVALID", "Nur für IMAP-Postfächer.");
    const c = row.config;
    const config = await checkedSettings(ctx, {
      address: c.mailbox, username: input.username ?? c.username, imapHost: input.imapHost ?? c.imapHost ?? "", imapPort: input.imapPort ?? c.imapPort, imapSecure: input.imapSecure ?? c.imapSecure,
      smtpHost: input.smtpHost ?? c.smtpHost ?? "", smtpPort: input.smtpPort ?? c.smtpPort, smtpSecure: input.smtpSecure ?? c.smtpSecure, sentFolder: input.sentFolder ?? c.sentFolder, initialSyncDays: c.initialSyncDays,
    });
    let secretId = row.secret_id;
    if (input.password !== undefined) {
      secretId = await ctx.secrets.store(tx, actor.workspaceId, "imap_password", checkedPassword(input.password));
    }
    await tx.query("UPDATE channel_connections SET config = $3, secret_id = $4, health = 'unknown', last_error = NULL, last_error_at = NULL WHERE workspace_id = $1 AND id = $2", [actor.workspaceId, connectionId, JSON.stringify({ ...c, ...config }), secretId]);
    if (input.password !== undefined && row.secret_id) await tx.query("DELETE FROM secrets WHERE workspace_id = $1 AND id = $2", [actor.workspaceId, row.secret_id]);
    await audit(tx, actor, "imap_mailbox.updated", "channel_connection", connectionId, { passwordReplaced: input.password !== undefined });
  });
}
