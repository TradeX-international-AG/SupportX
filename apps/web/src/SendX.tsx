import { AmazonOrderCheck } from "./AmazonOrderCheck.tsx";
import { useCallback, useEffect, useState } from "react";
import { formatKg } from "../../../packages/core/sendx.ts";
import { api, ApiError, fmtDate } from "./api.ts";

interface Settings {
  resendKey: boolean; resendStatus: string; resendCheckedAt: string | null; resendError: string | null;
  fromAddress: string | null; fromName: string | null; partnerName: string | null; recipients: string[];
  subjectTemplate: string; bodyTemplate: string;
  shippingProfileId: string | null; shippingProfileName: string | null; providerCode: string | null; packageTypeId: string | null; packageTypeName: string | null;
  statusAfter: string; labelsEnabled: boolean; mailEnabled: boolean; rightsState: string; rightsDetail: string | null;
  defaultCarrier: Carrier; gelAccess: boolean; gelStatus: string; gelProfileId: string | null; gelProfileName: string | null; gelService: string;
}
type Carrier = "plenty" | "gel";
interface Shipment {
  id: string; externalOrderId: string; erpOrderId: string; state: string; step: string | null; packageNumber: string | null; hasLabel: boolean; labelSize: number | null;
  weightG: number | null; statusSet: boolean; statusError: string | null; error: string | null;
  facts: { name?: string; postalCode?: string; city?: string; country?: string; articles?: string };
  mailState: string; mailError: string | null; mailSentAt: string | null; mailRecipients: string[] | null; createdBy: string | null; createdAt: string;
  carrier: Carrier; gelReleased: boolean; gelReleaseError: string | null; writebackError: string | null;
}
interface Overview { settings: Settings; erp: { provider: string | null; status: string | null; lastError: string | null }; missing: { label: string[]; gel: string[]; mail: string[] }; recent: Shipment[] }
interface Address { name1: string; name2?: string; street: string; houseNumber?: string; addressExtra?: string; postalCode: string; city: string; countryCode: string }
interface Order {
  orderId: string; externalOrderId?: string; status?: string; salesChannelName?: string; shippingProfileId?: string; address: Address | null;
  lines: Array<{ title: string; quantity: number; weightG?: number }>; weightG?: number;
}
type Found =
  | { status: "unique"; found: { order: Order; registration: { registered: boolean; status?: string; provider?: string } | null; registrationError?: string; shipments: Shipment[] } }
  | { status: "ambiguous"; candidates: Array<{ orderId: string; status?: string; name?: string }> }
  | { status: "missing" };
interface Preview { from: string | null; to: string[]; subject: string; text: string; attachment: { name: string; size: number } | null; blockers: string[]; state: string }

const STATE: Record<string, { label: string; cls: string }> = {
  reserved: { label: "Läuft", cls: "pill" }, profile_set: { label: "Läuft", cls: "pill" }, package_created: { label: "Läuft", cls: "pill" },
  registered: { label: "Angemeldet, Label fehlt", cls: "pill warn" }, done: { label: "Erstellt", cls: "pill ok" },
  uncertain: { label: "Unklar", cls: "pill warn" }, failed: { label: "Fehler", cls: "pill bad" }, dismissed: { label: "Geprüft", cls: "pill muted" },
};
const MAIL: Record<string, string> = { none: "nicht gesendet", sending: "wird gesendet", sent: "Mail gesendet", uncertain: "Mail unklar", failed: "Mail fehlgeschlagen" };

const CARRIER: Record<Carrier, string> = { plenty: "DHL über plenty", gel: "GEL Express" };
const GEL_SERVICE: Record<string, string> = { O: "Express 24", M: "Express bis 12 Uhr", "2": "Express 48", P2: "Palettiert 48", DO: "2-Mann" };

const kb = (n: number | null | undefined) => (n ? `${Math.max(1, Math.round(n / 1024))} KB` : "");

function Step({ n, title, pill, active, children }: { n: number; title: string; pill?: { label: string; cls: string } | null; active?: boolean; children: React.ReactNode }) {
  return (
    <section className={`card sendx-step${active ? " active" : ""}`}>
      <div className="sendx-step-head">
        <span className={active ? "sendx-n open" : "sendx-n"}>{n}</span>
        <h3>{title}</h3>
        <span className="spacer" />
        {pill && <span className={pill.cls}>{pill.label}</span>}
      </div>
      {children}
    </section>
  );
}

