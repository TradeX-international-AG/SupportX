import { useCallback, useEffect, useState, type FormEvent } from "react";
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
              {p.id === "imap_mail" && p.enabled && owner && <ImapMailboxes base={base} />}
              {p.id === "live_chat" && p.enabled && owner && <LiveChatSettings base={base} />}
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
      {!data.mailbox && <p className="notice warn">Kein Postfach verbunden. Anmeldungen brauchen ein Postfach, in dem der Fall landet und aus dem ihr antwortet.</p>}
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

interface ImapMailbox {
  id: string; displayName: string; address: string; username: string; imapHost: string; imapPort: number; imapSecure: boolean;
  smtpHost: string; smtpPort: number; smtpSecure: boolean; sentFolder: string | null; hasPassword: boolean;
  health: string; lastSyncAt: string | null; lastError: string | null; paused: boolean; sendEnabled: boolean; emailRouteVerified: boolean;
}

/** Common providers. Hosts are the providers' published IMAP/SMTP servers; the merchant can change every field. */
const IMAP_PRESETS: Array<{ id: string; label: string; imapHost: string; smtpHost: string; hint: string }> = [
  { id: "gmail", label: "Gmail", imapHost: "imap.gmail.com", smtpHost: "smtp.gmail.com", hint: "Nur privates Gmail mit App-Passwort (Google-Konto → Sicherheit → 2-Schritt-Bestätigung → App-Passwörter). Google-Workspace-Konten nehmen seit Mai 2025 keine Passwörter mehr an; dafür ist eine Google-Anmeldung nötig, die noch nicht gebaut ist." },
  { id: "ionos", label: "IONOS", imapHost: "imap.ionos.de", smtpHost: "smtp.ionos.de", hint: "Passwort des Postfachs aus dem IONOS-Kundenbereich." },
  { id: "strato", label: "Strato", imapHost: "imap.strato.de", smtpHost: "smtp.strato.de", hint: "Passwort des Postfachs aus dem Strato-Kundenbereich." },
  { id: "gmx", label: "GMX", imapHost: "imap.gmx.net", smtpHost: "mail.gmx.net", hint: "In GMX unter E-Mail → Einstellungen → POP3/IMAP den Abruf erst erlauben." },
  { id: "other", label: "Anderer Anbieter", imapHost: "", smtpHost: "", hint: "Server-Namen stehen in der Hilfe eures Anbieters. Verbindungen laufen nur verschlüsselt." },
];

const emptyImapForm = { preset: "gmail", displayName: "", address: "", username: "", password: "", imapHost: "imap.gmail.com", imapPort: "993", smtpHost: "smtp.gmail.com", smtpPort: "465", smtpSecure: true, sentFolder: "" };

