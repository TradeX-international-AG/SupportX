import { useCallback, useEffect, useState } from "react";
import { api, fmtDate } from "./api.ts";
import { AMAZON_MARKETPLACES, AMAZON_REGION_LABEL, type AmazonRegion } from "../../../packages/core/amazon-marketplaces.ts";

interface Account {
  id: string; label: string | null; name: string; viaOperatorApp: boolean; region: AmazonRegion; sellerIdHint: string; clientIdHint: string | null;
  marketplaceIds: string[]; status: string; lastCheckedAt: string | null; lastError: string | null; refundsEnabled: boolean;
}
interface Settings { operatorApp: boolean; accounts: Account[] }

/** What a form starts from: an account being changed, or null for a new one. */
type Current = Pick<Account, "label" | "region" | "marketplaceIds" | "sellerIdHint" | "clientIdHint"> | null;

/**
 * Settings card for the Amazon Selling Partner API access, one entry per seller
 * account (some merchants sell through two or three accounts). Stored values are
 * shown masked only; they can be changed after clicking "Ändern".
 */
export function AmazonListingsCard({ base, owner }: { base: string; owner: boolean }) {
  const [data, setData] = useState<Settings | null>(null);
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const load = useCallback(() => api<Settings>("GET", `${base}/amazon-listings`).then(setData, (e: Error) => setError(e.message)), [base]);
  useEffect(() => void load(), [load]);

  /** Runs a change; returns true when it worked, so the caller can close its form. */
  const run = async (fn: () => Promise<unknown>, ok: (r: unknown) => string): Promise<boolean> => {
    setError(null); setNotice(null);
    try {
      setNotice(ok(await fn()));
      await load();
      return true;
    } catch (e) {
      setError((e as Error).message);
      return false;
    }
  };
  if (!data) return null;
  const signIn = (body: { region: AmazonRegion; marketplaceIds: string[]; label?: string }) => {
    setError(null); setNotice(null);
    api<{ url: string }>("POST", `${base}/amazon-listings/authorize`, body).then((r) => { window.location.href = r.url; }, (e: Error) => setError(e.message));
  };
  const accounts = data.accounts;
  const allOk = accounts.length > 0 && accounts.every((a) => a.status === "ok");
  const pill = accounts.length === 0 ? { cls: "pill muted", label: "Nicht eingerichtet" }
    : accounts.some((a) => a.status === "error") ? { cls: "pill bad", label: "Fehler" }
    : allOk ? { cls: "pill ok", label: accounts.length === 1 ? "Angebunden" : `${accounts.length} Konten angebunden` }
    : { cls: "pill warn", label: "Noch nicht getestet" };
  const showAdd = owner && (accounts.length === 0 || adding);
  return (
    <section className={`card setup${allOk ? " connected" : ""}`} aria-label="Amazon-Konten">
      <div className="setup-head">
        <div>
          <h3 className="setup-name">Amazon-Konten</h3>
          <div className="muted small">Selling Partner API · Angebot deaktivieren und Geld zurück aus dem Fall</div>
        </div>
        <span className={pill.cls}>{pill.label}</span>
      </div>
      <p className="muted small">Hat ein Kunde recht, weil das Amazon-Angebot falsch ist, kann man es im Fall mit einem Klick und einer Bestätigung deaktivieren. Nie automatisch. Mehrere Verkäuferkonten lassen sich nebeneinander verbinden. {data.operatorApp ? "Dafür meldet sich der Verkäufer je Konto einmal bei Amazon an und erlaubt SupportX den Zugriff." : "Die SP-API-App braucht die Rolle „Product Listing“; der Verkäufer autorisiert sie je Konto einmal in Seller Central und erhält dabei den Refresh-Token."}</p>
      {error && <p className="notice bad small">{error}</p>}
      {notice && <p className="notice ok small">{notice}</p>}
      {accounts.map((a) => (
        <AccountBlock key={a.id} base={base} account={a} owner={owner} operatorApp={data.operatorApp} several={accounts.length > 1} run={run} signIn={signIn} />
      ))}
      {showAdd && (
        <div className="stack">
          {accounts.length > 0 && <h4>Weiteres Amazon-Konto verbinden</h4>}
          {data.operatorApp
            ? <AmazonSignIn current={null} askName={accounts.length > 0} onSubmit={signIn} onCancel={accounts.length > 0 ? () => setAdding(false) : undefined} />
            : <AmazonForm current={null} askName={accounts.length > 0} onCancel={accounts.length > 0 ? () => setAdding(false) : undefined}
                onSubmit={(body) => void run(() => api("PUT", `${base}/amazon-listings`, body), () => "Gespeichert. Bitte einmal „Verbindung testen“.").then((ok) => ok && setAdding(false))} />}
        </div>
      )}
      {owner && accounts.length > 0 && !adding && (
        <div className="row"><button onClick={() => setAdding(true)}>Weiteres Amazon-Konto verbinden</button></div>
      )}
      {!owner && accounts.length === 0 && <p className="small muted">Nur Inhaber können den Zugang eintragen.</p>}
    </section>
  );
}

