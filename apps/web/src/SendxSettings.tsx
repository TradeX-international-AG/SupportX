import { useCallback, useEffect, useState } from "react";
import { SENDX_PLACEHOLDERS } from "../../../packages/core/sendx.ts";
import { api, fmtDate } from "./api.ts";

interface Settings {
  resendKey: boolean; resendStatus: string; resendCheckedAt: string | null; resendError: string | null;
  fromAddress: string | null; fromName: string | null; partnerName: string | null; recipients: string[];
  subjectTemplate: string; bodyTemplate: string;
  shippingProfileId: string | null; shippingProfileName: string | null; providerCode: string | null; packageTypeId: string | null; packageTypeName: string | null;
  statusAfter: string; labelsEnabled: boolean; mailEnabled: boolean; rightsState: string; rightsDetail: string | null;
}
interface Option { id: string; name: string }
interface Check { plenty: { ok: boolean; problems: string[]; profiles: Option[]; providers: Option[]; packageTypes: Option[] }; resend: { ok: boolean; detail: string } | null }

const EMPTY_FORM = { resendApiKey: "", fromAddress: "", fromName: "", partnerName: "", recipients: "", subjectTemplate: "", bodyTemplate: "", shippingProfileId: "", providerCode: "", packageTypeId: "", statusAfter: "" };

function Pick({ label, value, options, onChange, placeholder }: { label: string; value: string; options: Option[]; onChange: (v: string, name: string) => void; placeholder: string }) {
  return (
    <label>{label}
      {options.length ? (
        <select value={value} onChange={(e) => onChange(e.target.value, options.find((o) => o.id === e.target.value)?.name ?? "")}>
          <option value="">– bitte wählen –</option>
          {options.map((o) => <option key={o.id} value={o.id}>{o.name}{o.name !== o.id ? ` (${o.id})` : ""}</option>)}
        </select>
      ) : <input value={value} onChange={(e) => onChange(e.target.value, "")} placeholder={placeholder} spellCheck={false} autoComplete="off" />}
    </label>
  );
}

/**
 * Settings card "SendX" (Anbindungen): Resend key (hidden once saved), sender,
 * fixed recipients, subject and text, and the plenty shipping profile, provider and
 * package type (picked from the read-only lists after "Prüfen"). Real labels and
 * real mails each need their own switch.
 */