function ImapMailboxes({ base }: { base: string }) {
  const [boxes, setBoxes] = useState<ImapMailbox[] | null>(null);
  const [adding, setAdding] = useState(false);
  const [form, setForm] = useState(emptyImapForm);
  const [pwFor, setPwFor] = useState<string | null>(null);
  const [pw, setPw] = useState("");
  const [routeFor, setRouteFor] = useState<string | null>(null);
  const [routeNote, setRouteNote] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => api<{ mailboxes: ImapMailbox[] }>("GET", `${base}/imap-mailboxes`).then((d) => setBoxes(d.mailboxes), (e: Error) => setError(e.message)), [base]);
  useEffect(() => void load(), [load]);
  const run = async (fn: () => Promise<unknown>, ok: (r: unknown) => string) => {
    setError(null); setNotice(null); setBusy(true);
    try {
      setNotice(ok(await fn()));
      await load();
      return true;
    } catch (e) {
      setError((e as Error).message);
      return false;
    } finally {
      setBusy(false);
    }
  };
  const preset = IMAP_PRESETS.find((p) => p.id === form.preset) ?? IMAP_PRESETS[IMAP_PRESETS.length - 1]!;
  const checkText = (r: unknown) => {
    const x = r as { ok: boolean; detail: string };
    return x.ok ? `Test ok: ${x.detail}` : `Test fehlgeschlagen: ${x.detail}`;
  };
  const add = async (e: FormEvent) => {
    e.preventDefault();
    const done = await run(async () => {
      const { id } = await api<{ id: string }>("POST", `${base}/imap-mailboxes`, {
        displayName: form.displayName.trim() || undefined, address: form.address.trim(), username: form.username.trim() || undefined, password: form.password,
        imapHost: form.imapHost.trim(), imapPort: Number(form.imapPort), imapSecure: true, smtpHost: form.smtpHost.trim(), smtpPort: Number(form.smtpPort), smtpSecure: form.smtpSecure,
        sentFolder: form.sentFolder.trim() || undefined,
      });
      return api("POST", `${base}/connections/${id}/check`);
    }, (r) => `Postfach verbunden. ${checkText(r)}`);
    if (done) { setAdding(false); setForm(emptyImapForm); }
  };
  if (!boxes) return <p className="muted small">{error ?? "Lädt …"}</p>;
  return (
    <div className="stack plugin-settings">
      {boxes.length === 0 && !adding && <p className="muted small">Noch kein Postfach verbunden.</p>}
      {boxes.map((b) => {
        const status = b.paused ? { label: "Pausiert", cls: "pill warn" } : b.health === "ok" ? { label: "Verbunden", cls: "pill ok" } : b.health === "error" ? { label: "Fehler", cls: "pill bad" } : { label: "Noch nicht geprüft", cls: "pill muted" };
        return (
          <div key={b.id} className="connection">
            <div className="row wrap"><strong className="conn-name">{b.displayName}</strong><span className={status.cls}>{status.label}</span>{b.sendEnabled && b.emailRouteVerified ? <span className="pill ok">Antworten frei</span> : <span className="pill muted">Nur Entwürfe</span>}</div>
            <div className="muted small"><code>{b.address}</code> · Abruf {b.imapHost}:{b.imapPort} · Versand {b.smtpHost}:{b.smtpPort} · Letzter Abruf: {b.lastSyncAt ? fmtDate(b.lastSyncAt) : "noch nie"}</div>
            <div className="kv small"><span>Passwort</span><span>{b.hasPassword ? "•••••••• (gespeichert, wird nicht angezeigt)" : "fehlt"}</span></div>
            {b.lastError && !b.paused && <p className="notice bad small">{b.lastError}</p>}
            <div className="row wrap">
              <button className="primary small" disabled={busy || b.paused} onClick={() => void run(() => api("POST", `${base}/connections/${b.id}/sync`), () => "Abruf gestartet. Neue Mails erscheinen in wenigen Minuten im Posteingang.")}>Jetzt abrufen</button>
              <button className="small" disabled={busy} onClick={() => void run(() => api("POST", `${base}/connections/${b.id}/check`), checkText)}>Verbindung testen</button>
              {pwFor !== b.id && <button className="small" onClick={() => { setPwFor(b.id); setPw(""); }}>Passwort ändern</button>}
              {b.sendEnabled && b.emailRouteVerified
                ? <button className="ghost small" disabled={busy} onClick={() => void run(() => api("POST", `${base}/connections/${b.id}/send-enabled`, { enabled: false }), () => "Antworten gesperrt. Entwürfe bleiben möglich.")}>Antworten sperren</button>
                : routeFor !== b.id && <button className="small" onClick={() => { setRouteFor(b.id); setRouteNote(""); }}>Antworten freischalten</button>}
              <button className="ghost small" disabled={busy} onClick={() => void run(() => api("POST", `${base}/connections/${b.id}/paused`, { paused: !b.paused }), () => b.paused ? "Fortgesetzt." : "Pausiert. Es werden keine Mails mehr abgerufen.")}>{b.paused ? "Fortsetzen" : "Pausieren"}</button>
              <button className="danger small" disabled={busy} onClick={() => { if (window.confirm(`Postfach „${b.address}“ trennen?\n\nAlle Fälle aus diesem Postfach werden in SupportX mitgelöscht. Im Postfach selbst bleibt alles unverändert.`)) void run(() => api("DELETE", `${base}/connections/${b.id}`), () => "Postfach getrennt."); }}>Trennen</button>
            </div>
            {pwFor === b.id && (
              <form className="row inset" onSubmit={(e) => { e.preventDefault(); void run(() => api("PUT", `${base}/imap-mailboxes/${b.id}`, { password: pw }).then(() => api("POST", `${base}/connections/${b.id}/check`)), (r) => `Passwort ersetzt. ${checkText(r)}`).then((ok) => { if (ok) { setPwFor(null); setPw(""); } }); }}>
                <input type="password" value={pw} onChange={(e) => setPw(e.target.value)} placeholder="Neues Passwort bzw. App-Passwort" autoComplete="new-password" required />
                <button className="primary small" type="submit" disabled={busy}>Speichern</button>
                <button className="ghost small" type="button" onClick={() => setPwFor(null)}>Abbrechen</button>
              </form>
            )}
            {routeFor === b.id && (
              <form className="stack inset" onSubmit={(e) => { e.preventDefault(); void run(() => api("POST", `${base}/connections/${b.id}/routes`, { sourcePlatform: "email", evidenceNote: routeNote.trim() }).then(() => api("POST", `${base}/connections/${b.id}/send-enabled`, { enabled: true })), () => "Antworten freigeschaltet. Jede Antwort geht weiter erst nach Freigabe im Fall raus.").then((ok) => { if (ok) setRouteFor(null); }); }}>
                <span className="small">Bitte vorher einmal eine Testmail an das Postfach schicken, im Fall eine Antwort als Entwurf schreiben und prüfen, dass Absender und Empfänger stimmen. Dann hier vermerken, wie geprüft wurde.</span>
                <input value={routeNote} onChange={(e) => setRouteNote(e.target.value)} placeholder="z. B. Testmail von privat, Antwort kam an" maxLength={2000} required />
                <div className="row"><button className="primary small" type="submit" disabled={busy}>Freischalten</button><button className="ghost small" type="button" onClick={() => setRouteFor(null)}>Abbrechen</button></div>
              </form>
            )}
          </div>
        );
      })}
      {!adding && <div className="row"><button className="small" onClick={() => setAdding(true)}>Postfach verbinden</button></div>}
      {adding && (
        <form className="stack inset" onSubmit={(e) => void add(e)}>
          <label className="field"><span>Anbieter</span>
            <select value={form.preset} onChange={(e) => { const p = IMAP_PRESETS.find((x) => x.id === e.target.value)!; setForm({ ...form, preset: p.id, imapHost: p.imapHost, smtpHost: p.smtpHost }); }}>
              {IMAP_PRESETS.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}
            </select>
          </label>
          <p className="muted small">{preset.hint}</p>
          <label className="field"><span>E-Mail-Adresse</span><input type="email" value={form.address} onChange={(e) => setForm({ ...form, address: e.target.value })} required autoComplete="off" /></label>
          <label className="field"><span>{form.preset === "gmail" ? "App-Passwort" : "Passwort"}</span><input type="password" value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} required autoComplete="new-password" /></label>
          <details>
            <summary className="small">Server-Einstellungen</summary>
            <div className="stack">
              <label className="field"><span>Anzeigename</span><input value={form.displayName} maxLength={120} placeholder="leer: die Adresse" onChange={(e) => setForm({ ...form, displayName: e.target.value })} /></label>
              <label className="field"><span>Benutzername</span><input value={form.username} placeholder="leer: die Adresse" onChange={(e) => setForm({ ...form, username: e.target.value })} autoComplete="off" /></label>
              <div className="row"><label className="field"><span>IMAP-Server</span><input value={form.imapHost} onChange={(e) => setForm({ ...form, imapHost: e.target.value })} required /></label><label className="field"><span>Port (SSL)</span><input type="number" value={form.imapPort} onChange={(e) => setForm({ ...form, imapPort: e.target.value })} /></label></div>
              <div className="row"><label className="field"><span>SMTP-Server</span><input value={form.smtpHost} onChange={(e) => setForm({ ...form, smtpHost: e.target.value })} required /></label><label className="field"><span>Port</span><input type="number" value={form.smtpPort} onChange={(e) => setForm({ ...form, smtpPort: e.target.value })} /></label></div>
              <label className="row small"><input type="checkbox" checked={!form.smtpSecure} onChange={(e) => setForm({ ...form, smtpSecure: !e.target.checked, smtpPort: e.target.checked ? "587" : "465" })} /> SMTP mit STARTTLS (Port 587) statt SSL</label>
              <label className="field"><span>Ordner „Gesendet“</span><input value={form.sentFolder} placeholder="leer: wird erkannt" onChange={(e) => setForm({ ...form, sentFolder: e.target.value })} /></label>
            </div>
          </details>
          <p className="muted small">Das Passwort wird verschlüsselt auf dem Server gespeichert und danach nicht mehr angezeigt. SupportX liest Posteingang und Gesendet, verschiebt oder löscht keine Mails und antwortet erst, wenn ihr Antworten freischaltet und jede einzelne im Fall freigebt.</p>
          <div className="row"><button className="primary small" type="submit" disabled={busy}>{busy ? "Prüft …" : "Verbinden und testen"}</button><button className="ghost small" type="button" onClick={() => setAdding(false)}>Abbrechen</button></div>
        </form>
      )}
      {error && <p className="error">{error}</p>}
      {notice && <p className="notice ok">{notice}</p>}
    </div>
  );
}