function AccountBlock({ base, account: a, owner, operatorApp, several, run, signIn }: {
  base: string; account: Account; owner: boolean; operatorApp: boolean; several: boolean;
  run: (fn: () => Promise<unknown>, ok: (r: unknown) => string) => Promise<boolean>;
  signIn: (body: { region: AmazonRegion; marketplaceIds: string[]; label?: string }) => void;
}) {
  const [mode, setMode] = useState<"view" | "edit" | "signin" | "rename">("view");
  const [name, setName] = useState(a.label ?? "");
  const url = `${base}/amazon-listings/${a.id}`;
  const connected = a.status === "ok";
  const pill = a.status === "error" ? { cls: "pill bad", label: "Fehler" } : connected ? { cls: "pill ok", label: "Angebunden" } : { cls: "pill warn", label: "Noch nicht getestet" };
  return (
    <div className={several ? "stack amazon-account" : "stack"}>
      {several && (
        <div className="row wrap">
          <strong>{a.name}</strong>
          <span className={pill.cls}>{pill.label}</span>
        </div>
      )}
      {mode === "view" && (
        <>
          <div className="facts">
            {!several && a.label && <div className="kv"><span>Name</span><span>{a.label}</span></div>}
            <div className="kv"><span>Region</span><span>{AMAZON_REGION_LABEL[a.region]}</span></div>
            <div className="kv"><span>Marktplätze</span><span>{a.marketplaceIds.map((id) => AMAZON_MARKETPLACES.find((m) => m.id === id)?.label ?? id).join(", ")}</span></div>
            <div className="kv"><span>Verkäufer-ID</span><code>{a.sellerIdHint}</code></div>
            {a.viaOperatorApp ? (
              <div className="kv"><span>Zugang</span><span>Anmeldung bei Amazon, Refresh-Token hinterlegt</span></div>
            ) : (
              <>
                <div className="kv"><span>LWA Client-ID</span><code>{a.clientIdHint}</code></div>
                <div className="kv"><span>Client-Secret, Refresh-Token</span><span>hinterlegt</span></div>
              </>
            )}
            {a.lastCheckedAt && <div className="kv"><span>Geprüft</span><span>{fmtDate(a.lastCheckedAt)}</span></div>}
          </div>
          {a.lastError && <p className="notice bad small">{a.lastError}</p>}
          <div className="stack">
            <label className="row small">
              <input type="checkbox" checked={a.refundsEnabled} disabled={!owner}
                onChange={(e) => {
                  const on = e.target.checked;
                  if (on && !window.confirm(`Erstattungen aus dem Fall für ${several ? `das Konto „${a.name}“` : "dieses Konto"} freischalten? Dann kann jede Person mit Bearbeiten-Recht im Fall eine Erstattung bei Amazon auslösen, immer mit Bestätigung und nie mehr als bezahlt.`)) return;
                  void run(() => api("PUT", `${url}/refunds`, { enabled: on }), () => (on ? "Erstattungen freigeschaltet. Bitte einmal „Verbindung testen“: SupportX prüft dabei, ob Bestellungen lesbar sind." : "Erstattungen aus dem Fall ausgeschaltet."));
                }} />
              Erstattungen aus dem Fall erlauben
            </label>
            <span className="muted small">{a.viaOperatorApp
              ? "Gibt dem Kunden bei Amazon Geld zurück (Erstattung über die Bestellung). Braucht die Rolle „Inventory and Order Tracking“ der App; kam sie später dazu, einmal „Neu anmelden“."
              : "Gibt dem Kunden bei Amazon Geld zurück (Erstattung über die Bestellung). Braucht zusätzlich die Rolle „Inventory and Order Tracking“ in der SP-API-App; nach dem Hinzufügen der Rolle muss der Verkäufer die App neu autorisieren und den neuen Refresh-Token hier unter „Ändern“ eintragen."}</span>
          </div>
          {owner && (
            <div className="row wrap">
              <button className={connected ? "" : "primary"} onClick={() => void run(() => api("POST", `${url}/check`), (r) => { const x = r as { ok: boolean; detail: string }; return `${several ? `${a.name}: ` : ""}${x.ok ? "Verbindung in Ordnung" : "Prüfung fehlgeschlagen"}: ${x.detail}`; })}>Verbindung testen</button>
              {operatorApp && <button onClick={() => setMode("signin")}>Neu anmelden</button>}
              {a.viaOperatorApp && <button onClick={() => { setName(a.label ?? ""); setMode("rename"); }}>Umbenennen</button>}
              {!a.viaOperatorApp && <button onClick={() => setMode("edit")}>Ändern</button>}
              <button className="danger" onClick={() => { if (window.confirm(`Amazon-Konto „${a.name}“ entfernen? Angebote dieses Kontos lassen sich dann nicht mehr aus dem Fall deaktivieren. Bei Amazon ändert sich nichts.`)) void run(() => api("DELETE", url), () => "Amazon-Konto entfernt."); }}>Entfernen</button>
            </div>
          )}
        </>
      )}
      {owner && mode === "signin" && (
        <AmazonSignIn current={a} askName onSubmit={signIn} onCancel={() => setMode("view")} />
      )}
      {owner && mode === "edit" && (
        <AmazonForm current={a} askName onCancel={() => setMode("view")}
          onSubmit={(body) => void run(() => api("PUT", `${base}/amazon-listings`, { ...body, accountId: a.id }), () => "Gespeichert. Bitte einmal „Verbindung testen“.").then((ok) => ok && setMode("view"))} />
      )}
      {owner && mode === "rename" && (
        <form className="row wrap" onSubmit={(e) => { e.preventDefault(); void run(() => api("PUT", `${url}/label`, { label: name }), () => "Name gespeichert.").then((ok) => ok && setMode("view")); }}>
          <label>Name des Kontos
            <input value={name} onChange={(e) => setName(e.target.value)} maxLength={60} placeholder="z. B. Auwald Bio" />
          </label>
          <button type="submit" className="primary">Speichern</button>
          <button type="button" onClick={() => setMode("view")}>Abbrechen</button>
        </form>
      )}
    </div>
  );
}