export function SendxSettingsCard({ base, owner }: { base: string; owner: boolean }) {
  const [data, setData] = useState<Settings | null>(null);
  const [editing, setEditing] = useState(false);
  const [form, setForm] = useState(EMPTY_FORM);
  const [names, setNames] = useState({ shippingProfileName: "", packageTypeName: "" });
  const [check, setCheck] = useState<Check | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const load = useCallback(() => api<Settings>("GET", `${base}/sendx/settings`).then(setData, (e: Error) => setError(e.message)), [base]);
  useEffect(() => void load(), [load]);

  const run = async (fn: () => Promise<unknown>, ok: (r: unknown) => string, close = true) => {
    setError(null); setNotice(null);
    try {
      setNotice(ok(await fn()));
      if (close) { setEditing(false); setForm(EMPTY_FORM); }
      await load();
    } catch (e) {
      setError((e as Error).message);
    }
  };
  if (!data) return null;
  const startEdit = () => {
    setForm({
      resendApiKey: "", fromAddress: data.fromAddress ?? "", fromName: data.fromName ?? "", partnerName: data.partnerName ?? "", recipients: data.recipients.join(", "),
      subjectTemplate: data.subjectTemplate, bodyTemplate: data.bodyTemplate, shippingProfileId: data.shippingProfileId ?? "", providerCode: data.providerCode ?? "",
      packageTypeId: data.packageTypeId ?? "", statusAfter: data.statusAfter,
    });
    setNames({ shippingProfileName: data.shippingProfileName ?? "", packageTypeName: data.packageTypeName ?? "" });
    setEditing(true);
  };
  const ready = !!(data.shippingProfileId && data.providerCode && data.packageTypeId);
  const connected = ready && data.resendStatus === "ok";
  const pill = !ready ? { cls: "pill muted", label: "Nicht eingerichtet" } : data.resendStatus === "error" || data.rightsState === "missing" ? { cls: "pill bad", label: "Fehler" } : connected ? { cls: "pill ok", label: "Eingerichtet" } : { cls: "pill warn", label: "Noch nicht geprüft" };
  const set = (k: keyof typeof EMPTY_FORM) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => setForm({ ...form, [k]: e.target.value });
  const toggle = (k: "labelsEnabled" | "mailEnabled", on: boolean) => {
    const what = k === "labelsEnabled" ? "Echte Labels" : "Echter Mailversand";
    if (on && !window.confirm(`${what} einschalten? Danach meldet ein Klick in SendX ${k === "labelsEnabled" ? "Sendungen wirklich beim Versanddienstleister (DHL bzw. GEL) an" : "die Mail wirklich an die Empfänger"}.`)) return;
    void run(() => api("PUT", `${base}/sendx/settings`, { [k]: on }), () => `${what} ${on ? "eingeschaltet" : "ausgeschaltet"}.`, false);
  };

  return (
    <section className={`card setup${connected ? " connected" : " unconnected"}`} aria-label="SendX">
      <div className="setup-head">
        <div>
          <h3 className="setup-name">SendX</h3>
          <div className="muted small">DHL-Label in plentymarkets erstellen, per Resend an den Logistiker schicken</div>
        </div>
        <span className={pill.cls}>{pill.label}</span>
      </div>
      <p className="muted small">Im Reiter „SendX“ suchst du einen plenty-Auftrag per Amazon-Nummer, SendX setzt das Versandprofil, legt das Paket an, meldet den Versand an und holt Sendungsnummer und Label. Die Mail mit dem Label geht nur nach deinem Klick und nur an die Empfänger von hier. Der REST-Benutzer von plentymarkets braucht dafür Rechte für Aufträge bearbeiten, Pakete, Versand anmelden und Versandinformationen.</p>
      {error && <p className="notice bad small">{error}</p>}
      {notice && <p className="notice ok small">{notice}</p>}
      {!editing && (
        <>
          <div className="facts">
            <div className="kv"><span>Resend</span><span>{data.resendKey ? `API-Key gespeichert (verdeckt)${data.resendCheckedAt ? ` · geprüft ${fmtDate(data.resendCheckedAt)}` : ""}` : "kein API-Key"}</span></div>
            <div className="kv"><span>Absender</span><span>{data.fromAddress ? `${data.fromName ? `${data.fromName} ` : ""}<${data.fromAddress}>` : "–"}</span></div>
            <div className="kv"><span>Empfänger{data.partnerName ? ` (${data.partnerName})` : ""}</span><span>{data.recipients.join(", ") || "–"}</span></div>
            <div className="kv"><span>Betreff</span><span>{data.subjectTemplate}</span></div>
            <div className="kv"><span>Versandprofil</span><span>{data.shippingProfileName || data.shippingProfileId || "–"}</span></div>
            <div className="kv"><span>Versanddienstleister</span><span className="mono">{data.providerCode ?? "–"}</span></div>
            <div className="kv"><span>Pakettyp</span><span>{data.packageTypeName || data.packageTypeId || "–"}</span></div>
            <div className="kv"><span>Status nach dem Label</span><span>{data.statusAfter}</span></div>
          </div>
          {data.resendError && <p className="notice bad small">{data.resendError}</p>}
          {data.rightsDetail && <p className="notice bad small">{data.rightsDetail}</p>}
          {check && (
            <div className="small">
              {check.plenty.problems.map((p) => <p key={p} className="notice bad small">{p}</p>)}
              {check.plenty.ok && <p className="notice ok small">plentymarkets: {check.plenty.profiles.length} Versandprofile, {check.plenty.providers.length} Versanddienstleister, {check.plenty.packageTypes.length} Pakettypen lesbar.</p>}
              {check.resend && <p className={check.resend.ok ? "notice ok small" : "notice bad small"}>Resend: {check.resend.detail}</p>}
            </div>
          )}
          {owner && (
            <>
              <div className="row wrap">
                <label className="row"><input type="checkbox" checked={data.labelsEnabled} onChange={(e) => toggle("labelsEnabled", e.target.checked)} /> Echte Labels (Versand bei DHL bzw. GEL anmelden)</label>
                <label className="row"><input type="checkbox" checked={data.mailEnabled} onChange={(e) => toggle("mailEnabled", e.target.checked)} /> Echter Mailversand</label>
              </div>
              <div className="row wrap">
                <button className={connected ? "" : "primary"} onClick={() => void run(async () => { const r = await api<Check>("POST", `${base}/sendx/check`); setCheck(r); return r; }, () => "Geprüft (nur gelesen, nichts geändert).", false)}>Prüfen</button>
                <button onClick={startEdit}>Ändern</button>
                {data.resendKey && <button className="danger" onClick={() => { if (window.confirm("Resend-Key entfernen? Mails aus SendX gehen dann nicht mehr.")) void run(() => api("DELETE", `${base}/sendx/resend`), () => "Resend-Key entfernt.", false); }}>Resend-Key entfernen</button>}
              </div>
            </>
          )}
        </>
      )}
      {owner && editing && (
        <form className="stack" onSubmit={(e) => {
          e.preventDefault();
          void run(() => api("PUT", `${base}/sendx/settings`, { ...form, resendApiKey: form.resendApiKey.trim() || undefined, ...names }), () => "Gespeichert. Bitte einmal „Prüfen“.");
        }}>
          <label>Resend-API-Key
            <input type="password" value={form.resendApiKey} onChange={set("resendApiKey")} autoComplete="new-password" spellCheck={false} placeholder={data.resendKey ? "leer lassen = bleibt wie gespeichert" : "re_…"} />
          </label>
          <label>Absenderadresse (Domain bei Resend bestätigt)<input value={form.fromAddress} onChange={set("fromAddress")} autoComplete="off" spellCheck={false} /></label>
          <label>Absendername<input value={form.fromName} onChange={set("fromName")} autoComplete="off" /></label>
          <label>Name des Logistikers (für Knopf und Überschrift)<input value={form.partnerName} onChange={set("partnerName")} autoComplete="off" placeholder="z. B. Sperrgut" /></label>
          <label>Empfänger (fest, durch Komma getrennt, höchstens 5)<input value={form.recipients} onChange={set("recipients")} autoComplete="off" spellCheck={false} /></label>
          <label>Betreff<input value={form.subjectTemplate} onChange={set("subjectTemplate")} autoComplete="off" /></label>
          <label>Text<textarea rows={7} value={form.bodyTemplate} onChange={set("bodyTemplate")} /></label>
          <p className="muted small">Platzhalter: {SENDX_PLACEHOLDERS.map((p) => `{${p}}`).join(" ")}</p>
          <Pick label="Versandprofil (z. B. „versichertes Paket“)" value={form.shippingProfileId} options={check?.plenty.profiles ?? []} placeholder="ID aus plenty, oder erst „Prüfen“" onChange={(v, n) => { setForm({ ...form, shippingProfileId: v }); setNames({ ...names, shippingProfileName: n }); }} />
          <Pick label="Versanddienstleister (Code für die Anmeldung)" value={form.providerCode} options={check?.plenty.providers ?? []} placeholder="z. B. DHLShipping, oder erst „Prüfen“" onChange={(v) => setForm({ ...form, providerCode: v })} />
          <Pick label="Pakettyp" value={form.packageTypeId} options={check?.plenty.packageTypes ?? []} placeholder="ID aus plenty, oder erst „Prüfen“" onChange={(v, n) => { setForm({ ...form, packageTypeId: v }); setNames({ ...names, packageTypeName: n }); }} />
          <label>Auftragsstatus nach dem Label<input value={form.statusAfter} onChange={set("statusAfter")} autoComplete="off" /></label>
          <p className="muted small">Der Key wird verschlüsselt gespeichert und nicht wieder angezeigt. Echte Labels und echter Mailversand werden danach einzeln eingeschaltet.</p>
          <div className="row">
            <button type="submit" className="primary">Speichern</button>
            <button type="button" onClick={() => { setEditing(false); setForm(EMPTY_FORM); }}>Abbrechen</button>
          </div>
        </form>
      )}
      {!owner && <p className="small muted">Nur Inhaber können SendX einrichten.</p>}
    </section>
  );
}

