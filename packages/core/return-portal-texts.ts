/**
 * Words and shapes of the return portal (#764F) the public page needs too. No imports,
 * so the browser bundle can use them without the server contracts.
 */

export const RETURN_REASONS = {
  dislike: "Gefällt mir nicht / Widerruf",
  size: "Passt nicht (Größe, Maß)",
  damaged: "Beschädigt angekommen",
  defect: "Defekt oder funktioniert nicht",
  wrong_item: "Falscher Artikel geliefert",
  other: "Anderer Grund",
} as const;
export type ReturnReason = keyof typeof RETURN_REASONS;

export const RETURN_WISHES = {
  refund: "Geld zurück",
  exchange: "Umtausch gegen denselben Artikel",
} as const;
export type ReturnWish = keyof typeof RETURN_WISHES;

export type ExchangeCheck = "available" | "not_available" | "unknown";

export const EXCHANGE_CHECK_TEXT: Readonly<Record<ExchangeCheck, string>> = {
  available: "Umtausch möglich: Artikel laut Warenwirtschaft vorrätig",
  not_available: "Umtausch derzeit nicht möglich: Artikel laut Warenwirtschaft nicht ausreichend vorrätig",
  unknown: "Bestand nicht bekannt: Umtausch wird von Hand geprüft",
};

/** A line the customer may pick, as the public page shows it. No price, no stock number. */
export interface PortalLine {
  lineId: string;
  title: string;
  /** Pieces the customer may still send back. */
  returnable: number;
  /** Exchange check for one piece; refined for the chosen quantity on submit. */
  exchange: ExchangeCheck;
}

export interface ReturnWindow {
  inside: boolean;
  /** Date the window starts from (shipping, else order date), ISO. */
  from: string;
  /** Last day inside the window, ISO. */
  until: string;
  basis: "shipping" | "order";
}