/**
 * SendX (#609F): find a plentymarkets order by its marketplace number, make the DHL
 * label in plenty, then send it to the logistics partner. Every step is a click; the
 * server refuses anything the settings do not allow.
 */
export function SendX({ workspaceId, role }: { workspaceId: string; role: "owner" | "agent" | "viewer" }) {
  const base = `/api/w/${workspaceId}`;
  const canAct = role !== "viewer";
  const [overview, setOverview] = useState<Overview | null>(null);
  const [query, setQuery] = useState("");
  const [found, setFound] = useState<Found | null>(null);
  const [weight, setWeight] = useState("");
  const [shipment, setShipment] = useState<Shipment | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [editText, setEditText] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [exists, setExists] = useState<string | null>(null);
  const [carrier, setCarrier] = useState<Carrier | null>(null);

  const loadOverview = useCallback(() => api<Overview>("GET", `${base}/sendx`).then(setOverview, (e: Error) => setError(e.message)), [base]);
  useEffect(() => { setFound(null); setShipment(null); setPreview(null); void loadOverview(); }, [loadOverview]);
  useEffect(() => {
    setPreview(null);
    setEditText(null);
    if (shipment?.state === "done") api<Preview>("GET", `${base}/sendx/shipments/${shipment.id}/mail`).then(setPreview, (e: Error) => setError(e.message));
  }, [base, shipment?.id, shipment?.state, shipment?.mailState]);

  const run = async (name: string, fn: () => Promise<void>) => {
    setBusy(name); setError(null); setExists(null);
    try { await fn(); } catch (e) {
      if (e instanceof ApiError && e.code === "LABEL_EXISTS") setExists(e.message);
      else setError((e as Error).message);
    } finally { setBusy(null); void loadOverview(); }
  };

  const search = (erpOrderId?: string, number = query) => run("find", async () => {
    setShipment(null); setFound(null);
    const r = await api<Found>("POST", `${base}/sendx/find`, { externalOrderId: number.trim(), ...(erpOrderId ? { erpOrderId } : {}) });
    setFound(r);
    if (r.status === "unique") {
      setWeight(r.found.order.weightG ? String(r.found.order.weightG / 1000).replace(".", ",") : "");
      setShipment(r.found.shipments[0] ?? null);
    }
  });
  const createLabel = (again = false) => run("label", async () => {
    if (found?.status !== "unique") return;
    const o = found.found.order;
    setShipment(await api<Shipment>("POST", `${base}/sendx/labels`, { externalOrderId: o.externalOrderId ?? query.trim(), erpOrderId: o.orderId, weightKg: weight, again, carrier: chosen }));
  });
  const reconcile = (notRegistered = false) => shipment && run("reconcile", async () => setShipment(await api<Shipment>("POST", `${base}/sendx/shipments/${shipment.id}/reconcile`, { notRegistered })));
  const reloadShipment = async (id: string) => {
    const list = await api<Overview>("GET", `${base}/sendx`);
    setOverview(list);
    const fresh = list.recent.find((s) => s.id === id);
    if (fresh) setShipment(fresh);
  };
  const partner = overview?.settings.partnerName || "Logistik";
  const sendMail = () => shipment && preview && run("mail", async () => {
    if (!window.confirm(`Mail jetzt senden?\n\nAn: ${preview.to.join(", ")}\nBetreff: ${preview.subject}\nAnhang: ${preview.attachment?.name ?? "–"}`)) return;
    const r = await api<{ state: string; error?: string }>("POST", `${base}/sendx/shipments/${shipment.id}/mail`, { confirm: true, ...(editText !== null ? { text: editText } : {}) });
    if (r.state !== "sent") setError(r.state === "uncertain" ? `Keine klare Antwort von Resend (${r.error ?? ""}). Bitte „Versand prüfen“ klicken, nicht neu senden.` : `Nicht gesendet: ${r.error ?? ""}`);
    await reloadShipment(shipment.id);
  });
  const resolveMail = (action: "check" | "was_sent" | "was_not_sent") => shipment && run("mail", async () => {
    await api("POST", `${base}/sendx/shipments/${shipment.id}/mail/resolve`, { action });
    await reloadShipment(shipment.id);
  });

  if (!overview) return <div className="settings-scroll"><div className="settings"><p className="muted">{error ?? "Lädt …"}</p></div></div>;
  const s = overview.settings;
  // The carrier of the shown shipment wins; else the person's choice, else the default.
  const chosen: Carrier = carrier ?? s.defaultCarrier;
  const via: Carrier = shipment?.carrier ?? chosen;
  const gel = via === "gel";
  const missing = chosen === "gel" ? overview.missing.gel : overview.missing.label;
  const where = gel ? "bei GEL" : "in plenty";
  const order = found?.status === "unique" ? found.found.order : null;
  const registration = found?.status === "unique" ? found.found.registration : null;
  const profileName = gel
    ? s.gelProfileName || (s.gelProfileId ? `Profil ${s.gelProfileId}` : "bleibt wie es ist")
    : s.shippingProfileName || (s.shippingProfileId ? `Profil ${s.shippingProfileId}` : "nicht eingestellt");
  const labelDone = shipment?.state === "done";
  const mailPill = !shipment ? null : shipment.mailState === "sent" ? { label: `GESENDET ${fmtDate(shipment.mailSentAt)}`, cls: "pill ok" } : shipment.mailState === "uncertain" || shipment.mailState === "sending" ? { label: "UNKLAR", cls: "pill warn" } : labelDone ? { label: "WARTET AUF DICH", cls: "pill warn" } : null;

  return (
    <div className="settings-scroll">
      <div className="sendx">
        <div className="sendx-main">
          <div>
            <h2 className="sendx-title">SendX</h2>
            <p className="muted">Versandlabel für einen plenty-Auftrag erstellen (DHL über plentymarkets oder GEL Express direkt) und an {partner} schicken.</p>
          </div>
          {error && <p className="notice bad" role="alert">{error}</p>}

          <Step n={1} title="Auftrag suchen" active={!order} pill={found?.status === "unique" ? { label: "GEFUNDEN", cls: "pill ok" } : found?.status === "missing" ? { label: "NICHT GEFUNDEN", cls: "pill bad" } : found?.status === "ambiguous" ? { label: "MEHRERE TREFFER", cls: "pill warn" } : null}>
            <form className="row sendx-search" onSubmit={(e) => { e.preventDefault(); void search(); }}>
              <label className="grow">Amazon-Bestellnummer
                <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="z. B. 302-4417785-6630712" spellCheck={false} autoComplete="off" />
              </label>
              <button type="submit" disabled={!canAct || !query.trim() || busy !== null}>{busy === "find" ? "Sucht …" : "Suchen"}</button>
            </form>
            {!canAct && <p className="muted small">Mit der Rolle „Nur lesen“ kannst du hier nur die letzten Sendungen ansehen.</p>}
            {found?.status === "missing" && <p className="notice warn small">Kein plenty-Auftrag mit dieser Bestellnummer (geprüft wird die externe Auftragsnummer, Eigenschaft Typ 7).</p>}
            {found?.status === "ambiguous" && (
              <div className="stack">
                <p className="notice warn small">Mehrere plenty-Aufträge tragen diese Nummer. Bitte den richtigen wählen:</p>
                {found.candidates.map((c) => <button key={c.orderId} onClick={() => void search(c.orderId)}>{c.orderId} · {c.name ?? "ohne Name"} · {c.status ?? ""}</button>)}
              </div>
            )}
            {order && (
              <div className="sendx-order">
                <div>
                  <p className="label">Plenty-Auftrag</p>
                  <p><strong>{order.orderId}</strong>{order.salesChannelName ? ` · ${order.salesChannelName}` : ""}{order.status ? ` · Status ${order.status}` : ""}</p>
                  <p className="muted">Versandprofil heute: {order.shippingProfileId ? (order.shippingProfileId === s.shippingProfileId ? profileName : `ID ${order.shippingProfileId}`) : "keins"}</p>
                  <AmazonOrderCheck key={`${base}:${order.externalOrderId}`} base={base} orderId={order.externalOrderId} />
                  <p className="label">Lieferadresse</p>
                  {order.address ? (
                    <p>{order.address.name1}{order.address.name2 ? <><br />{order.address.name2}</> : null}<br />{order.address.street} {order.address.houseNumber ?? ""}{order.address.addressExtra ? <><br />{order.address.addressExtra}</> : null}<br />{order.address.postalCode} {order.address.city} · {order.address.countryCode}</p>
                  ) : <p className="notice warn small">Im Auftrag steht keine Lieferadresse.</p>}
                </div>
                <div>
                  <p className="label">Artikel</p>
                  <table><tbody>{order.lines.map((l, i) => <tr key={i}><td>{l.quantity} ×</td><td>{l.title}</td><td className="num">{l.weightG ? formatKg(l.weightG * l.quantity) : "–"}</td></tr>)}</tbody></table>
                  <p className="label">Neues Versandprofil</p>
                  {(s.gelAccess || chosen === "gel") && (
                    <label>Versandweg
                      <select value={chosen} onChange={(e) => setCarrier(e.target.value as Carrier)} disabled={!canAct || busy !== null}>
                        <option value="plenty">{CARRIER.plenty}</option>
                        <option value="gel">{CARRIER.gel}</option>
                      </select>
                    </label>
                  )}
                  <p><strong>{profileName}</strong> <span className="muted">{gel && !s.gelProfileId ? "(Versandprofil in plenty)" : "(wird beim Label gesetzt)"}</span></p>
                  <label>Paketgewicht in kg
                    <input value={weight} onChange={(e) => setWeight(e.target.value)} inputMode="decimal" placeholder="z. B. 17,0" disabled={!canAct} />
                  </label>
                  {!order.weightG && <p className="muted small">Gewicht nicht aus den Artikeldaten lesbar, bitte eintragen.</p>}
                  {gel && <p className="muted small">GEL rechnet in ganzen kg (aufgerundet).</p>}
                  {!gel && registration?.registered && <p className="notice warn small">In plenty schon beim Versanddienstleister angemeldet{registration.provider ? ` (${registration.provider})` : ""}. SendX meldet nicht noch einmal an, sondern holt nur das Label.</p>}
                  {found?.status === "unique" && found.found.registrationError && <p className="notice bad small">{found.found.registrationError}</p>}
                </div>
              </div>
            )}
          </Step>

          <Step n={2} title="Label erstellen" active={!!order && !labelDone} pill={shipment ? { label: `${(STATE[shipment.state]?.label ?? shipment.state).toUpperCase()} ${new Date(shipment.createdAt).toLocaleTimeString("de-DE", { hour: "2-digit", minute: "2-digit" })}`, cls: STATE[shipment.state]?.cls ?? "pill" } : null}>
            {!order && !shipment && <p className="muted small">Erst den Auftrag suchen.</p>}
            {order && missing.length > 0 && <p className="notice warn small">Noch nicht bereit: {missing.join(" ")}</p>}
            {shipment && (
              <div className="sendx-label">
                <div className="sendx-label-preview mono">
                  <div><strong>{gel ? "GEL EXPRESS" : "DHL PAKET"}</strong> · {gel ? GEL_SERVICE[s.gelService] ?? s.gelService : profileName}</div>
                  <div>An: {[shipment.facts.name, [shipment.facts.postalCode, shipment.facts.city].filter(Boolean).join(" ")].filter(Boolean).join(", ") || "–"}</div>
                  <div className="sendx-barcode" aria-hidden="true" />
                  <div>{shipment.packageNumber ?? "Sendungsnummer folgt"}</div>
                  <div>{formatKg(shipment.weightG)} · Ref. {shipment.erpOrderId}</div>
                </div>
                <div className="stack">
                  <p className="label">Sendungsnummer</p>
                  <p className="mono">{shipment.packageNumber ?? "–"}</p>
                  <p className="label">{gel ? "Bei GEL und in plenty" : "In plenty"}</p>
                  <p>{shipment.state === "done"
                    ? gel
                      ? `Sendung bei GEL ${shipment.gelReleased ? "abholbereit" : "angelegt"}${shipment.writebackError ? "" : ", Sendungsnummer im plenty-Auftrag"}${shipment.statusSet ? `, Status ${s.statusAfter}` : ""}`
                      : `Paket angelegt, Versand angemeldet${shipment.statusSet ? `, Status ${s.statusAfter}` : ""}`
                    : shipment.state === "registered" ? "Versand angemeldet, Label fehlt noch" : shipment.state === "uncertain" ? "Unklar, bitte prüfen" : shipment.state === "failed" ? (gel ? "Nicht angelegt" : "Nicht angemeldet") : "Läuft …"}</p>
                  {shipment.gelReleaseError && !shipment.gelReleased && <p className="notice warn small">{shipment.gelReleaseError}</p>}
                  {shipment.writebackError && <p className="notice warn small">{shipment.writebackError}</p>}
                  {shipment.statusError && <p className="notice warn small">{shipment.statusError}</p>}
                  {shipment.error && shipment.state !== "done" && <p className={shipment.state === "failed" ? "notice bad small" : "notice warn small"}>{shipment.error}</p>}
                  <div className="row wrap">
                    {shipment.hasLabel && <a className="button" href={`${base}/sendx/shipments/${shipment.id}/label.pdf`}>Label als PDF</a>}
                    {canAct && (shipment.state === "uncertain" || shipment.state === "registered") && <button className="primary" disabled={busy !== null} onClick={() => void reconcile()}>{busy === "reconcile" ? "Prüft …" : gel ? "Bei GEL prüfen" : "In plenty prüfen"}</button>}
                    {canAct && gel && shipment.state === "done" && !shipment.gelReleased && <button className="primary" disabled={busy !== null} onClick={() => void reconcile()}>{busy === "reconcile" ? "Setzt …" : "Bei GEL abholbereit setzen"}</button>}
                    {canAct && shipment.state === "uncertain" && (gel
                      ? <button disabled={busy !== null} onClick={() => { if (window.confirm("Hast du in GELISA nachgesehen und dort gibt es zu diesem Auftrag KEINE Sendung? Dann gibt SendX den Auftrag für ein neues Label frei.")) void reconcile(true); }}>In GELISA geprüft: nicht angelegt</button>
                      : <button disabled={busy !== null} onClick={() => { if (window.confirm("Hast du in plentymarkets nachgesehen und der Auftrag ist dort NICHT beim Versanddienstleister angemeldet? Dann gibt SendX den Auftrag für ein neues Label frei.")) void reconcile(true); }}>In plenty geprüft: nicht angemeldet</button>)}
                  </div>
                </div>
              </div>
            )}
            {exists && (
              <div className="notice warn small">
                {exists}
                <div className="row"><button disabled={busy !== null} onClick={() => { if (window.confirm("Wirklich ein weiteres Label für diesen Auftrag? Ist der Auftrag in plenty schon angemeldet, holt SendX nur das vorhandene Label.")) void createLabel(true); }}>Trotzdem weiteres Label</button></div>
              </div>
            )}
            {order && canAct && (!shipment || shipment.state === "failed" || shipment.state === "dismissed") && (
              <div className="row"><button className="primary" disabled={busy !== null || missing.length > 0 || !weight.trim()} onClick={() => void createLabel()}>{busy === "label" ? "Erstellt …" : chosen === "gel" ? "GEL-Label erstellen" : "Label erstellen"}</button></div>
            )}
            <p className="muted small">Ein zweites Label für diesen Auftrag braucht eine extra Bestätigung. Bei Zeitüberschreitung: „vielleicht erstellt, {where} prüfen“, kein neuer Versuch.</p>
          </Step>

          <Step n={3} title={`Mail an ${partner}`} active={labelDone && shipment?.mailState !== "sent"} pill={mailPill}>
            {!labelDone && <p className="muted small">Erst das Label erstellen.</p>}
            {labelDone && preview && (
              <>
                <div className="inset sendx-mail">
                  <div className="kv"><span className="label">Von</span><span>{preview.from ?? "–"}</span></div>
                  <div className="kv"><span className="label">An</span><span>{preview.to.join(", ") || "–"}</span></div>
                  <div className="kv"><span className="label">Betreff</span><strong>{preview.subject}</strong></div>
                  {editText !== null ? (
                    <textarea rows={8} value={editText} onChange={(e) => setEditText(e.target.value)} />
                  ) : <p className="sendx-text">{preview.text}</p>}
                  {preview.attachment && <span className="file-chip mono">PDF · {preview.attachment.name} · {kb(preview.attachment.size)}</span>}
                </div>
                {preview.blockers.length > 0 && shipment?.mailState !== "sent" && <p className="notice warn small">{preview.blockers.join(" ")}</p>}
                {shipment?.mailError && shipment.mailState !== "sent" && <p className="notice bad small">{shipment.mailError}</p>}
                {canAct && shipment && (shipment.mailState === "none" || shipment.mailState === "failed") && (
                  <div className="row wrap">
                    <button className="primary" disabled={busy !== null || preview.blockers.length > 0} onClick={() => void sendMail()}>{busy === "mail" ? "Sendet …" : `An ${partner} senden`}</button>
                    {editText === null ? <button onClick={() => setEditText(preview.text)}>Text ändern</button> : <button onClick={() => setEditText(null)}>Text zurücksetzen</button>}
                    <span className="muted small">Geht erst nach deinem Klick raus. Versand über Resend.</span>
                  </div>
                )}
                {canAct && shipment && (shipment.mailState === "uncertain" || shipment.mailState === "sending") && (
                  <div className="row wrap">
                    <button className="primary" disabled={busy !== null} onClick={() => void resolveMail("check")}>Versand prüfen</button>
                    <button disabled={busy !== null} onClick={() => void resolveMail("was_sent")}>Laut Resend-Log gesendet</button>
                    <button disabled={busy !== null} onClick={() => void resolveMail("was_not_sent")}>Laut Resend-Log nicht gesendet</button>
                  </div>
                )}
                {shipment?.mailState === "sent" && <p className="done-line">Gesendet {fmtDate(shipment.mailSentAt)} an {(shipment.mailRecipients ?? []).join(", ")}.</p>}
              </>
            )}
          </Step>
        </div>

        <aside className="sendx-side">
          <section className="card">
            <p className="label">Letzte Sendungen</p>
            {overview.recent.length === 0 && <p className="muted small">Noch keine.</p>}
            <ul className="sendx-recent">
              {overview.recent.map((r) => (
                <li key={r.id}>
                  <button className="link" onClick={() => { setQuery(r.externalOrderId); void search(r.erpOrderId, r.externalOrderId); }} disabled={!canAct || busy !== null}>
                    <strong>{r.erpOrderId}</strong> · {r.facts.articles ?? r.externalOrderId}
                  </button>
                  <AmazonOrderCheck key={`${base}:${r.externalOrderId}`} base={base} orderId={r.externalOrderId} />
                  <div className="muted small">{r.carrier === "gel" ? "GEL · " : ""}{STATE[r.state]?.label ?? r.state}{r.state === "done" ? ` · ${MAIL[r.mailState] ?? r.mailState}` : ""} · {fmtDate(r.createdAt)}</div>
                </li>
              ))}
            </ul>
          </section>
          <section className="card">
            <p className="label">Voraussetzungen</p>
            <div className="kv"><span>plentymarkets</span><span className={overview.erp.provider === "plentymarkets" ? (overview.erp.status === "error" ? "pill bad" : "pill ok") : "pill bad"}>{overview.erp.provider === "plentymarkets" ? (overview.erp.status === "error" ? "Fehler" : "Verbunden") : "Fehlt"}</span></div>
            <div className="kv"><span>Rechte: Versand anmelden</span><span className={s.rightsState === "ok" ? "pill ok" : s.rightsState === "missing" ? "pill bad" : "pill warn"}>{s.rightsState === "ok" ? "In Ordnung" : s.rightsState === "missing" ? "Fehlt" : s.rightsState === "read_ok" ? "Lesen ok" : "Ungeprüft"}</span></div>
            <div className="kv"><span>Resend{s.fromAddress ? ` ${s.fromAddress.split("@")[1]}` : ""}</span><span className={s.resendStatus === "ok" ? "pill ok" : s.resendStatus === "error" ? "pill bad" : s.resendKey ? "pill warn" : "pill bad"}>{s.resendStatus === "ok" ? "Verbunden" : s.resendStatus === "error" ? "Fehler" : s.resendKey ? "Ungeprüft" : "Fehlt"}</span></div>
            {(s.gelAccess || s.defaultCarrier === "gel") && <div className="kv"><span>GEL Express</span><span className={s.gelStatus === "ok" ? "pill ok" : s.gelStatus === "error" ? "pill bad" : s.gelAccess ? "pill warn" : "pill bad"}>{s.gelStatus === "ok" ? "Verbunden" : s.gelStatus === "error" ? "Fehler" : s.gelAccess ? "Ungeprüft" : "Fehlt"}</span></div>}
            <div className="kv"><span>Echte Labels</span><span className={s.labelsEnabled ? "pill ok" : "pill muted"}>{s.labelsEnabled ? "An" : "Aus"}</span></div>
            <div className="kv"><span>Mailversand</span><span className={s.mailEnabled ? "pill ok" : "pill muted"}>{s.mailEnabled ? "An" : "Aus"}</span></div>
            {s.rightsDetail && <p className="notice bad small">{s.rightsDetail}</p>}
            <p className="muted small">Einstellen unter Einstellungen → Anbindungen → SendX.</p>
          </section>
        </aside>
      </div>
    </div>
  );
}