interface ChatSettings {
  enabled: boolean; configured: boolean; key: string | null; snippet: string | null; title: string; greeting: string; allowedOrigins: string[];
  connectionId: string | null; repliesOn: boolean; paused: boolean; chatsLast7Days: number;
  mailNotices: boolean; noticeMailbox: { name: string; blockers: string[] } | null; mailNoticesLast7Days: number; mailNoticesNotSentLast7Days: number;
}

function LiveChatSettings({ base }: { base: string }) {
  const [data, setData] = useState<ChatSettings | null>(null);
  const [form, setForm] = useState({ title: "", greeting: "", origins: "" });
  const [routeOpen, setRouteOpen] = useState(false);
  const [routeNote, setRouteNote] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const load = useCallback(() => api<ChatSettings>("GET", `${base}/live-chat`).then((d) => {
    setData(d);
    setForm({ title: d.title, greeting: d.greeting, origins: d.allowedOrigins.join("\n") });
  }, (e: Error) => setError(e.message)), [base]);
  useEffect(() => void load(), [load]);
  const run = async (fn: () => Promise<unknown>, ok: string) => {
    setError(null); setNotice(null);
    try {
      await fn();
      setNotice(ok);
      await load();
      return true;
    } catch (e) {
      setError((e as Error).message);
      return false;
    }
  };
  if (!data) return <p className="muted small">{error ?? "Lädt …"}</p>;
  const origins = form.origins.split(/[\s,]+/).map((o) => o.trim()).filter(Boolean);
  const save = () => run(() => api("PUT", `${base}/live-chat`, { title: form.title, greeting: form.greeting, allowedOrigins: origins }), data.configured ? "Gespeichert." : "Chat angelegt. Jetzt die Zeile unten in den Shop einfügen.");
  return (
    <div className="stack plugin-settings">
      <label className="field"><span>Shop-Adressen, auf denen das Fenster erscheinen darf</span>
        <textarea rows={2} value={form.origins} placeholder={"https://www.mein-shop.de"} onChange={(e) => setForm({ ...form, origins: e.target.value })} />
      </label>
      <p className="muted small">Je Zeile eine Adresse mit https, ohne Pfad. Auf anderen Seiten zeigt das Fenster nichts an.</p>
      <label className="field"><span>Überschrift im Fenster</span><input value={form.title} maxLength={80} placeholder="leer: Name des Arbeitsbereichs" onChange={(e) => setForm({ ...form, title: e.target.value })} /></label>
      <label className="field"><span>Begrüßung</span><textarea rows={2} value={form.greeting} maxLength={500} placeholder="Hallo! Wie können wir helfen? Mit Bestellnummer geht es am schnellsten." onChange={(e) => setForm({ ...form, greeting: e.target.value })} /></label>
      <div className="row"><button className="primary small" onClick={() => void save()}>{data.configured ? "Speichern" : "Chat anlegen"}</button></div>
      {data.snippet && (
        <div className="stack">
          <span className="small">Diese Zeile vor <code>&lt;/body&gt;</code> in den Shop einfügen (bei Shopify im Theme unter „theme.liquid“):</span>
          <code className="snippet">{data.snippet}</code>
          <div className="row">
            <button className="small" onClick={() => void navigator.clipboard.writeText(data.snippet!).then(() => setNotice("Zeile kopiert."))}>Zeile kopieren</button>
            <button className="ghost small" onClick={() => { if (window.confirm("Neuen Schlüssel erzeugen? Die bisherige Zeile im Shop funktioniert dann sofort nicht mehr, offene Chats enden.")) void run(() => api("POST", `${base}/live-chat/key`), "Neuer Schlüssel. Bitte die neue Zeile im Shop einsetzen."); }}>Neuen Schlüssel erzeugen</button>
            {data.connectionId && <button className="ghost small" onClick={() => void run(() => api("POST", `${base}/connections/${data.connectionId}/paused`, { paused: !data.paused }), data.paused ? "Chat wieder an." : "Chat pausiert. Das Fenster erscheint nicht mehr im Shop.")}>{data.paused ? "Fortsetzen" : "Pausieren"}</button>}
          </div>
          <label className="row small"><input type="checkbox" checked={data.mailNotices} onChange={(e) => void run(() => api("PUT", `${base}/live-chat`, { mailNotices: e.target.checked }), e.target.checked ? "Antworten gehen auch per Mail raus, wenn der Besucher nicht mehr im Chat ist." : "Keine Antworten per Mail mehr.")} /> Antwort auch per Mail, wenn der Besucher das Fenster geschlossen hat</label>
          {data.mailNotices && (data.noticeMailbox
            ? data.noticeMailbox.blockers.length === 0
              ? <span className="small muted">Die Mail geht über das Postfach „{data.noticeMailbox.name}“, etwa 2 Minuten nach der Antwort, wenn der Besucher sie im Fenster nicht gelesen hat und eine E-Mail angegeben hat. Per Mail in den letzten 7 Tagen: {data.mailNoticesLast7Days}{data.mailNoticesNotSentLast7Days ? `, nicht verschickt: ${data.mailNoticesNotSentLast7Days}` : ""}.</span>
              : <span className="small error">Mails gehen noch nicht raus: {data.noticeMailbox.blockers.join(" ")} Das Fenster fragt bis dahin nicht nach einer E-Mail für die Antwort.</span>
            : <span className="small error">Kein Postfach verbunden: Antworten per Mail gehen erst, wenn unter „Anbindungen“ ein Postfach verbunden ist und senden darf.</span>)}
          <span className="small">Antworten im Fenster: {data.repliesOn ? <span className="pill ok">frei</span> : <span className="pill muted">noch gesperrt, nur Entwürfe</span>} · Chats in den letzten 7 Tagen: {data.chatsLast7Days}</span>
          {data.connectionId && (data.repliesOn
            ? <div className="row"><button className="ghost small" onClick={() => void run(() => api("POST", `${base}/connections/${data.connectionId}/send-enabled`, { enabled: false }), "Antworten gesperrt.")}>Antworten sperren</button></div>
            : !routeOpen
              ? <div className="row"><button className="small" onClick={() => { setRouteOpen(true); setRouteNote(""); }}>Antworten freischalten</button></div>
              : (
                <form className="stack inset" onSubmit={(e) => { e.preventDefault(); void run(() => api("POST", `${base}/connections/${data.connectionId}/routes`, { sourcePlatform: "chat", evidenceNote: routeNote.trim() }).then(() => api("POST", `${base}/connections/${data.connectionId}/send-enabled`, { enabled: true })), "Antworten freigeschaltet. Jede Antwort erscheint erst nach Freigabe im Fall.").then((ok) => { if (ok) setRouteOpen(false); }); }}>
                  <span className="small">Bitte vorher im Shop einmal selbst eine Testnachricht schreiben und prüfen, dass der Fall im Posteingang ankommt. Dann hier vermerken, wie geprüft wurde.</span>
                  <input value={routeNote} onChange={(e) => setRouteNote(e.target.value)} placeholder="z. B. Testchat auf der Startseite, Fall kam an" maxLength={2000} required />
                  <div className="row"><button className="primary small" type="submit">Freischalten</button><button className="ghost small" type="button" onClick={() => setRouteOpen(false)}>Abbrechen</button></div>
                </form>
              ))}
        </div>
      )}
      <p className="muted small">Besucher schreiben ohne Anmeldung; Name und E-Mail sind freiwillig und nicht geprüft. Bestelldaten deshalb nur nennen, wenn die Angaben zur Bestellung passen. Antworten sehen Besucher, solange die Seite offen ist oder wenn sie mit demselben Browser wiederkommen; wer eine E-Mail angegeben hat, bekommt die Antwort sonst per Mail mit einem Link zurück in den Chat (14 Tage gültig). Antwortet der Besucher auf diese Mail, landet das als neuer Mail-Fall im Posteingang. Dateien gibt es im Chat noch nicht.</p>
      {error && <p className="error">{error}</p>}
      {notice && <p className="notice ok">{notice}</p>}
    </div>
  );
}