interface GelSettings {
  defaultCarrier: "plenty" | "gel"; gelAccess: boolean; gelStatus: string; gelError: string | null; gelCheckedAt: string | null;
  gelService: string; gelExtraServices: string | null; gelInsuranceValue: string | null;
  gelSender: { name1?: string; name2?: string; street?: string; postalCode?: string; city?: string; countryCode?: string };
  gelProfileId: string | null; gelProfileName: string | null; packageTypeId: string | null;
}

const GEL_SERVICES = [
  { id: "O", name: "Express 24 (Overnight)" }, { id: "M", name: "Express bis 12 Uhr" }, { id: "2", name: "Express 48" },
  { id: "P2", name: "Palettiert 48" }, { id: "DO", name: "2-Mann (DUO)" },
];
const EMPTY_GEL = { apiKey: "", depot: "", customerNo: "", service: "O", extraServices: "", insuranceValue: "", profileId: "", name1: "", name2: "", street: "", postalCode: "", city: "", countryCode: "DE" };

/**
 * Settings card "GEL Express": API key, depot and customer number (hidden once
 * saved, changed only after "Ändern"), the pickup address printed as sender, the
 * GEL service and the default carrier in the SendX tab. "Prüfen" runs a GEL
 * calculation only, which stores nothing at GEL.
 */
