import { useEffect, useState } from "react";
import { EXCHANGE_CHECK_TEXT, RETURN_REASONS, RETURN_WISHES, type ExchangeCheck, type PortalLine, type ReturnReason, type ReturnWish, type ReturnWindow } from "../../../packages/core/return-portal-texts.ts";

/**
 * Public return portal page (plugin "Rückgabeportal", #764F) under /rueckgabe/<key>.
 * No login: the customer proves the order with order number plus postal code or last
 * name. Nothing here shows prices, stock numbers or other customers' data.
 */

interface Info { shopName: string; introText: string; returnDays: number; allowExchange: boolean }
type Checked = { token: string; orderNumber: string; lines: PortalLine[]; window: ReturnWindow | null; allowExchange: boolean; returnDays: number };
interface Choice { on: boolean; quantity: number; reason: ReturnReason | ""; wish: ReturnWish }

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, { method, credentials: "omit", headers: { "x-supportx-request": "1", ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const data = (await res.json().catch(() => ({}))) as T & { message?: string };
  if (!res.ok) throw new Error(data.message ?? "Das hat nicht geklappt. Bitte später noch einmal versuchen.");
  return data;
}

const day = (iso: string) => new Date(iso).toLocaleDateString("de-DE");

export function ReturnPortalPage({ portalKey }: { portalKey: string }) {
  const base = `/portal/returns/${encodeURIComponent(portalKey)}`;
  const [info, setInfo] = useState<Info | null>(null);
  const [missing, setMissing] = useState<string | null>(null);
  const [orderNumber, setOrderNumber] = useState("");
  const [check, setCheck] = useState("");
  const [checked, setChecked] = useState<Checked | null>(null);
  const [choices, setChoices] = useState<Record<string, Choice>>({});
  const [comment, setComment] = useState("");
  const [email, setEmail] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<{ reference: string; exchange: Array<{ title: string; state: string }> } | null>(null);

  useEffect(() => {
    call<Info>("GET", base).then((i) => { setInfo(i); document.title = `Rücksendung · ${i.shopName}`; }, (e: Error) => setMissing(e.message));
  }, [base]);

  if (missing) return <main className="card login portal"><h1>Rückgabeportal</h1><p>{missing}</p></main>;
  if (!info) return <main className="center muted">Lädt …</main>;

  const submitCheck = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true); setError(null);
    try {
      const r = await call<({ ok: true } & Checked) | { ok: false; message: string }>("POST", `${base}/check`, { orderNumber, check });
      if (!r.ok) setError(r.message);
      else {
        setChecked(r);
        setChoices(Object.fromEntries(r.lines.map((l) => [l.lineId, { on: r.lines.length === 1, quantity: 1, reason: "", wish: "refund" }])));
      }
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const submitReturn = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!checked) return;
    const items = checked.lines.filter((l) => choices[l.lineId]?.on).map((l) => ({ lineId: l.lineId, quantity: choices[l.lineId]!.quantity, reason: choices[l.lineId]!.reason, wish: choices[l.lineId]!.wish }));
    if (items.length === 0) return setError("Bitte mindestens einen Artikel auswählen.");
    if (items.some((i) => !i.reason)) return setError("Bitte zu jedem Artikel einen Grund wählen.");
    setBusy(true); setError(null);
    try {
      const r = await call<{ ok: true; reference: string; exchange: Array<{ title: string; state: string }> } | { ok: false; message: string }>("POST", `${base}/submit`, { token: checked.token, items, comment, email });
      if (!r.ok) setError(r.message);
      else setDone(r);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const set = (id: string, patch: Partial<Choice>) => setChoices((c) => ({ ...c, [id]: { ...c[id]!, ...patch } }));

  return (
    <main className="card login portal">
      <div className="muted small">{info.shopName}</div>
      <h1>Rücksendung anmelden</h1>
      {info.introText && <p className="small">{info.introText}</p>}

      {done ? (
        <div className="stack" role="status">
          <p className="notice ok">Danke, Ihre Anmeldung ist bei uns eingegangen (Vorgang {done.reference}).</p>
          {done.exchange.map((x) => <p key={x.title} className="small">{x.title}: {EXCHANGE_CHECK_TEXT[x.state as ExchangeCheck] ?? x.state}.</p>)}
          <p className="small">Wir prüfen die Anmeldung und melden uns per E-Mail mit den nächsten Schritten, zum Beispiel dem Rücksendeetikett. Bitte schicken Sie noch nichts los, bevor Sie von uns gehört haben.</p>
        </div>
      ) : !checked ? (
        <form className="stack" onSubmit={(e) => void submitCheck(e)}>
          <label className="field"><span>Bestellnummer</span><input value={orderNumber} onChange={(e) => setOrderNumber(e.target.value)} maxLength={60} required autoComplete="off" /></label>
          <label className="field"><span>Postleitzahl oder Nachname aus der Bestellung</span><input value={check} onChange={(e) => setCheck(e.target.value)} maxLength={100} required autoComplete="off" /></label>
          <button className="primary" type="submit" disabled={busy}>{busy ? "Wird geprüft …" : "Bestellung suchen"}</button>
          <p className="muted small">Rückgabe innerhalb von {info.returnDays} Tagen nach Versand.{info.allowExchange ? " Umtausch gegen denselben Artikel ist möglich, solange er vorrätig ist." : ""}</p>
        </form>
      ) : checked.lines.length === 0 ? (
        <p className="notice warn">Zu Bestellung {checked.orderNumber} gibt es keine Artikel, die noch zurückgeschickt werden können (noch nicht versendet oder schon zurückgegeben). Bitte schreiben Sie uns eine E-Mail.</p>
      ) : (
        <form className="stack" onSubmit={(e) => void submitReturn(e)}>
          <p className="small">Bestellung <strong>{checked.orderNumber}</strong> gefunden.</p>
          {checked.window && !checked.window.inside && <p className="notice warn small">Die Rückgabefrist von {checked.returnDays} Tagen endete am {day(checked.window.until)}. Sie können die Rücksendung trotzdem anmelden; wir prüfen sie einzeln.</p>}
          {checked.lines.map((l) => {
            const c = choices[l.lineId]!;
            return (
              <fieldset key={l.lineId} className="portal-line">
                <label className="row"><input type="checkbox" checked={c.on} onChange={(e) => set(l.lineId, { on: e.target.checked })} /> <strong>{l.title}</strong></label>
                {c.on && (
                  <div className="stack">
                    {l.returnable > 1 && <label className="field"><span>Menge (höchstens {l.returnable})</span><input type="number" min={1} max={l.returnable} value={c.quantity} onChange={(e) => set(l.lineId, { quantity: Math.max(1, Math.min(l.returnable, Number(e.target.value) || 1)) })} /></label>}
                    <label className="field"><span>Grund</span>
                      <select value={c.reason} onChange={(e) => set(l.lineId, { reason: e.target.value as ReturnReason })} required>
                        <option value="">Bitte wählen</option>
                        {(Object.keys(RETURN_REASONS) as ReturnReason[]).map((r) => <option key={r} value={r}>{RETURN_REASONS[r]}</option>)}
                      </select>
                    </label>
                    {checked.allowExchange && (
                      <label className="field"><span>Ihr Wunsch</span>
                        <select value={c.wish} onChange={(e) => set(l.lineId, { wish: e.target.value as ReturnWish })}>
                          {(Object.keys(RETURN_WISHES) as ReturnWish[]).map((w) => <option key={w} value={w}>{RETURN_WISHES[w]}</option>)}
                        </select>
                      </label>
                    )}
                    {c.wish === "exchange" && <span className="small muted">{l.exchange === "available" ? "Derzeit vorrätig." : l.exchange === "not_available" ? "Derzeit nicht vorrätig. Wir melden uns mit einer Lösung." : "Wir prüfen den Bestand und melden uns."}</span>}
                  </div>
                )}
              </fieldset>
            );
          })}
          <label className="field"><span>Nachricht an uns (freiwillig)</span><textarea rows={3} value={comment} maxLength={2000} onChange={(e) => setComment(e.target.value)} /></label>
          <label className="field"><span>Ihre E-Mail-Adresse (freiwillig)</span><input type="email" value={email} maxLength={254} onChange={(e) => setEmail(e.target.value)} autoComplete="email" /></label>
          <p className="muted small">Wir antworten an die E-Mail-Adresse aus Ihrer Bestellung. Bitte keine Gesundheitsdaten in die Nachricht schreiben.</p>
          <button className="primary" type="submit" disabled={busy}>{busy ? "Wird gesendet …" : "Rücksendung anmelden"}</button>
        </form>
      )}
      {error && <p className="error" role="alert">{error}</p>}
    </main>
  );
}

/** The portal key in the address, or null when this is not a portal page. */
export function portalKeyFromPath(pathname: string): string | null {
  const m = /^\/rueckgabe\/([A-Za-z0-9_-]{16,64})\/?$/.exec(pathname);
  return m ? m[1]! : null;
}
