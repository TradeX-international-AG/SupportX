// No imports: the browser bundle uses this file too.

/** category_reason of automatic marketplace notices to the seller (see category.ts). */
export const SYSTEM_NOTICE_REASON = "Systemmeldung des Marktplatzes";

/**
 * Three kinds of mail never get a reply draft or a deadline: advertising (category
 * "info": newsletters, webinars), system mails (category "system": order
 * notifications from a marketplace or shop, sync and import errors of connected
 * systems, bounces, Amazon's notices about refunds and returns) and customer
 * requests' opposite, our own copies. The inbox shows advertising and system mails
 * in separate tabs.
 *
 * The patterns are written so that JavaScript (flag i) and PostgreSQL (~*) read them
 * alike: no \b, no \w, no look-arounds, no quotes.
 */
export const ORDER_NOTICE_SUBJECT =
  "(neue[rs]?\\s+(auftrag|bestellung)|(auftrag|bestellung)\\s+(erhalten|eingegangen)|new\\s+order|order\\s+received|you\\s+(have\\s+)?sold|you.ve\\s+sold|(artikel|bestellung)\\s+(wurde\\s+)?verkauft|bestellung\\s+#?\\S*\\s*aufgegeben|order\\s+#?\\S*\\s*placed)";
const ORDER_NOTICE_RE = new RegExp(ORDER_NOTICE_SUBJECT, "i");

/** "Fehler bei KAUFLAND Bestand Synchronisation", "Import fehlgeschlagen", "Feed upload failed". */
export const SYSTEM_ERROR_SUBJECT =
  "((fehler|error|fehlgeschlagen|failed|failure|warnung|warning|störung).{0,60}(synchroni|sync|abgleich|import|export|schnittstelle|cron|feed|upload|übertragung|übermittlung)|(synchroni[a-zäöü]*|sync|abgleich|import|export|schnittstelle|feed|upload|übertragung|übermittlung).{0,60}(fehler|error|fehlgeschlagen|failed|failure|abgebrochen))";
const SYSTEM_ERROR_RE = new RegExp(SYSTEM_ERROR_SUBJECT, "i");

/** Bounces: the mail server says a mail could not be delivered. */
export const BOUNCE_SUBJECT =
  "(unzustellbar|undeliverable|delivery status notification|mail delivery (failed|subsystem)|returned mail|nicht zugestellt|zustellung fehlgeschlagen)";
const BOUNCE_RE = new RegExp(BOUNCE_SUBJECT, "i");

export const isOrderNoticeSubject = (subject: string | null | undefined): boolean => ORDER_NOTICE_RE.test(subject ?? "");
export const isSystemErrorSubject = (subject: string | null | undefined): boolean => SYSTEM_ERROR_RE.test(subject ?? "");
export const isBounceSubject = (subject: string | null | undefined): boolean => BOUNCE_RE.test(subject ?? "");

/**
 * Is the case a system mail? Category "system", or an older advertising case whose
 * subject is an order notification (sorted as "Werbung/Info" by a sender rule).
 */
export function isSystemMail(c: { category: string; subject: string | null; category_reason?: string | null }): boolean {
  if (c.category === "system") return true;
  if (c.category !== "info") return false;
  return c.category_reason === SYSTEM_NOTICE_REASON || ORDER_NOTICE_RE.test(c.subject ?? "");
}
/** @deprecated name from 0.17; same test. */
export const isOrderNotice = isSystemMail;

/** Label of a system mail in the inbox and the case. */
export function systemMailLabel(subject: string | null): string {
  if (ORDER_NOTICE_RE.test(subject ?? "")) return "Auftragsbenachrichtigung";
  if (SYSTEM_ERROR_RE.test(subject ?? "")) return "Fehlermeldung eines Systems";
  if (BOUNCE_RE.test(subject ?? "")) return "Unzustellbar-Meldung";
  return "Systemmail";
}

/** The same test as SQL on a conversations row aliased c. */
export const SYSTEM_MAIL_SQL = `(c.category = 'system' OR (c.category = 'info' AND (c.category_reason IS NOT DISTINCT FROM '${SYSTEM_NOTICE_REASON.replace(/'/g, "''")}' OR coalesce(c.subject, '') ~* '${ORDER_NOTICE_SUBJECT.replace(/'/g, "''")}')))`;
/** @deprecated name from 0.17; same test. */
export const ORDER_NOTICE_SQL = SYSTEM_MAIL_SQL;
