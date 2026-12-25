import { useState } from "react";
import { ACTION_MODE_LABEL, ACTION_MODES, AUTO_REFUND_DEFAULT_LIMIT_CENTS, AUTO_REFUND_PER_DAY, type ActionMode } from "../../../packages/core/auto-actions.ts";

type Setting = { mode: ActionMode; since: string | null; limitCents?: number; topics?: string[] };

const euros = (cents: number) => (cents / 100).toFixed(2).replace(".", ",");

/**
 * Settings cards for the automations that act on their own: "Storno vor Versand" and
 * "Erstattung unter Betragsgrenze". Off by default; only the owner switches them.
 */
export function AutoActionCards({ automations, owner, onSave }: { automations: Record<string, Setting | undefined>; owner: boolean; onSave: (body: Record<string, unknown>) => void }) {
  const cancel = automations.cancel_before_shipping;
  const refund = automations.refund_under_limit;
  const [limit, setLimit] = useState(euros(refund?.limitCents ?? AUTO_REFUND_DEFAULT_LIMIT_CENTS));
  const topics = refund?.topics ?? ["damaged_item", "wrong_item"];
  const toggleTopic = (t: string, on: boolean) => onSave({ automation: "refund_under_limit", mode: refund?.mode ?? "off", topics: on ? [...new Set([...topics, t])] : topics.filter((x) => x !== t) });
  return (
    <>
      <section className="card">
        <h3>Storno vor Versand</h3>
        <p className="muted small">Schreibt ein Kunde, dass er seine Bestellung stornieren möchte, storniert SupportX den Auftrag und seine offenen Lieferungen in weclapp, solange es noch keine Rechnung gibt und nichts versendet ist. Dasselbe wie der Klick „Storno in weclapp“, nur ohne Klick.</p>
        <label>Bei neuen Storno-Wünschen
          <select value={cancel?.mode ?? "off"} disabled={!owner} onChange={(e) => onSave({ automation: "cancel_before_shipping", mode: e.target.value })}>
            {ACTION_MODES.map((m) => <option key={m} value={m}>{ACTION_MODE_LABEL[m]}</option>)}
          </select>
        </label>
        <p className="muted small">Braucht bei weclapp „Erstattungen aus dem Fall“. Nicht automatisch, sondern mit Grund im Fall: Bestellung nicht eindeutig, Rechnung vorhanden, schon versendet, Gesundheits- oder Rechtsthema, Zustellung bestritten. Das Geld geht wie beim Klick über den Marktplatz bzw. die Zahlungsart zurück; der Fall steht dafür auf der Erstattungsliste. Gilt für Nachrichten ab dem Einschalten.</p>
      </section>
      <section className="card">
        <h3>Erstattung unter Betragsgrenze</h3>
        <p className="muted small">Meldet ein Amazon-Kunde einen beschädigten oder falschen Artikel und kostet die ganze Bestellung höchstens die Grenze, erstattet SupportX sie bei Amazon ohne Rücksendung. Dasselbe wie der Klick „Bei Amazon erstatten“, nur ohne Klick.</p>
        <label>Bei neuen Fällen
          <select value={refund?.mode ?? "off"} disabled={!owner} onChange={(e) => onSave({ automation: "refund_under_limit", mode: e.target.value, limitEuros: limit, topics })}>
            {ACTION_MODES.map((m) => <option key={m} value={m}>{ACTION_MODE_LABEL[m]}</option>)}
          </select>
        </label>
        <div className="row wrap">
          <label>Höchstens (€)
            <input inputMode="decimal" value={limit} disabled={!owner} onChange={(e) => setLimit(e.target.value)} onBlur={() => { if (limit !== euros(refund?.limitCents ?? AUTO_REFUND_DEFAULT_LIMIT_CENTS)) onSave({ automation: "refund_under_limit", mode: refund?.mode ?? "off", limitEuros: limit }); }} style={{ width: "8em" }} />
          </label>
          <label className="row"><input type="checkbox" checked={topics.includes("damaged_item")} disabled={!owner} onChange={(e) => toggleTopic("damaged_item", e.target.checked)} /> Beschädigt</label>
          <label className="row"><input type="checkbox" checked={topics.includes("wrong_item")} disabled={!owner} onChange={(e) => toggleTopic("wrong_item", e.target.checked)} /> Falscher Artikel</label>
        </div>
        <p className="muted small">Braucht ein Amazon-Konto mit freigeschalteten Erstattungen. Nicht automatisch, sondern mit Grund im Fall: Bestellung über der Grenze oder nicht eindeutig, schon einmal erstattet, derselbe Kunde hatte in den letzten 90 Tagen schon eine automatische Erstattung, mehr als {AUTO_REFUND_PER_DAY} am Tag, heikles Thema. Andere Marktplätze erstattet SupportX nicht selbst; dort bleibt es beim Klick. Gilt für Nachrichten ab dem Einschalten.</p>
      </section>
    </>
  );
}
