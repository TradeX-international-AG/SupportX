import { useCallback, useEffect, useState } from "react";
import { api, fmtDate } from "./api.ts";
import { carrierChip, carrierLabel, type CarrierTrackingResult, type ParcelTarget } from "../../../packages/core/carrier-tracking.ts";

type Settings =
  | { configured: false; operatorKey: boolean; carriers: Array<"ups" | "gls"> }
  | { configured: true; operatorKey: boolean; carriers: Array<"ups" | "gls">; useOperatorKey: boolean; keyHint: string | null; status: string; lastCheckedAt: string | null; lastError: string | null };

const TONE: Record<string, string> = { good: "ok", warn: "warn", bad: "bad", neutral: "muted" };

/**
 * Settings card "Sendungsverfolgung": DHL, UPS and GLS, each asked directly. When the installation provides the keys, the merchant enters
 * nothing; the card only says it is on and offers a test. Without the
 * installation's DHL key (self-hosted) an own DHL key can be entered; a stored own
 * key is shown only as "••••abcd" and can be replaced after clicking "Ändern".
 */
export function DhlTrackingCard({ base, owner }: { base: string; owner: boolean }) {
  const [data, setData] = useState<Settings | null>(null);
  const [editing, setEditing] = useState(false);
  const [apiKey, setApiKey] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const load = useCallback(() => api<Settings>("GET", `${base}/dhl-tracking`).then(setData, (e: Error) => setError(e.message)), [base]);
  useEffect(() => void load(), [load]);

  const run = async (fn: () => Promise<unknown>, ok: (r: unknown) => string) => {
    setError(null); setNotice(null);
    try {
      setNotice(ok(await fn()));
      setEditing(false);
      setApiKey("");
      await load();
    } catch (e) {
      setError((e as Error).message);
    }
  };
  if (!data) return null;
  const ownKey = data.configured && !data.useOperatorKey;
  const dhlOn = data.configured ? data.status !== "error" : data.operatorKey;
  const active = dhlOn || data.carriers.length > 0;
  const failed = data.configured && data.status === "error";
  const pill = failed ? { cls: "pill bad", label: "Fehler" } : active ? { cls: "pill ok", label: "Aktiv" } : { cls: "pill muted", label: "Nicht eingerichtet" };
  const test = async () => {
    const parts: string[] = [];
    if (dhlOn || data.configured) {
      const r = await api<{ ok: boolean; detail: string }>("POST", `${base}/dhl-tracking/check`);
      parts.push(`DHL: ${r.ok ? "in Ordnung" : "fehlgeschlagen"} – ${r.detail}`);
    }
    for (const c of data.carriers) {
      const r = await api<{ ok: boolean; detail: string }>("POST", `${base}/tracking/${c}/check`);
      parts.push(`${c.toUpperCase()}: ${r.ok ? "in Ordnung" : "fehlgeschlagen"} – ${r.detail}`);
    }
    return parts.join(" · ");
  };
  return (
    <section className={`card setup${active && !failed ? " connected" : " unconnected"}`} aria-label="Sendungsverfolgung">
      <div className="setup-head">
        <div>
          <h3 className="setup-name">Sendungsverfolgung</h3>
          <div className="muted small">DHL, UPS und GLS · im Fall sehen, ob das Paket angekommen ist</div>
        </div>
        <span className={pill.cls}>{pill.label}</span>
      </div>
      <p className="muted small">SupportX fragt den Paketdienst nach dem Status der Sendungsnummern aus weclapp und der Nummern, die der Kunde schreibt (z. B. bei einer Rücksendung). Abgefragt wird beim Öffnen des Falls und per Klick, nur lesend. {active ? "Du musst dafür nichts eintragen." : ""}</p>
      {error && <p className="notice bad small">{error}</p>}
      {notice && <p className="notice ok small">{notice}</p>}
      <div className="facts">
        <div className="kv"><span>DHL</span>{ownKey ? <span>eigener API-Key <code>{data.keyHint}</code></span> : <span>{data.operatorKey ? "über SupportX" : "nicht eingerichtet"}</span>}</div>
        <div className="kv"><span>UPS</span><span>{data.carriers.includes("ups") ? "über SupportX" : "nicht eingerichtet"}</span></div>
        <div className="kv"><span>GLS</span><span>{data.carriers.includes("gls") ? "über SupportX" : "nicht eingerichtet"}</span></div>
        {data.configured && data.lastCheckedAt && <div className="kv"><span>Geprüft</span><span>{fmtDate(data.lastCheckedAt)}</span></div>}
      </div>
      {data.configured && data.lastError && <p className="notice bad small">{data.lastError}</p>}
      {owner && !editing && (
        <div className="row wrap">
          {(active || data.configured) && <button onClick={() => void run(test, (r) => r as string)}>Verbindung testen</button>}
          {ownKey && <button onClick={() => setEditing(true)}>Ändern</button>}
          {data.configured && (
            <button className="danger" onClick={() => { if (window.confirm(data.operatorKey ? "Eigenen DHL-Zugang entfernen? Danach gilt wieder der Zugang über SupportX." : "DHL-Zugang entfernen? Im Fall steht dann kein DHL-Status mehr.")) void run(() => api("DELETE", `${base}/dhl-tracking`), () => "DHL-Zugang entfernt."); }}>{data.operatorKey ? "Eigenen Zugang entfernen" : "Entfernen"}</button>
          )}
          {!data.operatorKey && !data.configured && <button className="primary" onClick={() => setEditing(true)}>Eigenen DHL-API-Key eintragen</button>}
        </div>
      )}
      {owner && editing && (
        <form className="stack" onSubmit={(e) => { e.preventDefault(); void run(() => api("PUT", `${base}/dhl-tracking`, { apiKey: apiKey.trim() }), () => "Gespeichert. Bitte einmal „Verbindung testen“."); }}>
          <label>DHL-API-Key (developer.dhl.com → Apps → „Shipment Tracking – Unified“ → „Show key“)
            <input type="password" value={apiKey} onChange={(e) => setApiKey(e.target.value)} autoComplete="off" spellCheck={false} required placeholder={data.configured && data.keyHint ? `${data.keyHint} wird ersetzt` : "API-Key, nicht das API-Secret"} />
          </label>
          <p className="muted small">Der Key wird verschlüsselt gespeichert und nie wieder angezeigt.</p>
          <div className="row">
            <button type="submit" className="primary">Speichern</button>
            <button type="button" onClick={() => { setEditing(false); setApiKey(""); }}>Abbrechen</button>
          </div>
        </form>
      )}
      {!owner && !active && <p className="small muted">Nur Inhaber können einen Zugang eintragen.</p>}
    </section>
  );
}