/** Region and marketplaces, then off to Seller Central with the installation's own app. */
function AmazonSignIn({ current, askName, onSubmit, onCancel }: {
  current: Current; askName?: boolean; onSubmit: (body: { region: AmazonRegion; marketplaceIds: string[]; label?: string }) => void; onCancel?: () => void;
}) {
  const [label, setLabel] = useState(current?.label ?? "");
  const [region, setRegion] = useState<AmazonRegion>(current?.region ?? "eu");
  const [markets, setMarkets] = useState<string[]>(current?.marketplaceIds ?? ["A1PA6795UKMFR9"]);
  const inRegion = AMAZON_MARKETPLACES.filter((m) => m.region === region);
  const chosen = markets.filter((m) => inRegion.some((x) => x.id === m));
  const toggle = (id: string) => setMarkets((ms) => (ms.includes(id) ? ms.filter((x) => x !== id) : [...ms, id]));
  return (
    <form className="stack" onSubmit={(e) => { e.preventDefault(); onSubmit({ region, marketplaceIds: chosen, label: askName ? label.trim() || undefined : undefined }); }}>
      {askName && <NameField value={label} onChange={setLabel} />}
      <label>Region
        <select value={region} onChange={(e) => setRegion(e.target.value as AmazonRegion)}>
          {(Object.keys(AMAZON_REGION_LABEL) as AmazonRegion[]).map((r) => <option key={r} value={r}>{AMAZON_REGION_LABEL[r]}</option>)}
        </select>
      </label>
      <fieldset className="stack">
        <legend className="small">Marktplätze</legend>
        <div className="row wrap">
          {inRegion.map((m) => <label key={m.id} className="row small"><input type="checkbox" checked={markets.includes(m.id)} onChange={() => toggle(m.id)} /> {m.label}</label>)}
        </div>
      </fieldset>
      <p className="muted small">Du wirst zu Amazon Seller Central weitergeleitet, meldest dich dort mit dem Verkäuferkonto an und bestätigst den Zugriff. Danach kommst du hierher zurück. {askName && !current ? "Für ein weiteres Konto in Seller Central das richtige Konto wählen oder vorher in Seller Central abmelden bzw. ein privates Browserfenster nutzen." : ""}</p>
      <div className="row">
        <button type="submit" className="primary" disabled={chosen.length === 0}>Bei Amazon anmelden</button>
        {onCancel && <button type="button" onClick={onCancel}>Abbrechen</button>}
      </div>
    </form>
  );
}

