/**
 * SendX (shipping labels from the ERP to a logistics partner): pure helpers shared by
 * server and web, without I/O.
 */

export const SENDX_DEFAULT_SUBJECT = "Versandauftrag – {dienstleister}-Label {sendungsnummer} (Amazon {bestellnummer})";
export const SENDX_DEFAULT_BODY = [
  "Hallo zusammen,",
  "",
  "bitte die Sendung aus Auftrag {auftrag} mit dem angehängten {dienstleister}-Label versenden.",
  "Empfänger: {empfaenger}. Gewicht {gewicht}.",
  "",
  "Danke und viele Grüße",
  "{absender}",
].join("\n");

/** Placeholders a subject or text may use. */
export const SENDX_PLACEHOLDERS = ["sendungsnummer", "bestellnummer", "auftrag", "empfaenger", "gewicht", "artikel", "absender", "dienstleister"] as const;
export type SendxPlaceholder = (typeof SENDX_PLACEHOLDERS)[number];

export const MAX_SENDX_RECIPIENTS = 5;
/** DHL Paket: at most 31.5 kg. */
export const MAX_DHL_WEIGHT_G = 31_500;
/** GEL Express carries bulky goods; the API names no limit, GEL checks it. */
export const MAX_GEL_WEIGHT_G = 999_000;

export type SendxCarrier = "plenty" | "gel";
/** Short carrier name for {dienstleister} ("DHL-Label", "GEL-Label"). */
export function carrierName(carrier: SendxCarrier): string {
  return carrier === "gel" ? "GEL" : "DHL";
}

/** Fills {name} placeholders; unknown ones stay as they are, values lose line breaks in a subject. */
export function fillTemplate(template: string, values: Partial<Record<SendxPlaceholder, string>>, opts: { singleLine?: boolean } = {}): string {
  const out = template.replace(/\{([a-z]+)\}/g, (m, key: string) => {
    const v = values[key as SendxPlaceholder];
    return v === undefined ? m : v;
  });
  return opts.singleLine ? out.replace(/[\r\n]+/g, " ").replace(/\s{2,}/g, " ").trim() : out;
}

/** Placeholders in a template that SendX does not know (a typo would end up in the mail). */
export function unknownPlaceholders(template: string): string[] {
  const found = [...template.matchAll(/\{([^{}\s]{1,40})\}/g)].map((m) => m[1]!);
  return [...new Set(found.filter((k) => !(SENDX_PLACEHOLDERS as readonly string[]).includes(k)))];
}

/** "17,0 kg" */
export function formatKg(weightG: number | undefined | null): string {
  if (weightG === undefined || weightG === null || !Number.isFinite(weightG)) return "–";
  return `${(weightG / 1000).toLocaleString("de-DE", { minimumFractionDigits: 1, maximumFractionDigits: 2 })} kg`;
}

/** "17", "17,5", "17.5 kg" → grams; null when not a usable package weight. */
export function parseKg(input: string | number, maxG = MAX_DHL_WEIGHT_G): number | null {
  const raw = typeof input === "number" ? String(input) : input.trim().replace(/\s*kg$/i, "").replace(",", ".");
  if (!/^\d{1,3}(\.\d{1,3})?$/.test(raw)) return null;
  const g = Math.round(Number(raw) * 1000);
  return g > 0 && g <= maxG ? g : null;
}

/** Order status after the label, e.g. "5.3" → 5.3; null when not a plenty status. */
export function parseStatusId(input: string): number | null {
  const raw = input.trim().replace(",", ".");
  if (!/^\d{1,2}(\.\d{1,2})?$/.test(raw)) return null;
  const n = Number(raw);
  return n > 0 && n < 100 ? n : null;
}

/** Amazon order number or another marketplace number: letters, digits, dashes. */
export function validExternalOrderId(value: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{2,59}$/.test(value.trim());
}

/** File name of the label in the mail. */
export function labelFileName(packageNumber: string, carrier: SendxCarrier = "plenty"): string {
  return `${carrier === "gel" ? "GEL" : "DHL"}-Label-${packageNumber.replace(/[^A-Za-z0-9-]/g, "")}.pdf`;
}
