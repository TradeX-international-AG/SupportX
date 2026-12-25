import type { OrderLineFact, OrderRecord } from "./contracts.ts";
import { RETURN_REASONS, RETURN_WISHES, EXCHANGE_CHECK_TEXT, type ExchangeCheck, type PortalLine, type ReturnReason, type ReturnWindow, type ReturnWish } from "./return-portal-texts.ts";

/**
 * Return portal (plugin "return_portal", #764F). Pure rules shared by the service, the
 * public page and the tests: which order lines a customer may send back, what an
 * exchange check says, whether the return window is open and what the case says.
 *
 * The portal never decides anything for the merchant: no refund, no replacement, no
 * label is made here. It only turns the customer's registration into a case with the
 * facts the ERP returned. The stock shown for an exchange is the ERP's value when the
 * order was read, not a reservation.
 */

/** Most a customer may write into the comment box. */
export const MAX_COMMENT_LENGTH = 2000;
/** Failed order checks per client and hour, and per workspace and hour (guessing). */
export const MAX_FAILED_CHECKS_PER_CLIENT_HOUR = 8;
export const MAX_FAILED_CHECKS_PER_WORKSPACE_HOUR = 60;
/** How long the token of a successful check stays valid. */
export const CHECK_TOKEN_MINUTES = 30;

/** Pieces of a line that may still go back: shipped (else ordered) minus already returned. */
export function returnableQuantity(line: OrderLineFact): number {
  const base = line.shippedQuantity ?? line.quantity;
  const left = base - (line.returnedQuantity ?? 0);
  return Number.isFinite(left) && left > 0 ? Math.floor(left) : 0;
}

/** Does the ERP stock cover an exchange of this many pieces? Unknown stock is never "available". */
export function exchangeCheck(line: OrderLineFact, quantity: number): ExchangeCheck {
  const stock = line.stock;
  if (!stock || stock.state !== "read") return "unknown";
  return stock.quantity >= quantity ? "available" : "not_available";
}

/** Lines a customer can choose from. Parts of a set go back with the set line, not on their own. */
export function portalLines(order: OrderRecord): PortalLine[] {
  return order.lines
    .filter((l) => !l.parentLineId)
    .map((l) => ({ lineId: l.id, title: l.title, returnable: returnableQuantity(l), exchange: exchangeCheck(l, 1) }))
    .filter((l) => l.returnable > 0);
}

/** Return window from the last shipping date (else order date). Null when the ERP gave no date. */
export function returnWindow(order: OrderRecord, days: number, now: Date): ReturnWindow | null {
  const shipped = order.shipments.map((s) => s.shippingDate ?? s.deliveryDate).filter((d): d is string => !!d && !Number.isNaN(Date.parse(d)));
  const latest = shipped.sort((a, b) => Date.parse(b) - Date.parse(a))[0];
  const fromIso = latest ?? (order.orderDate && !Number.isNaN(Date.parse(order.orderDate)) ? order.orderDate : null);
  if (!fromIso) return null;
  const until = new Date(Date.parse(fromIso) + days * 86_400_000);
  return { inside: now.getTime() <= until.getTime(), from: new Date(fromIso).toISOString(), until: until.toISOString(), basis: latest ? "shipping" : "order" };
}

export interface ChosenItem {
  lineId: string;
  quantity: number;
  reason: ReturnReason;
  wish: ReturnWish;
}

export interface CheckedItem extends ChosenItem {
  title: string;
  /** Only for wish "exchange". */
  exchange: ExchangeCheck | null;
}

export type SelectionResult = { ok: true; items: CheckedItem[] } | { ok: false; error: string };

/**
 * Checks the customer's choice against the order as the ERP returned it just now.
 * Every line at most once, quantity within what may still go back, known reason and
 * wish, exchange only when the portal allows it.
 */