function AmazonForm({ current, askName, onSubmit, onCancel }: {
  current: Current; askName?: boolean; onSubmit: (body: Record<string, unknown>) => void; onCancel?: () => void;
}) {
  const [label, setLabel] = useState(current?.label ?? "");
  const [region, setRegion] = useState<AmazonRegion>(current?.region ?? "eu");
  const [markets, setMarkets] = useState<string[]>(current?.marketplaceIds ?? ["A1PA6795UKMFR9"]);
  const [sellerId, setSellerId] = useState("");
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const [refreshToken, setRefreshToken] = useState("");
  const keep = current ? "leer lassen = bleibt wie gespeichert" : undefined;
  const inRegion = AMAZON_MARKETPLACES.filter((m) => m.region === region);
  const toggle = (id: string) => setMarkets((ms) => (ms.includes(id) ? ms.filter((x) => x !== id) : [...ms, id]));
  return (
    <form
      className="stack"
      onSubmit={(e) => {
        e.preventDefault();
        const only = (v: string) => (v.trim() ? v.trim() : undefined);
        onSubmit({ label: askName ? label.trim() : undefined, region, marketplaceIds: markets.filter((m) => inRegion.some((x) => x.id === m)), sellerId: only(sellerId), clientId: only(clientId), clientSecret: only(clientSecret), refreshToken: only(refreshToken) });
      }}
    >
      {askName && <NameField value={label} onChange={setLabel} />}
      <label>Region
        <select value={region} onChange={(e) => setRegion(e.target.value as AmazonRegion)}>
          {(Object.keys(AMAZON_REGION_LABEL) as AmazonRegion[]).map((r) => <option key={r} value={r}>{AMAZON_REGION_LABEL[r]}</option>)}
        </select>
      </label>
      <fieldset className="stack">
        <legend className="small">Marktplätze, auf denen Angebote deaktiviert werden dürfen</legend>
        <div className="row wrap">
          {inRegion.map((m) => <label key={m.id} className="row small"><input type="checkbox" checked={markets.includes(m.id)} onChange={() => toggle(m.id)} /> {m.label}</label>)}
        </div>
      </fieldset>
      <label>Verkäufer-ID (Merchant Token, Seller Central → Einstellungen → Kontoinformationen → Händlertoken)
        <input value={sellerId} onChange={(e) => setSellerId(e.target.value)} autoComplete="off" spellCheck={false} placeholder={current ? `${current.sellerIdHint} (${keep})` : "z. B. A1B2C3D4E5F6G7"} required={!current} />
      </label>
      <label>LWA Client-ID der SP-API-App
        <input value={clientId} onChange={(e) => setClientId(e.target.value)} autoComplete="off" spellCheck={false} placeholder={current ? `${current.clientIdHint} (${keep})` : "amzn1.application-oa2-client.…"} required={!current} />
      </label>
      <label>LWA Client-Secret
        <input type="password" value={clientSecret} onChange={(e) => setClientSecret(e.target.value)} autoComplete="off" spellCheck={false} placeholder={current ? keep : "amzn1.oa2-cs.v1.…"} required={!current} />
      </label>
      <label>Refresh-Token aus der Autorisierung des Verkäufers
        <input type="password" value={refreshToken} onChange={(e) => setRefreshToken(e.target.value)} autoComplete="off" spellCheck={false} placeholder={current ? keep : "Atzr|…"} required={!current} />
      </label>
      <p className="muted small">Client-Secret und Refresh-Token werden verschlüsselt gespeichert und nie wieder angezeigt. SupportX legt keine Zugangsdaten bei Amazon an und erneuert keine.</p>
      <div className="row">
        <button type="submit" className="primary">Speichern</button>
        {onCancel && <button type="button" onClick={onCancel}>Abbrechen</button>}
      </div>
    </form>
  );
}

function NameField({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  return (
    <label>Name des Kontos (so erscheint es im Fall zur Auswahl)
      <input value={value} onChange={(e) => onChange(e.target.value)} maxLength={60} placeholder="z. B. Auwald Bio" />
    </label>
  );
}
