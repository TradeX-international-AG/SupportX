/**
 * Stock and article link next to an order position. Pure, so it can be unit-tested.
 * The stock is what the ERP held when the order was retrieved, not a live value.
 */
export type LineStock = { state: "read"; quantity: number; physical?: number } | { state: "not_stocked" | "failed" };

const ERP_NAMES: Record<string, string> = { weclapp: "weclapp", plentymarkets: "plentymarkets" };

function count(n: number): string {
  return n.toLocaleString("de-DE", { maximumFractionDigits: 3 });
}

export interface StockLabel {
  text: string;
  title: string;
  tone: "ok" | "warn" | "muted";
}

export function stockLabel(stock: LineStock | undefined, provider: string | undefined, retrievedAt: string, fmtDate: (iso: string) => string): StockLabel | null {
  if (!stock) return null;
  const erp = ERP_NAMES[provider ?? ""] ?? "ERP";
  const when = `Stand ${erp} ${fmtDate(retrievedAt)}, über alle Lager. Neu abrufen holt den aktuellen Wert.`;
  if (stock.state === "not_stocked") return { text: "kein Lagerartikel", title: `Der Artikel führt in ${erp} keinen Bestand (z. B. Dienstleistung oder Set).`, tone: "muted" };
  if (stock.state !== "read") return { text: "Bestand nicht lesbar", title: `${erp} hat den Bestand dieses Artikels nicht geliefert.`, tone: "muted" };
  const physical = stock.physical !== undefined && stock.physical !== stock.quantity ? ` (${count(stock.physical)} im Lager)` : "";
  const detail = stock.physical !== undefined ? " Verfügbar heißt: physischer Bestand abzüglich Reservierungen." : "";
  return { text: `Bestand ${count(stock.quantity)}${physical}`, title: when + detail, tone: stock.quantity > 0 ? "ok" : "warn" };
}

/** Only http(s) links from the snapshot are rendered. */
export function safeArticleHref(url: string | undefined): string | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    return u.protocol === "https:" || u.protocol === "http:" ? u.href : null;
  } catch {
    return null;
  }
}
