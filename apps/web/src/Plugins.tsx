import { useCallback, useEffect, useState } from "react";
import { api, fmtDate } from "./api.ts";
import { PLUGIN_GROUP_NAMES, type PluginGroup, type PluginInfo } from "../../../packages/core/plugins.ts";

interface PluginState extends PluginInfo { enabled: boolean; enabledAt: string | null }

/**
 * Settings tab "Plugins" (#764F): extra functions per workspace. Off by default; owners
 * switch them on. Planned plugins are listed with "geplant" and cannot be switched on.
 */
export function PluginsTab({ base, owner, erp }: { base: string; owner: boolean; erp: string | null }) {
  const [plugins, setPlugins] = useState<PluginState[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => api<{ plugins: PluginState[] }>("GET", `${base}/plugins`).then((d) => setPlugins(d.plugins), (e: Error) => setError(e.message)), [base]);
  useEffect(() => void load(), [load]);

  const toggle = async (p: PluginState) => {
    const on = !p.enabled;
    if (on && !window.confirm(`„${p.name}“ einschalten?\n\n${p.summary}`)) return;
    if (!on && !window.confirm(`„${p.name}“ ausschalten? Einstellungen und bisherige Fälle bleiben, die Funktion steht aber sofort nicht mehr zur Verfügung.`)) return;
    setError(null);
    try {
      await api("POST", `${base}/plugins/${p.id}`, { enabled: on });
      await load();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  if (!plugins) return <p className="muted">{error ?? "Lädt …"}</p>;
  const groups = Object.keys(PLUGIN_GROUP_NAMES) as PluginGroup[];
  return (
    <>
      <p className="muted settings-sub">Zusatzfunktionen für diesen Arbeitsbereich. Jedes Plugin ist aus, bis ein Inhaber es einschaltet. Ausschalten stoppt die Funktion sofort; Einstellungen und Fälle bleiben erhalten. „Geplant“ heißt: noch nicht gebaut.</p>
      {error && <p className="error">{error}</p>}
      {groups.map((g) => (
        <section key={g} className="stack plugin-group" aria-label={PLUGIN_GROUP_NAMES[g]}>
          <h3>{PLUGIN_GROUP_NAMES[g]}</h3>
          {plugins.filter((p) => p.group === g).map((p) => (
            <div key={p.id} className={`card plugin${p.enabled ? " on" : ""}`}>
              <div className="setup-head">
                <div>
                  <strong>{p.name}</strong>
                  <div className="muted small">{p.summary}</div>
                  {p.needs && <div className="muted small">Braucht: {p.needs}</div>}
                </div>
                {p.status === "planned" ? <span className="pill muted">Geplant</span> : p.enabled ? <span className="pill ok">An</span> : <span className="pill">Aus</span>}
              </div>
              {owner && p.status === "available" && (
                <div className="row">
                  <button className={p.enabled ? "ghost small" : "primary small"} onClick={() => void toggle(p)}>{p.enabled ? "Ausschalten" : "Einschalten"}</button>
                  {p.enabled && p.enabledAt && <span className="muted small">an seit {fmtDate(p.enabledAt)}</span>}
                </div>
              )}
              {p.id === "return_portal" && p.enabled && owner && <ReturnPortalSettings base={base} erp={erp} />}
            </div>
          ))}
        </section>
      ))}
    </>
  );
}

interface PortalSettings {
  enabled: boolean; configured: boolean; url: string | null; shopName: string; introText: string; returnDays: number; allowExchange: boolean;
  erp: string | null; mailbox: string | null; mailboxConnectionId: string | null; routeVerified: boolean;
  requests: Array<{ id: string; orderNumber: string; conversationId: string | null; insideWindow: boolean | null; at: string; pieces: number; exchange: boolean }>;
}

function ReturnPortalSettings({ base, erp }: { base: string; erp: string | null }) {
  const [data, setData] = useState<PortalSettings | null>(null);
  const [form, setForm] = useState({ shopName: "", introText: "", returnDays: "30", allowExchange: true });
  const [routeNote, setRouteNote] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const load = useCallback(() => api<PortalSettings>("GET", `${base}/return-portal`).then((d) => {
    setData(d);
    setForm({ shopName: d.shopName, introText: d.introText, returnDays: String(d.returnDays), allowExchange: d.allowExchange });
  }, (e: Error) => setError(e.message)), [base]);
  useEffect(() => void load(), [load]);
  const run = async (fn: () => Promise<unknown>, ok: string) => {
    setError(null); setNotice(null);
    try {
      await fn();
      setNotice(ok);
      await load();
    } catch (e) {
      setError((e as Error).message);
    }
  };
  if (!data) return <p className="muted small">{error ?? "Lädt …"}</p>;
  const save = () => run(() => api("PUT", `${base}/return-portal`, { shopName: form.shopName, introText: form.introText, returnDays: Number(form.returnDays), allowExchange: form.allowExchange }), data.configured ? "Gespeichert." : "Rückgabeportal angelegt. Den Link könnt ihr jetzt im Shop verlinken.");
  return (
    <div className="stack plugin-settings">
      {!erp && <p className="notice warn">Es ist keine Warenwirtschaft verbunden. Ohne sie findet das Portal keine Bestellung.</p>}
      {!data.mailbox && <p className="notice warn">Kein Microsoft-Postfach verbunden. Anmeldungen brauchen ein Postfach, in dem der Fall landet und aus dem ihr antwortet.</p>}
      {data.url ? (
        <div className="facts">
          <div className="kv"><span>Link für Kunden</span><a href={data.url} target="_blank" rel="noreferrer"><code>{data.url}</code></a></div>
          <div className="row">
            <button className="small" onClick={() => void navigator.clipboard.writeText(data.url!).then(() => setNotice("Link kopiert."))}>Link kopieren</button>
            <button className="ghost small" onClick={() => { if (window.confirm("Neuen Link erzeugen? Der bisherige Link funktioniert dann sofort nicht mehr, auch wenn er im Shop oder in Mails steht.")) void run(() => api("POST", `${base}/return-portal/key`), "Neuer Link erzeugt. Bitte im Shop austauschen."); }}>Neuen Link erzeugen</button>
          </div>
        </div>
      ) : <p className="muted small">Noch nicht eingerichtet. Speichern legt den Link an.</p>}
      <label className="field"><span>Shopname auf der Seite</span><input value={form.shopName} maxLength={120} placeholder="leer: Name des Arbeitsbereichs" onChange={(e) => setForm({ ...form, shopName: e.target.value })} /></label>
      <label className="field"><span>Hinweis oben auf der Seite</span><textarea rows={3} value={form.introText} maxLength={1000} placeholder="z. B. Bitte legen Sie den Lieferschein bei." onChange={(e) => setForm({ ...form, introText: e.target.value })} /></label>
      <label className="field"><span>Rückgabefrist in Tagen ab Versand</span><input type="number" min={1} max={365} value={form.returnDays} onChange={(e) => setForm({ ...form, returnDays: e.target.value })} /></label>
      <label className="row small"><input type="checkbox" checked={form.allowExchange} onChange={(e) => setForm({ ...form, allowExchange: e.target.checked })} /> Umtausch gegen denselben Artikel anbieten (mit Bestandsprüfung)</label>
      <div className="row"><button className="primary small" onClick={() => void save()}>{data.configured ? "Speichern" : "Rückgabeportal anlegen"}</button></div>
      <p className="muted small">Kunden geben Bestellnummer und Postleitzahl oder Nachnamen ein, wählen Artikel, Menge, Grund und „Geld zurück“ oder „Umtausch“. Beim Umtausch zeigt das Portal nur „vorrätig“ oder „nicht vorrätig“ laut Warenwirtschaft, keine Stückzahl und keine Reservierung. Jede Anmeldung wird ein Fall im Posteingang. Erstattung, Ersatzversand und Retourenlabel veranlasst ihr im Fall; das Portal macht nichts davon selbst. Nach einer Anmeldung außerhalb der Frist steht der Hinweis im Fall.</p>
      {data.mailbox && (
        <div className="stack">
          <span className="small">Antworten auf Rückgabe-Fälle gehen als neue Mail aus <strong>{data.mailbox}</strong> an die Adresse aus der Warenwirtschaft. {data.routeVerified ? <span className="pill ok">Antwortweg geprüft</span> : <span className="pill warn">Antwortweg noch nicht geprüft</span>}</span>
          {!data.routeVerified && (
            <form className="row" onSubmit={(e) => { e.preventDefault(); void run(() => api("POST", `${base}/connections/${data.mailboxConnectionId}/routes`, { sourcePlatform: "portal", evidenceNote: routeNote.trim() }).then(() => setRouteNote("")), "Antwortweg „Rückgabeportal“ vermerkt. Versand bleibt an die übrigen Freigaben gebunden."); }}>
              <input value={routeNote} onChange={(e) => setRouteNote(e.target.value)} placeholder="Wie geprüft? z. B. Testanmeldung, Antwort kam an" maxLength={2000} required />
              <button className="small" type="submit">Als geprüft vermerken</button>
            </form>
          )}
        </div>
      )}
      {data.requests.length > 0 && (
        <div className="stack">
          <strong className="small">Letzte Anmeldungen</strong>
          {data.requests.map((r) => (
            <div key={r.id} className="kv small"><span>{fmtDate(r.at)}</span><span>Bestellung {r.orderNumber} · {r.pieces} Stück{r.exchange ? " · Umtausch" : ""}{r.insideWindow === false ? " · außerhalb der Frist" : ""}</span></div>
          ))}
        </div>
      )}
      {error && <p className="error">{error}</p>}
      {notice && <p className="notice ok">{notice}</p>}
    </div>
  );
}
