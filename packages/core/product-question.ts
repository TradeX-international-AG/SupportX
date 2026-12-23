import { AMAZON_MARKETPLACES } from "./amazon-marketplaces.ts";
import type { AllowedFact } from "./contracts.ts";

/**
 * Buyer questions about a product ("Ist da Alkohol drin?"). Amazon's buyer messages
 * name the ASIN ("ASIN: B0013G3A7A"); its product data becomes facts the reply may
 * cite. What the data does not say stays unanswered in the draft, never guessed.
 */

/** ASINs named in the customer's text, first one first, at most three. */
export function asinsFromText(text: string): string[] {
  const found = new Set<string>();
  for (const m of text.matchAll(/\bASIN\s*[:#]?\s*([A-Z0-9]{10})\b/gi)) found.add(m[1]!.toUpperCase());
  for (const m of text.matchAll(/\/(?:dp|gp\/product)\/([A-Z0-9]{10})\b/gi)) found.add(m[1]!.toUpperCase());
  return [...found].filter((a) => /[A-Z]/.test(a) || a.startsWith("B0")).slice(0, 3);
}

/** Marketplace of an Amazon buyer relay address (…@marketplace.amazon.de → Amazon.de), else null. */
export function marketplaceOfRelay(address: string | null | undefined): string | null {
  const domain = (address ?? "").toLowerCase().split("@")[1] ?? "";
  const m = /^marketplace\.(amazon\.[a-z.]+)$/.exec(domain);
  if (!m) return null;
  return AMAZON_MARKETPLACES.find((mp) => mp.label.toLowerCase() === m[1])?.id ?? null;
}

export interface ProductData {
  asin: string;
  itemName?: string;
  brand?: string;
  details: ReadonlyArray<{ key: string; label: string; text: string }>;
}

export function buildProductFacts(items: ReadonlyArray<ProductData>, source: string, observedAt: string): AllowedFact[] {
  const facts: AllowedFact[] = [];
  items.forEach((item, i) => {
    const n = i + 1;
    const name = [item.brand, item.itemName].filter(Boolean).join(" – ");
    facts.push({ id: `product.${n}`, text: `Artikel ${item.asin}${name ? `: ${name}` : ""} (Angaben aus dem Amazon-Katalog).`, source, observedAt });
    for (const d of item.details) {
      facts.push({ id: `product.${n}.${d.key}`, text: `${d.label} laut Artikelseite: ${d.text}`, source, observedAt });
    }
    if (item.details.length === 0) {
      facts.push({ id: `product.${n}.empty`, text: `Zu Artikel ${item.asin} enthält der Amazon-Katalog keine Merkmale, Beschreibung oder Inhaltsstoffe.`, source, observedAt });
    }
  });
  return facts;
}

/** Instruction for the reply writer when product facts are present. */
export const PRODUCT_QUESTION_HINT =
  "Produktfrage: Beantworte die Frage nur mit den Artikel-Fakten (product.*) und nenne sie. Steht die Antwort dort nicht eindeutig (z. B. Alkohol, Allergene, Eignung), sage das offen und biete an, beim Hersteller nachzufragen; nichts schätzen oder ergänzen. Keine Heil- oder Gesundheitsversprechen, keine medizinische Beratung.";
