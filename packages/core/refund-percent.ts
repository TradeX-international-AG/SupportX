/** Percent refund in the case's "Ergebnis": share of the weclapp order total, as the amount field shows it. */

/** "25", "25 %", "12,5" -> 25 / 12.5. Null when empty, not a number, not above 0 or above 100. */
export function parsePercent(input: string): number | null {
  const s = input.trim().replace(/\s*%$/, "").replace(",", ".");
  if (!/^\d+(\.\d+)?$/.test(s)) return null;
  const n = Number(s);
  return n > 0 && n <= 100 ? n : null;
}

/** Percent of a total in euros, rounded to the cent, as "2,23" for the amount field. Null for an invalid total or percent. */
export function percentOfTotal(total: number, percent: number): string | null {
  if (!Number.isFinite(total) || !(total > 0) || !Number.isFinite(percent) || percent <= 0 || percent > 100) return null;
  const cents = Math.round((Math.round(total * 100) * percent) / 100);
  return (cents / 100).toFixed(2).replace(".", ",");
}

/** Text for the percent field: 25 -> "25", 12.5 -> "12,5". */
export function percentLabel(percent: number): string {
  return String(percent).replace(".", ",");
}