export function checkSelection(order: OrderRecord, chosen: ReadonlyArray<ChosenItem>, opts: { allowExchange: boolean }): SelectionResult {
  if (chosen.length === 0) return { ok: false, error: "Bitte mindestens einen Artikel auswählen." };
  if (chosen.length > 50) return { ok: false, error: "Zu viele Positionen." };
  const lines = new Map(order.lines.filter((l) => !l.parentLineId).map((l) => [l.id, l]));
  const seen = new Set<string>();
  const items: CheckedItem[] = [];
  for (const c of chosen) {
    const line = lines.get(c.lineId);
    if (!line || seen.has(c.lineId)) return { ok: false, error: "Ein gewählter Artikel gehört nicht zu dieser Bestellung." };
    seen.add(c.lineId);
    if (!Number.isInteger(c.quantity) || c.quantity < 1 || c.quantity > returnableQuantity(line)) {
      return { ok: false, error: `Für „${line.title}“ können höchstens ${returnableQuantity(line)} Stück zurückgehen.` };
    }
    if (!(c.reason in RETURN_REASONS)) return { ok: false, error: "Bitte einen Grund wählen." };
    if (!(c.wish in RETURN_WISHES)) return { ok: false, error: "Bitte wählen: Geld zurück oder Umtausch." };
    if (c.wish === "exchange" && !opts.allowExchange) return { ok: false, error: "Umtausch ist in diesem Shop nicht über das Portal möglich." };
    items.push({ ...c, title: line.title, exchange: c.wish === "exchange" ? exchangeCheck(line, c.quantity) : null });
  }
  return { ok: true, items };
}

/** Comment box: control characters out, length capped. */
export function cleanComment(text: string | undefined): string {
  return (text ?? "").replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "").trim().slice(0, MAX_COMMENT_LENGTH);
}

const fmtDay = (iso: string) => {
  const d = new Date(iso);
  return `${String(d.getUTCDate()).padStart(2, "0")}.${String(d.getUTCMonth() + 1).padStart(2, "0")}.${d.getUTCFullYear()}`;
};

/** Text of the case message. Built from checked facts; the customer's own words only in the comment part. */
export function returnCaseText(input: { orderNumber: string; items: ReadonlyArray<CheckedItem>; comment: string; window: ReturnWindow | null; returnDays: number; contactNote: string }): string {
  const lines = [
    `Rücksendung über das Rückgabeportal angemeldet. Bestellung ${input.orderNumber} (Bestellnummer und Postleitzahl oder Nachname passten zur Warenwirtschaft).`,
    "",
    "Artikel:",
    ...input.items.map((i) => {
      const exchange = i.exchange ? ` · ${EXCHANGE_CHECK_TEXT[i.exchange]}` : "";
      return `- ${i.quantity} × ${i.title} · Grund: ${RETURN_REASONS[i.reason]} · Wunsch: ${RETURN_WISHES[i.wish]}${exchange}`;
    }),
    "",
    input.window
      ? input.window.inside
        ? `Rückgabefrist (${input.returnDays} Tage ab ${input.window.basis === "shipping" ? "Versand" : "Bestellung"} am ${fmtDay(input.window.from)}) läuft bis ${fmtDay(input.window.until)}: innerhalb der Frist.`
        : `Achtung: Rückgabefrist (${input.returnDays} Tage ab ${input.window.basis === "shipping" ? "Versand" : "Bestellung"} am ${fmtDay(input.window.from)}) endete am ${fmtDay(input.window.until)}. Bitte prüfen.`
      : "Rückgabefrist nicht prüfbar: Die Warenwirtschaft nennt kein Versand- oder Bestelldatum.",
    input.contactNote,
    "Noch nichts veranlasst: kein Retourenlabel, keine Erstattung, kein Ersatzversand. Das Retourenlabel erstellt ihr im Fall per Klick.",
  ];
  if (input.comment) lines.push("", "Nachricht des Kunden:", input.comment);
  return lines.join("\n");
}
