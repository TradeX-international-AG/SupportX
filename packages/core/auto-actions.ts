/**
 * Automations that act, not only answer (owner's switch, off by default):
 * "Storno vor Versand" cancels an order the customer wants cancelled while it has
 * not left yet, "Erstattung unter Betragsgrenze" refunds a small Amazon order with a
 * damage or wrong-item complaint. Pure helpers shared by server and browser.
 */

/** off: nothing happens. act: SupportX acts, the reply waits for a click. act_send: acts and sends the fixed reply. */
export const ACTION_MODES = ["off", "act", "act_send"] as const;
export type ActionMode = (typeof ACTION_MODES)[number];

export const ACTION_AUTOMATIONS = ["cancel_before_shipping", "refund_under_limit"] as const;
export type ActionAutomation = (typeof ACTION_AUTOMATIONS)[number];

/** Topics an automatic refund may answer. */
export const AUTO_REFUND_TOPICS = ["damaged_item", "wrong_item"] as const;
export type AutoRefundTopic = (typeof AUTO_REFUND_TOPICS)[number];

/** Highest limit an owner can set for one automatic refund, in cents. */
export const AUTO_REFUND_MAX_LIMIT_CENTS = 20_000;
/** Limit preset when the owner switches it on, in cents. */
export const AUTO_REFUND_DEFAULT_LIMIT_CENTS = 2_000;
/** At most this many automatic refunds per workspace and day; the rest goes to a person. */
export const AUTO_REFUND_PER_DAY = 20;

export interface CancelSetting {
  mode: ActionMode;
  since: string | null;
}
export interface RefundSetting {
  mode: ActionMode;
  since: string | null;
  limitCents: number;
  topics: AutoRefundTopic[];
}

const CANCEL_WORDS = /\b(stornier\w*|storno\w*|annullier\w*|cancel\w*)\b/i;
const CANCEL_PHRASES = /\b(bestellung|auftrag)\s+(bitte\s+)?(zurückziehen|zurücknehmen|nicht\s+mehr\s+(versenden|schicken|liefern))\b/i;
// "nicht stornieren", "kein Storno", "Storno zurücknehmen": the opposite.
const NOT_CANCEL = /\b(nicht|kein\w*)\s+(\w+\s+)?(stornier\w*|storno\w*|cancel\w*)\b|\b(storno|stornierung)\s+(bitte\s+)?(zurücknehmen|rückgängig|aufheben)\b|\bdon'?t\s+cancel\b/i;

/** Does the customer ask to cancel the order? Keyword rules only, no AI. */
export function asksToCancel(text: string): boolean {
  if (NOT_CANCEL.test(text)) return false;
  return CANCEL_WORDS.test(text) || CANCEL_PHRASES.test(text);
}

/** Parse "20", "20,50", "20.5" (euros) into cents; null when not a positive amount up to the maximum. */
export function parseLimitEuros(value: string | number): number | null {
  const s = String(value).trim().replace(/\s*€$/, "").replace(",", ".");
  if (!/^\d{1,6}(\.\d{1,2})?$/.test(s)) return null;
  const cents = Math.round(Number(s) * 100);
  return cents > 0 && cents <= AUTO_REFUND_MAX_LIMIT_CENTS ? cents : null;
}

/** The labels for the settings and the report. */
export const ACTION_MODE_LABEL: Readonly<Record<ActionMode, string>> = {
  off: "Aus (alles per Klick)",
  act: "Automatisch ausführen, Antwort prüfe ich",
  act_send: "Automatisch ausführen und Antwort senden",
};

export const AUTO_RESOLVED_LABEL: Readonly<Record<string, string>> = {
  parcel_status: "Paketstatus beantwortet",
  invoice: "Rechnung gesendet",
  cancel: "Storniert vor Versand",
  refund: "Erstattet unter Grenze",
};