export function GelSettingsCard({ base, owner }: { base: string; owner: boolean }) {
  const [data, setData] = useState<GelSettings | null>(null);
  const [editing, setEditing] = useState(false);
  const [form, setForm] = useState(EMPTY_GEL);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const load = useCallback(() => api<GelSettings>("GET", `${base}/sendx/settings`).then(setData, (e: Error) => setError(e.message)), [base]);
  useEffect(() => void load(), [load]);
  const run = async (fn: () => Promise<unknown>, ok: (r: unknown) => string, close = true) => {
    setError(null); setNotice(null);
    try {
      setNotice(ok(await fn()));
      if (close) { setEditing(false); setForm(EMPTY_GEL); }
      await load();
    } catch (e) {
      setError((e as Error).message);
    }
  };
  if (!data) return null;
  const sender = data.gelSender;
  const senderLine = [sender.name1, sender.name2, sender.street, [sender.postalCode, sender.city].filter(Boolean).join(" "), sender.countryCode].filter(Boolean).join(", ");
  const pill = !data.gelAccess ? { cls: "pill muted", label: "Nicht eingerichtet" } : data.gelStatus === "ok" ? { cls: "pill ok", label: "Eingerichtet" } : data.gelStatus === "error" ? { cls: "pill bad", label: "Fehler" } : { cls: "pill warn", label: "Noch nicht geprüft" };
  const set = (k: keyof typeof EMPTY_GEL) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => setForm({ ...form, [k]: e.target.value });
  const startEdit = () => {
    setForm({
      ...EMPTY_GEL, service: data.gelService, extraServices: data.gelExtraServices ?? "", insuranceValue: data.gelInsuranceValue ?? "", profileId: data.gelProfileId ?? "",
      name1: sender.name1 ?? "", name2: sender.name2 ?? "", street: sender.street ?? "", postalCode: sender.postalCode ?? "", city: sender.city ?? "", countryCode: sender.countryCode ?? "DE",
    });
    setEditing(true);
  };
  const service = GEL_SERVICES.find((x) => x.id === data.gelService)?.name ?? data.gelService;

  return (
    <section className={`card setup${data.gelStatus === "ok" ? " connected" : " unconnected"}`} aria-label="GEL Express">
      <div className="setup-head">
        <div>
          <h3 className="setup-name">GEL Express</h3>
          <div className="muted small">SendX: Label direkt bei GEL Express, Sendungsnummer zurück in den plenty-Auftrag</div>
        </div>
        <span className={pill.cls}>{pill.label}</span>
      </div>
      <p className="muted small">Mit GEL-Zugang legt SendX die Sendung direkt bei GEL an (GEL Import API), holt Sendungsnummer und Label, setzt sie bei GEL auf „abholbereit“ und trägt die Nummer als Paket im plenty-Auftrag ein. Gesendet wird erst nach einem Klick im Reiter SendX, und nur wenn „Echte Labels“ an ist.</p>
      {error && <p className="notice bad small">{error}</p>}
      {notice && <p className="notice ok small">{notice}</p>}
      {!editing && (
        <>
          <div className="facts">
            <div className="kv"><span>Zugang</span><span>{data.gelAccess ? `API-Key, Depot- und Kundennummer gespeichert (verdeckt)${data.gelCheckedAt ? ` · geprüft ${fmtDate(data.gelCheckedAt)}` : ""}` : "nicht hinterlegt"}</span></div>
            <div className="kv"><span>Absender auf dem Label</span><span>{senderLine || "–"}</span></div>
            <div className="kv"><span>Leistung</span><span>{service}{data.gelExtraServices ? ` · Sonderleistung ${data.gelExtraServices}` : ""}{data.gelInsuranceValue ? ` · versichert ${data.gelInsuranceValue} €` : ""}</span></div>
            <div className="kv"><span>Versandprofil in plenty</span><span>{data.gelProfileName || data.gelProfileId || "bleibt wie es ist"}</span></div>
            <div className="kv"><span>Pakettyp in plenty</span><span>{data.packageTypeId ? `ID ${data.packageTypeId} (aus der SendX-Karte)` : "fehlt: Nummer wird nicht in plenty eingetragen"}</span></div>
            <div className="kv"><span>Vorauswahl im Reiter</span><span>{data.defaultCarrier === "gel" ? "GEL Express" : "DHL über plenty"}</span></div>
          </div>
          {data.gelError && <p className="notice bad small">{data.gelError}</p>}
          {owner && (
            <div className="row wrap">
              {data.gelAccess && <button className={data.gelStatus === "ok" ? "" : "primary"} onClick={() => void run(() => api<{ ok: boolean; detail: string }>("POST", `${base}/sendx/gel/check`), (r) => `GEL: ${(r as { detail: string }).detail}`, false)}>Prüfen</button>}
              <button className={data.gelAccess ? "" : "primary"} onClick={startEdit}>{data.gelAccess ? "Ändern" : "Einrichten"}</button>
              {data.gelAccess && <button onClick={() => void run(() => api("PUT", `${base}/sendx/gel`, { defaultCarrier: data.defaultCarrier === "gel" ? "plenty" : "gel" }), () => "Vorauswahl geändert.", false)}>{data.defaultCarrier === "gel" ? "DHL vorauswählen" : "GEL vorauswählen"}</button>}
              {data.gelAccess && <button className="danger" onClick={() => { if (window.confirm("GEL-Zugang entfernen? GEL-Labels gehen dann nicht mehr.")) void run(() => api("DELETE", `${base}/sendx/gel`), () => "GEL-Zugang entfernt.", false); }}>Zugang entfernen</button>}
            </div>
          )}
        </>
      )}
      {owner && editing && (
        <form className="stack" onSubmit={(e) => {
          e.preventDefault();
          const keyChange = form.apiKey.trim() || form.depot.trim() || form.customerNo.trim();
          void run(() => api("PUT", `${base}/sendx/gel`, {
            ...(keyChange ? { apiKey: form.apiKey.trim() || undefined, depot: form.depot.trim() || undefined, customerNo: form.customerNo.trim() || undefined } : {}),
            service: form.service, extraServices: form.extraServices, insuranceValue: form.insuranceValue, profileId: form.profileId,
            sender: { name1: form.name1, name2: form.name2, street: form.street, postalCode: form.postalCode, city: form.city, countryCode: form.countryCode },
          }), () => "Gespeichert. Bitte einmal „Prüfen“.");
        }}>
          <label>GEL-API-Key<input type="password" value={form.apiKey} onChange={set("apiKey")} autoComplete="new-password" spellCheck={false} placeholder={data.gelAccess ? "leer lassen = bleibt wie gespeichert" : "von GEL bzw. dem Depot"} /></label>
          <div className="row wrap">
            <label>Depot-Nummer<input type="password" value={form.depot} onChange={set("depot")} inputMode="numeric" autoComplete="off" placeholder={data.gelAccess ? "leer = bleibt" : ""} /></label>
            <label>Kundennummer<input type="password" value={form.customerNo} onChange={set("customerNo")} inputMode="numeric" autoComplete="off" placeholder={data.gelAccess ? "leer = bleibt" : ""} /></label>
          </div>
          <p className="label">Absender auf dem Label (Abholadresse)</p>
          <label>Name<input value={form.name1} onChange={set("name1")} autoComplete="off" /></label>
          <label>Name Zeile 2<input value={form.name2} onChange={set("name2")} autoComplete="off" /></label>
          <label>Straße und Hausnummer<input value={form.street} onChange={set("street")} autoComplete="off" /></label>
          <div className="row wrap">
            <label>PLZ<input value={form.postalCode} onChange={set("postalCode")} autoComplete="off" /></label>
            <label>Ort<input value={form.city} onChange={set("city")} autoComplete="off" /></label>
            <label>Land<input value={form.countryCode} onChange={set("countryCode")} maxLength={2} autoComplete="off" placeholder="DE" /></label>
          </div>
          <label>Leistung
            <select value={form.service} onChange={set("service")}>{GEL_SERVICES.map((x) => <option key={x.id} value={x.id}>{x.name} ({x.id})</option>)}</select>
          </label>
          <label>Sonderleistungen (optional: E, T, V, U, Z)<input value={form.extraServices} onChange={set("extraServices")} autoComplete="off" /></label>
          <label>Versicherungswert in € (leer = Standard aus dem GEL-Kundenstamm)<input value={form.insuranceValue} onChange={set("insuranceValue")} inputMode="decimal" autoComplete="off" /></label>
          <label>Versandprofil-ID in plenty für GEL (optional)<input value={form.profileId} onChange={set("profileId")} inputMode="numeric" autoComplete="off" /></label>
          <p className="muted small">Key, Depot- und Kundennummer werden verschlüsselt bzw. nur auf dem Server gespeichert und nicht wieder angezeigt.</p>
          <div className="row">
            <button type="submit" className="primary">Speichern</button>
            <button type="button" onClick={() => { setEditing(false); setForm(EMPTY_GEL); }}>Abbrechen</button>
          </div>
        </form>
      )}
      {!owner && <p className="small muted">Nur Inhaber können GEL Express einrichten.</p>}
    </section>
  );
}
