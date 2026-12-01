/**
 * Strips personal and order data from a text before it is kept as an example for
 * later drafts. Deliberately coarse: an example shows how the team answers, it never
 * needs a name, address, number or link of the earlier customer.
 */
export interface RedactInput {
  text: string;
  /** Customer name of the case, removed wherever it (or a part of it) appears. */
  customerName?: string | null;
  /** The workspace signature, replaced by a marker so examples stay short. */
  signature?: string | null;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function redactForExample(input: RedactInput): string {
  let text = input.text.replace(/\r\n/g, "\n");
  const signature = input.signature?.trim();
  if (signature) text = text.split(signature).join("[Signatur]");
  for (const part of (input.customerName ?? "").split(/[\s,]+/)) {
    // Single letters and very short parts would hit ordinary words.
    if (part.length >= 3) text = text.replace(new RegExp(`(?<![\\p{L}])${escapeRe(part)}(?![\\p{L}])`, "giu"), "[Name]");
  }
  text = text
    .replace(/https?:\/\/\S+/gi, "[Link]")
    .replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, "[E-Mail]")
    .replace(/\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){3,7}(?: ?[A-Z0-9]{1,4})?\b/g, "[IBAN]")
    // Salutation with a surname the case did not know ("Hallo Frau Beispiel").
    .replace(/\b(Herr|Frau|Hr\.|Fr\.|Mr\.?|Mrs\.?|Ms\.?|Familie)\s+[\p{Lu}][\p{L}'-]+(?:\s+[\p{Lu}][\p{L}'-]+)?/gu, "$1 [Name]")
    .replace(/(Liebe[rs]?|Hallo|Hi|Dear|Guten Tag)\s+[\p{Lu}][\p{L}'-]+(?=[,!\n])/gu, "$1 [Name]")
    // Street with house number, postcode with town.
    .replace(/\b[\p{L}.-]+(stra(ß|ss)e|str\.|weg|gasse|platz|allee|ring|damm)\s+\d+\s?[a-z]?\b/giu, "[Adresse]")
    .replace(/\b\d{4,5}\s+[\p{Lu}][\p{L}-]+/gu, "[PLZ Ort]")
    // Parcel numbers first (long digit runs), then phone numbers, then any remaining
    // number or code of four or more digits (orders, invoices); years stay.
    .replace(/\b\d{10,}\b/g, "[Nummer]")
    .replace(/(?:\+|\b00)\d[\d ()/-]{7,}\d/g, "[Telefon]")
    .replace(/\b(?=[A-Z0-9-]*\d)[A-Z0-9][A-Z0-9-]{5,}\b/g, "[Nummer]")
    .replace(/\b\d[\d -]{5,}\d\b/g, "[Nummer]")
    .replace(/#?\b(?!(?:19|20)\d{2}\b)\d{4,}\b/g, "[Nummer]");
  return text.replace(/\n{3,}/g, "\n\n").trim();
}

/** Did a person change the text in a way that matters (not only spaces or line breaks)? */
export function meaningfullyEdited(proposed: string | null | undefined, final: string): boolean {
  if (proposed == null) return true;
  const norm = (s: string) => s.replace(/\s+/g, " ").trim();
  return norm(proposed) !== norm(final);
}