interface Tracking {
  connected: boolean;
  parcels: Array<{ target: ParcelTarget; result?: CarrierTrackingResult }>;
  limited?: boolean;
}

/**
 * Case card: the carrier's own status per parcel (weclapp deliveries and numbers
 * the customer wrote), asked directly at DHL, UPS or GLS. Opening
 * the case asks only for numbers without a fresh answer; "Neu abrufen" asks again.
 */
export function ParcelTrackingCard({ base, caseId, refreshKey, canEdit }: { base: string; caseId: string; refreshKey: string; canEdit: boolean }) {
  const [data, setData] = useState<Tracking | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const fetchStatus = useCallback(async (force: boolean) => {
    setBusy(true); setError(null);
    try {
      setData(await api<Tracking>("POST", `${base}/cases/${caseId}/parcel-tracking`, { force }));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }, [base, caseId]);
  useEffect(() => { void fetchStatus(false); }, [fetchStatus, refreshKey]);

  if (!data && !error) return null;
  if (data && data.parcels.length === 0) return null;
  return (
    <section className="card" aria-label="Zustellung laut Paketdienst">
      <div className="row wrap"><h3>Zustellung laut Paketdienst</h3></div>
      {error && <p className="notice bad small">{error}</p>}
      {data && !data.connected && (
        <p className="small muted">{data.parcels.length === 1 ? "Eine Sendungsnummer ist" : `${data.parcels.length} Sendungsnummern sind`} da. Ist die Sendungsverfolgung eingerichtet (Einstellungen → Anbindungen → Sendungsverfolgung), steht hier, ob das Paket angekommen ist.</p>
      )}
      {data?.connected && (
        <ul className="parcel-status">
          {data.parcels.map(({ target, result }) => {
            const chip = result ? carrierChip(result) : { label: busy ? "wird abgefragt" : "noch nicht abgefragt", tone: "neutral" };
            const when = result?.state === "found" ? (result.statusCode === "delivered" ? result.deliveredAt ?? result.statusAt : result.statusAt) : undefined;
            return (
              <li key={target.trackingNumber} className="small">
                <div className="row wrap">
                  <code>{target.trackingNumber}</code>
                  <span className={`pill ${TONE[chip.tone]}`}>{chip.label}</span>
                  {when && <span className="muted">{fmtDate(when)}</span>}
                </div>
                <div className="muted">{target.label}{result?.state === "found" ? ` · ${carrierLabel(result)}` : ""}{result?.location ? ` · ${result.location}` : ""}</div>
                {result?.state === "found" && (result.description || result.status) && <div>{result.description || result.status}</div>}
                {result?.state === "found" && result.statusCode !== "delivered" && result.estimatedDelivery && <div className="muted">Voraussichtlich laut {carrierLabel(result)}: {fmtDate(result.estimatedDelivery)}</div>}
                {result?.error && <div className="warn-text">{result.error}</div>}
                {result && result.events.length > 1 && (
                  <button className="link small" onClick={() => setOpen(open === target.trackingNumber ? null : target.trackingNumber)}>{open === target.trackingNumber ? "Verlauf ausblenden" : `Verlauf (${result.events.length})`}</button>
                )}
                {open === target.trackingNumber && result && (
                  <ol className="muted">
                    {result.events.map((e, i) => <li key={i}>{fmtDate(e.at)} · {e.description || e.status || e.statusCode}{e.location ? ` · ${e.location}` : ""}</li>)}
                  </ol>
                )}
                {result && <div className="muted">Abgefragt {fmtDate(result.fetchedAt)}</div>}
              </li>
            );
          })}
        </ul>
      )}
      {data?.limited && <p className="small warn-text">Abruflimit beim Paketdienst erreicht. Die übrigen Nummern fragt SupportX beim nächsten Öffnen ab.</p>}
      {data?.connected && canEdit && (
        <button disabled={busy} onClick={() => void fetchStatus(true)} title="Fragt den Status beim Paketdienst neu ab (nur lesend, höchstens alle 5 Minuten je Nummer).">{busy ? "Fragt ab …" : "Neu abrufen"}</button>
      )}
      <p className="muted small">Status, wie der Paketdienst ihn meldet (DHL, UPS und GLS direkt beim Paketdienst; DPD und Hermes geben den Status nur ihren Vertragskunden). „Zugestellt“ heißt: der Paketdienst hat die Zustellung gescannt.</p>
    </section>
  );
}
