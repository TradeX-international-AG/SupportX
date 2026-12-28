import { useCallback, useEffect, useState } from "react";
import { AmazonListingsCard } from "./AmazonListingsSettings.tsx";
import { DhlTrackingCard } from "./DhlTracking.tsx";
import { AutoActionCards } from "./AutoActions.tsx";
import { DhlReturnsCard } from "./DhlReturns.tsx";
import { GelSettingsCard, SendxSettingsCard } from "./SendxSettings.tsx";
import { PhoneHotlineCard } from "./PhoneHotline.tsx";
import { PluginsTab } from "./Plugins.tsx";
import { api, fmtDate, PLATFORM_LABEL, ROLE_HINT, ROLE_LABEL } from "./api.ts";
import { INTENT_LABEL } from "./Inbox.tsx";
import { DEADLINE_PLATFORMS, DEFAULT_REPLY_DEADLINES, MAX_DEADLINE_HOURS } from "../../../packages/core/deadline.ts";
import { isStale, sinceLabel } from "../../../packages/core/fetch-freshness.ts";
import { SNIPPET_PLACEHOLDERS } from "../../../packages/core/snippet-placeholders.ts";
import { DEFAULT_SETTINGS_TAB, parseSettingsTab, SETTINGS_TABS, settingsHash, tabAlerts, type SettingsTab } from "./settings-tabs.ts";
import { ALL_PLATFORMS } from "../../../packages/core/marketplaces.ts";
import { OttoApiSection } from "./OttoApi.tsx";
import { API_MARKETS, isMiraklMarket, MAIL_MARKETS, marketConnections, marketSetup, microsoftSetup, plentySetup, weclappSetup, erpSetups, type ChannelSetup, type StepAction } from "./setup-steps.ts";

type RuleCategory = "support" | "info" | "system";
const RULE_CATEGORY_LABEL: Record<RuleCategory, string> = { info: "Werbung/Info", system: "Systemmail", support: "Kundenanfrage" };

type Role = "owner" | "agent" | "viewer";
interface Account { id: string; name: string; platform: string; order_scope_field: string; order_scope_value: string; paused: boolean }
type ChannelKind = "microsoft_graph" | "ebay_messages" | "kaufland_tickets" | "mirakl_inbox";
interface Connection {
  id: string; kind: ChannelKind; display_name: string;
  config: {
    mailbox?: string; tenantId?: string; clientId?: string; ownAddresses?: string[]; pushNotifications?: boolean; graphBaseUrl?: string;
    ruName?: string; sandbox?: boolean; sellerUsername?: string; storefronts?: string[]; baseUrl?: string; shopId?: string;
    backgroundSyncAllowed?: boolean; backgroundSyncEvidence?: string; pollIntervalSec?: number;
  };
  has_secret: boolean; default_merchant_account_id: string | null; default_source_platform: string; send_enabled: boolean; paused: boolean; health: string; last_sync_at: string | null; last_error: string | null;
}
interface Rule { id: string; connection_id: string; priority: number; match_type: string; pattern: string; source_platform: string; merchant_account_name: string | null }
interface Route { id: string; connection_id: string; source_platform: string; evidence_note: string; verified_at: string; verified_by: string | null }
interface Descriptor { platform: string; label: string; transport: string; implementation: string; receive: string; reply: string; accountTestNeeded: string[]; notes: string }
interface SettingsData {
  workspace: { name: string; auto_invoice?: "off" | "draft" | "send"; reply_signature: string; reply_tone: string; allowed_link_prefixes: string[]; ai_enabled: boolean; has_ai_key: boolean; ai_key_hint: string | null; setup_confirmations: Record<string, { at: string; by: string | null }>; reply_deadlines?: Record<string, number>; automations?: Record<string, { mode: "off" | "draft" | "send"; since: string | null }>; pre_draft?: boolean; learn_from_replies?: boolean };
  learning?: { total: number; edited: number; byTopic: Array<{ topic: string; count: number }> };
  accounts: Account[]; connections: Connection[]; rules: Rule[]; routes: Route[];
  erp: null | { provider?: "weclapp" | "plentymarkets"; username?: string | null; base_url: string; search_fields: string[]; has_secret: boolean; status: string; last_checked_at: string | null; last_error: string | null; credit_notes_enabled?: boolean };
  categoryRules: Array<{ id: string; match_type: string; pattern: string; category: RuleCategory; hits: number; last_hit_at: string | null }>;
  jobs: Array<{ type: string; status: string; count: number; last_error: string | null }>;
  catalog: Descriptor[]; ai: { provider: string; model: string; promptVersion: string }; sendMode: string; demoMode: boolean; ebayOperatorApp?: boolean;
}

const PLATFORMS = ALL_PLATFORMS.filter((p) => p !== "phone" && p !== "portal" && p !== "chat");
const IMPL_LABEL: Record<string, string> = { implemented: "umgesetzt", via_microsoft_mail: "über Microsoft-Postfach", planned: "geplant" };
const KIND_LABEL: Record<ChannelKind, string> = { microsoft_graph: "Microsoft-Postfach", ebay_messages: "eBay", kaufland_tickets: "Kaufland", mirakl_inbox: "Mirakl" };
/** Name of the marketplace behind a connection (Mirakl connections: the operator, e.g. Douglas). */
const connectionMarket = (c: Connection) => (c.kind === "mirakl_inbox" ? PLATFORM_LABEL[c.default_source_platform] ?? KIND_LABEL[c.kind] : KIND_LABEL[c.kind]);
const CAP_LABEL: Record<string, string> = { not_implemented: "nicht umgesetzt", documented: "dokumentiert, ungetestet", configured: "umgesetzt, Kontotest offen", verified: "mit Konto geprüft" };

export function Settings({ workspaceId, role }: { workspaceId: string; role: Role }) {
  const [data, setData] = useState<SettingsData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [panel, setPanel] = useState<{ card: string; action: StepAction; id?: string } | null>(null);
  const [tab, setTab] = useState<SettingsTab>(() => parseSettingsTab(window.location.hash) ?? DEFAULT_SETTINGS_TAB);
  const base = `/api/w/${workspaceId}`;
  const owner = role === "owner";

  // Keep the tab in the URL hash (reload stays on it) and follow back/forward or a pasted link.
  useEffect(() => {
    const onHash = () => { const t = parseSettingsTab(window.location.hash); if (t) setTab(t); };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);
  const chooseTab = (t: SettingsTab) => {
    setTab(t);
    setPanel(null);
    if (window.location.hash !== settingsHash(t)) window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}${settingsHash(t)}`);
  };

  const load = useCallback(async () => {
    try {
      setData(await api<SettingsData>("GET", `${base}/settings`));
    } catch (err) {
      setError((err as Error).message);
    }
  }, [base]);
  useEffect(() => void load(), [load]);

  const act = async (fn: () => Promise<unknown>, success?: (result: unknown) => string) => {
    setError(null);
    setNotice(null);
    try {
      const result = await fn();
      if (success) setNotice(success(result));
      await load();
      // The menu shows SendX only with plentymarkets connected.
      window.dispatchEvent(new Event("supportx-erp"));
    } catch (err) {
      setError((err as Error).message);
    }
  };

  if (!data) return <div className="center muted">{error ?? "Lädt …"}</div>;
  const checkResult = (r: unknown) => {
    const res = r as { ok: boolean; detail: string };
    return `${res.ok ? "Verbindung in Ordnung" : "Prüfung fehlgeschlagen"}: ${res.detail}`;
  };

  const setupInput = { ...data, confirmations: data.workspace.setup_confirmations };
  const alerts = tabAlerts({
    anbindungen: [microsoftSetup(data), ...erpSetups(data)],
    marktplaetze: [...API_MARKETS, ...MAIL_MARKETS].map((m) => marketSetup(m, setupInput)),
  });
  const mailboxCount = (c: Connection) => (c.kind === "microsoft_graph" ? data.connections.filter((x) => x.kind === "microsoft_graph" && x.config.mailbox === c.config.mailbox).length : 1);
  const closePanel = () => setPanel(null);
  const erpProvider = data.erp ? data.erp.provider ?? "weclapp" : null;
  const weclappErp = erpProvider === "weclapp" ? data.erp : null;
  const plentyErp = erpProvider === "plentymarkets" ? data.erp : null;
  const removeErp = owner && data.erp ? (
    <button className="danger" onClick={() => { if (window.confirm(`Verbindung zu ${erpProvider} entfernen? Neue Fälle finden dann keine Bestellung mehr, bis wieder ein System verbunden ist. Bereits zugeordnete Bestellungen bleiben im Fall.`)) void act(() => api("DELETE", `${base}/erp`), () => "Verbindung entfernt."); }}>Entfernen</button>
  ) : null;
  const checkFirst = (kind: string) => {
    const c = data.connections.find((x) => x.kind === kind);
    if (c) void act(() => api("POST", `${base}/connections/${c.id}/check`), checkResult);
  };
  const connectionCard = (c: Connection) => (
    <ConnectionCard
      key={c.id}
      c={c}
      owner={owner}
      duplicate={mailboxCount(c) > 1}
      base={base}
      act={act}
      checkResult={checkResult}
      credentialsOpen={panel?.action === "credentials" && panel.id === c.id}
      onCredentials={(open) => setPanel(open ? { card: "connection", action: "credentials", id: c.id } : null)}
    />
  );

  return (
    <div className="settings-scroll"><div className="settings">
      {error && <p className="error">{error}</p>}
      {notice && <p className="notice ok">{notice}</p>}
      {!owner && <p className="notice muted">Nur Inhaber können Einstellungen ändern.</p>}

      <nav className="settings-tabs" role="tablist" aria-label="Bereiche der Einstellungen">
        {SETTINGS_TABS.map((t) => (
          <button key={t.id} type="button" role="tab" id={`settings-tab-${t.id}`} aria-selected={tab === t.id} className={tab === t.id ? "tab active" : "tab"} onClick={() => chooseTab(t.id)}>
            {t.label}
            {alerts[t.id] > 0 && <span className="count" title={`${alerts[t.id]} mit Fehler`}>{alerts[t.id]}</span>}
          </button>
        ))}
      </nav>

      {tab === "anbindungen" && <>
      <p className="muted settings-sub">Jede Karte zeigt, was erledigt ist und was als Nächstes zu tun ist. Ein grüner Innenrand heißt: Nachrichten kommen an. Antworten bleiben Entwürfe, bis ein Antwortweg geprüft und der Versand freigeschaltet ist.</p>

      <SetupCard setup={microsoftSetup(data)} owner={owner} onAction={(a) => a === "check" ? checkFirst("microsoft_graph") : setPanel({ card: "microsoft", action: a })}
        serverSendOff={data.sendMode !== "enabled"} sendingLabel="Antworten auf normale E-Mails"
        onSending={(on) => {
          const setup = microsoftSetup(data);
          if (!setup.sending) return;
          if (on && !window.confirm("Antworten auf normale E-Mails freischalten?\n\nDas gilt für Mails ohne erkannten Marktplatz, auch DocMorris- und Shop-Anfragen, die als normale E-Mail ankommen. Jede Antwort geht erst raus, wenn du im Fall auf Senden klickst. Die erste Antwort bitte einmal beim Kunden bzw. im Gesendet-Ordner kontrollieren.")) return;
          void act(() => api("POST", `${base}/connections/${setup.sending!.connectionId}/platform-sending`, { sourcePlatform: "email", enabled: on }), () => on ? "Versand für normale E-Mails freigeschaltet." : "Versand für normale E-Mails gesperrt.");
        }}>
        {data.connections.filter((c) => c.kind === "microsoft_graph").map((c) => connectionCard(c))}
        {owner && panel?.card === "microsoft" && panel.action === "connect" && <GraphForm onCancel={closePanel} onSubmit={(body) => { closePanel(); void act(() => api("POST", `${base}/connections`, body), () => "Postfach verbunden. Die ersten Mails kommen in wenigen Minuten."); }} />}
      </SetupCard>

      {erpProvider !== "plentymarkets" && <SetupCard setup={weclappSetup(data)} owner={owner} onAction={(a) => a === "check" ? void act(() => api("POST", `${base}/erp/check`), checkResult) : setPanel({ card: "weclapp", action: a })}>
        {weclappErp && (
          <div className="facts">
            <div className="kv"><span>Adresse</span><code>{weclappErp.base_url}</code></div>
            <div className="kv"><span>Zugang</span><span>{weclappErp.has_secret ? "Token hinterlegt" : "Token fehlt"}{weclappErp.last_checked_at ? ` · geprüft ${fmtDate(weclappErp.last_checked_at)}` : ""}</span></div>
            <div className="kv"><span>Gesucht wird in</span><span>{weclappErp.search_fields.join(", ")}</span></div>
          </div>
        )}
        {owner && (panel?.card === "weclapp" || !data.erp) && <ErpForm current={weclappErp?.base_url ?? ""} onSubmit={(body) => { closePanel(); void act(() => api("PUT", `${base}/erp`, body), () => "weclapp gespeichert. Bitte einmal „Verbindung testen“."); }} />}
        {owner && weclappErp && panel?.card !== "weclapp" && <div className="row"><button onClick={() => setPanel({ card: "weclapp", action: "erp" })}>Adresse oder Token ändern</button>{removeErp}</div>}
        {weclappErp && (
          <div className="stack">
            <label className="row small">
              <input type="checkbox" checked={!!weclappErp.credit_notes_enabled} disabled={!owner}
                onChange={(e) => {
                  const on = e.target.checked;
                  if (on && !window.confirm("Erstattungen in weclapp aus dem Fall freischalten? Dann kann jede Person mit Bearbeiten-Recht im Fall eine Gutschrift als Entwurf anlegen oder, wenn es noch keine Rechnung gibt, Auftrag und Lieferung stornieren, immer mit Bestätigung. Gebucht wird weiter in weclapp.")) return;
                  void act(() => api("PUT", `${base}/erp/credit-notes`, { enabled: on }), () => (on ? "Gutschriften aus dem Fall freigeschaltet." : "Gutschriften aus dem Fall ausgeschaltet."));
                }} />
              Erstattungen aus dem Fall: Gutschrift-Entwurf oder Storno
            </label>
            <span className="muted small">SupportX legt die Gutschrift zur Rechnung in weclapp an (Status „Neu“, nicht gebucht), mit den Beträgen aus der Erstattung. Gibt es noch keine Rechnung, storniert es stattdessen Auftrag und noch nicht versendete Lieferungen. Der weclapp-Benutzer des API-Tokens braucht dafür das Recht, Ausgangsrechnungen anzulegen und zu ändern sowie Aufträge und Lieferungen zu ändern.</span>
          </div>
        )}
      </SetupCard>}

      {erpProvider !== "weclapp" && <SetupCard setup={plentySetup(data)} owner={owner} onAction={(a) => a === "check" ? void act(() => api("POST", `${base}/erp/check`), checkResult) : setPanel({ card: "plentymarkets", action: a })}>
        {plentyErp && (
          <div className="facts">
            <div className="kv"><span>Adresse</span><code>{plentyErp.base_url}</code></div>
            <div className="kv"><span>REST-Benutzer</span><code>{plentyErp.username ?? ""}</code></div>
            <div className="kv"><span>Zugang</span><span>{plentyErp.has_secret ? "Passwort hinterlegt (verdeckt)" : "Passwort fehlt"}{plentyErp.last_checked_at ? ` · geprüft ${fmtDate(plentyErp.last_checked_at)}` : ""}</span></div>
            <div className="kv"><span>Gesucht wird nach</span><span>{plentyErp.search_fields.map((f) => (f === "externalOrderId" ? "Marktplatz-Bestellnummer" : "plenty-Auftrags-ID")).join(", ")}</span></div>
          </div>
        )}
        {owner && panel?.card === "plentymarkets" && <PlentyForm current={plentyErp} onCancel={plentyErp ? closePanel : undefined} onSubmit={(body) => { closePanel(); void act(() => api("PUT", `${base}/erp/plentymarkets`, body), () => "plentymarkets gespeichert. Bitte einmal „Verbindung testen“."); }} />}
        {owner && plentyErp && panel?.card !== "plentymarkets" && <div className="row"><button onClick={() => setPanel({ card: "plentymarkets", action: "erp" })}>Ändern</button>{removeErp}</div>}
        {!data.erp && <p className="muted small">Es wird genau ein Warenwirtschaftssystem verbunden: weclapp oder plentymarkets.</p>}
        {plentyErp && <p className="muted small">Gutschriften, Rechnungs-PDFs und Retouren liest SupportX bisher nur aus weclapp. Aus plentymarkets kommen Auftrag, Status, Positionen, Paketnummern und Rechnungsnummern.</p>}
      </SetupCard>}

      <DhlTrackingCard base={base} owner={owner} />
      <DhlReturnsCard base={base} owner={owner} />
      {plentyErp && <SendxSettingsCard base={base} owner={owner} />}
      {plentyErp && <GelSettingsCard base={base} owner={owner} />}
      <PhoneHotlineCard base={base} owner={owner} />
      </>}

      {tab === "marktplaetze" && <>
      {[...API_MARKETS, ...MAIL_MARKETS].map((m) => {
        const apiMarket = (API_MARKETS as readonly string[]).includes(m) ? (m as (typeof API_MARKETS)[number]) : null;
        const kind = apiMarket ? apiMarket : null;
        const own = apiMarket ? marketConnections(apiMarket, data.connections) : [];
        const graph = data.connections.find((c) => c.kind === "microsoft_graph");
        const open = (a: string) => panel?.card === m && panel.action === a;
        const onAction = (a: StepAction) => {
          if (a === "check" && own[0]) return void act(() => api("POST", `${base}/connections/${own[0]!.id}/check`), checkResult);
          if (a === "confirm" || a === "unconfirm") return void act(() => api("POST", `${base}/setup-confirmations`, { platform: m, done: a === "confirm" }), () => a === "confirm" ? "Abgehakt." : "Haken entfernt.");
          if (a === "credentials") return setPanel({ card: m, action: a, id: (own.find((c) => c.health === "error") ?? own[0])?.id });
          if (a === "ebay_login" && (own[0] || data.ebayOperatorApp)) {
            return void act(async () => {
              // With the installation's keyset the first click creates the connection, then goes straight to eBay.
              const id = own[0]?.id ?? (await api<{ id: string }>("POST", `${base}/connections/ebay`, { displayName: "eBay" })).id;
              const r = await api<{ url: string }>("POST", `${base}/connections/${id}/ebay/authorize`);
              window.location.assign(r.url);
            });
          }
          setPanel({ card: m, action: a });
        };
        return (
          <SetupCard key={m} setup={marketSetup(m, { ...data, confirmations: data.workspace.setup_confirmations })} owner={owner} onAction={onAction} graphMailbox={kind ? undefined : graph?.config.mailbox}
            serverSendOff={data.sendMode !== "enabled"}
            onSending={(on) => {
              const setup = marketSetup(m, { ...data, confirmations: data.workspace.setup_confirmations });
              if (!setup.sending) return;
              if (on && !window.confirm(`Antworten für ${PLATFORM_LABEL[m]} freischalten?\n\nJede Antwort geht erst raus, wenn du sie im Fall freigibst. Die erste Antwort bitte einmal im Marktplatz kontrollieren.`)) return;
              // Several accounts of one marketplace (e.g. two Shop Apotheke shops) share the card's switch.
              const ids = [setup.sending.connectionId, ...(setup.sending.also ?? [])];
              void act(async () => { for (const id of ids) await api("POST", `${base}/connections/${id}/platform-sending`, { sourcePlatform: m, enabled: on }); }, () => on ? `Versand für ${PLATFORM_LABEL[m]} freigeschaltet.` : `Versand für ${PLATFORM_LABEL[m]} gesperrt.`);
            }}>
            {own.map((c) => connectionCard(c))}
            {owner && open("connect") && m === "ebay" && <EbayForm onCancel={closePanel} onSubmit={(body) => { closePanel(); void act(() => api("POST", `${base}/connections/ebay`, body), () => "eBay angelegt. Jetzt „Bei eBay anmelden“ klicken."); }} />}
            {owner && open("connect") && m === "kaufland" && <KauflandForm onCancel={closePanel} onSubmit={(body) => { closePanel(); void act(() => api("POST", `${base}/connections/kaufland`, body), () => "Kaufland verbunden. Bitte einmal „Verbindung testen“."); }} />}
            {owner && isMiraklMarket(m) && own.length > 0 && !open("connect") && <div className="row"><button onClick={() => setPanel({ card: m, action: "connect" })}>Weiteres {PLATFORM_LABEL[m] ?? m}-Konto verbinden</button></div>}
            {owner && open("connect") && isMiraklMarket(m) && <MiraklForm platform={m} name={PLATFORM_LABEL[m] ?? m} more={own.length > 0} onCancel={closePanel} onSubmit={(body) => { closePanel(); void act(() => api("POST", `${base}/connections/mirakl`, body), () => `${PLATFORM_LABEL[m]} verbunden. Bitte einmal „Verbindung testen“.`); }} />}
            {m === "otto" && <OttoApiSection base={base} owner={owner} />}
          </SetupCard>
        );
      })}

      <AmazonListingsCard base={base} owner={owner} />
      </>}

      {tab === "plugins" && <PluginsTab base={base} owner={owner} erp={erpProvider} />}

      {tab === "system" && <>
      {owner && (
        <section className="card">
          <h3>Auswertung</h3>
          <p className="muted small">Alle Kundenanfragen mit Kundentext, gesendeter Antwort und Maßnahme als CSV, z. B. für Excel. Grundlage, um Antworten später weiter zu automatisieren.</p>
          <a className="button" href={`${base}/export/cases.csv`} download>Fälle als CSV herunterladen</a>
        </section>
      )}
      <section className="card">
        <h3>Werbung und Systemmails erkennen</h3>
        <p className="muted">Newsletter, Aktionen und Partner-Infos legt SupportX unter „Werbung &amp; Infos“ ab. Automatische Mails von Marktplätzen, Shops und angebundenen Systemen (neue Aufträge, Fehler beim Abgleich, unzustellbare Mails) kommen unter „Systemmails“. Beide bekommen keinen Antwortentwurf. Liegt es einmal daneben, im Fall umschalten und dabei „Alle mit diesem Betreff-Muster“ oder „Alle von …“ wählen. Das merkt sich SupportX hier, und unter „immer als“ lässt sich jede Regel umstellen. Im Betreff-Muster steht * für Beträge, Nummern und andere wechselnde Teile.</p>
        {data.categoryRules.length === 0 ? <p className="small muted">Noch keine eigenen Regeln.</p> : (
          <table>
            <thead><tr><th>Betreff oder Absender</th><th>immer als</th><th>Treffer</th><th /></tr></thead>
            <tbody>{data.categoryRules.map((r) => (
              <tr key={r.id}>
                <td>{r.match_type === "subject_pattern" ? <><span className="small muted">Betreff </span><code>{r.pattern}</code></> : <code>{r.match_type === "from_domain" ? `@${r.pattern}` : r.pattern}</code>}</td>
                <td>{owner ? (
                  <select value={r.category} aria-label="immer als" onChange={(e) => {
                    const category = e.target.value as RuleCategory;
                    void act(() => api<{ moved: number }>("PUT", `${base}/category-rules/${r.id}`, { category }), (res) => {
                      const moved = (res as { moved: number }).moved;
                      return `Regel gilt jetzt als ${RULE_CATEGORY_LABEL[category]}${moved ? `; ${moved} ${moved === 1 ? "Fall" : "Fälle"} umsortiert` : ""}.`;
                    });
                  }}>
                    {(Object.keys(RULE_CATEGORY_LABEL) as RuleCategory[]).map((k) => <option key={k} value={k}>{RULE_CATEGORY_LABEL[k]}</option>)}
                  </select>
                ) : RULE_CATEGORY_LABEL[r.category]}</td>
                <td title={r.last_hit_at ? `zuletzt ${fmtDate(r.last_hit_at)}` : "noch kein Treffer"}>{r.hits ?? 0}</td>
                <td>{owner && <button className="link" onClick={() => act(() => api("DELETE", `${base}/category-rules/${r.id}`), () => "Regel entfernt.")}>entfernen</button>}</td>
              </tr>
            ))}</tbody>
          </table>
        )}
      </section>

      <WorkspaceForm data={data} owner={owner} onSave={(body) => act(() => api("PUT", `${base}/settings`, body), () => "Gespeichert.")} />
      <LearningCard
        data={data}
        owner={owner}
        onSave={(body) => void act(() => api("PUT", `${base}/settings`, body), () => "Gespeichert.")}
        onForget={() => void act(() => api<{ deleted: number }>("DELETE", `${base}/reply-examples`), (r) => `${(r as { deleted: number }).deleted} gespeicherte Antworten gelöscht.`)}
      />

      <SnippetsCard base={base} canEdit={role !== "viewer"} />
      <DeadlinesCard value={data.workspace.reply_deadlines ?? {}} owner={owner} onSave={(replyDeadlines) => act(() => api("PUT", `${base}/settings`, { replyDeadlines }), () => "Antwortfrist gespeichert.")} />

      <DocumentsCard base={base} owner={owner} />
      <AutoInvoiceCard value={data.workspace.auto_invoice ?? "off"} owner={owner} onChange={(autoInvoice) => void act(() => api("PUT", `${base}/settings`, { autoInvoice }), () => "Gespeichert.")} />
      <AutoParcelCard value={data.workspace.automations?.parcel_status?.mode ?? "off"} owner={owner} onChange={(mode) => void act(() => api("POST", `${base}/automations`, { topic: "parcel_status", mode }), () => "Gespeichert.")} />
      <AutoActionCards automations={(data.workspace.automations ?? {}) as Record<string, never>} owner={owner} onSave={(body) => void act(() => api("POST", `${base}/action-automations`, body), () => "Gespeichert.")} />

      <DesignCard base={base} owner={owner} />

      <AiKeyCard
        data={data}
        owner={owner}
        onSave={(apiKey) => act(() => api("POST", `${base}/ai-key`, { apiKey }), () => (apiKey ? "Schlüssel geprüft und gespeichert. Neue Entwürfe schreibt jetzt Claude." : "Eigener Schlüssel entfernt."))}
        onCheck={() => act(() => api("POST", `${base}/ai-key/check`), checkResult)}
      />

      {owner && <TeamCard base={base} />}

      <PasswordForm onSubmit={(body) => act(() => api("POST", "/api/password", body), () => "Passwort geändert. Andere angemeldete Geräte sind abgemeldet.")} />

      <details className="card wide">
        <summary><h3>Technik und Stand der Kanäle</h3></summary>
        <div className="kv"><span>Versand</span><strong>{data.sendMode === "enabled" ? "möglich, je Postfach freizuschalten" : "aus, nur Entwürfe"}</strong></div>
        <div className="kv"><span>KI</span><span>{data.ai.provider} · {data.ai.model} · Prompt {data.ai.promptVersion}</span></div>
        {data.jobs.length > 0 && (
          <>
            <h4>Hintergrundaufgaben</h4>
            <ul>{data.jobs.map((j) => <li key={`${j.type}${j.status}`} className="small">{JOB_LABEL[j.type] ?? j.type}: {j.count} × {JOB_STATUS[j.status] ?? j.status}{j.last_error ? ` – ${j.last_error}` : ""}</li>)}</ul>
          </>
        )}
        <h4>Kanäle</h4>
        <table>
          <thead><tr><th>Kanal</th><th>Weg</th><th>Status</th><th>Empfang</th><th>Antwort</th><th>Offene Kontotests</th></tr></thead>
          <tbody>
            {data.catalog.map((d) => (
              <tr key={d.platform}>
                <td><strong>{d.label}</strong><div className="muted small">{d.notes}</div></td>
                <td className="small">{d.transport}</td>
                <td>{IMPL_LABEL[d.implementation] ?? d.implementation}</td>
                <td className="small">{CAP_LABEL[d.receive] ?? d.receive}</td>
                <td className="small">{CAP_LABEL[d.reply] ?? d.reply}</td>
                <td className="small"><ul>{d.accountTestNeeded.map((t) => <li key={t}>{t}</li>)}</ul></td>
              </tr>
            ))}
          </tbody>
        </table>
      </details>
      </>}
      <p className="small muted credit">SupportX ist Open Source (<a href="https://github.com/tradex-ag/SupportX" target="_blank" rel="noopener">AGPL-3.0, Quellcode</a>), ein Produkt von <a href="https://aseio.app" target="_blank" rel="noopener">ASEIO</a> · TradeX International AG, Lars Orlamünde</p>
    </div></div>
  );
}

function SetupCard({ setup, owner, onAction, graphMailbox, onSending, serverSendOff, sendingLabel, children }: {
  setup: ChannelSetup; owner: boolean; onAction: (a: StepAction) => void; graphMailbox?: string;
  onSending?: (on: boolean) => void; serverSendOff?: boolean; sendingLabel?: string; children?: React.ReactNode;
}) {
  const doneCount = setup.steps.filter((s) => s.done).length;
  const countable = setup.steps.length;
  const pill = setup.error ? { cls: "pill bad", label: "Fehler" } : setup.connected ? { cls: "pill ok", label: "Angebunden" } : doneCount === 0 ? { cls: "pill muted", label: "Nicht eingerichtet" } : { cls: "pill warn", label: `${doneCount} von ${countable} erledigt` };
  const ACTION_LABEL: Record<StepAction, string> = { connect: "Jetzt eintragen", credentials: "Zugangsdaten ändern", ebay_login: "Bei eBay anmelden", check: "Verbindung testen", rule: "Regel anlegen", route: "Antwortweg vermerken", erp: "Jetzt eintragen", confirm: "Erledigt, abhaken", unconfirm: "Haken entfernen" };
  return (
    <section className={`card setup${setup.connected && !setup.error ? " connected" : setup.connected ? "" : " unconnected"}`} aria-label={setup.label}>
      <div className="setup-head">
        <div>
          <h3 className="setup-name">{setup.label}</h3>
          <div className="muted small">{setup.way}{graphMailbox ? ` · ${graphMailbox}` : ""}</div>
        </div>
        <span className={pill.cls}>{pill.label}</span>
      </div>
      {setup.error && <p className="notice bad small">{explainError(setup.error)}</p>}
      {setup.next ? (
        <div className="next-step">
          <div><span className="next-label">Als Nächstes</span><strong>{setup.next.title}</strong>{setup.next.hint && <div className="muted small">{setup.next.hint}</div>}</div>
          {owner && setup.next.action && <button className="primary" onClick={() => onAction(setup.next!.action!)}>{ACTION_LABEL[setup.next.action]}</button>}
        </div>
      ) : (
        <p className="done-line small">Alles eingerichtet.</p>
      )}
      <ol className="steps">
        {setup.steps.map((s, i) => (
          <li key={s.key} className={s.done ? "done" : s.external ? "external" : s === setup.next ? "current" : ""}>
            <span className="mark" aria-hidden="true">{s.done ? "✓" : s.external ? "→" : i + 1}</span>
            <span className="step-body">
              <span className="step-title">{s.title}{s.external && <span className="tag"> · dort erledigen</span>}{s.done && <span className="sr-only"> (erledigt)</span>}</span>
              {s.hint && s !== setup.next && (!s.done || s.external) && <span className="muted small">{s.hint}</span>}
            </span>
            {owner && (!s.done || s.action === "unconfirm") && s.action && s !== setup.next && <button className="link" onClick={() => onAction(s.action!)}>{ACTION_LABEL[s.action]}</button>}
          </li>
        ))}
      </ol>
      {setup.sending && (
        <div className="send-line">
          <span>{sendingLabel ?? "Antworten senden"}: <strong>{setup.sending.on ? "freigeschaltet" : "aus, nur Entwürfe"}</strong>
            {setup.sending.on && serverSendOff && <span className="warn-text"> · auf dem Server noch gesperrt</span>}
            {setup.sending.on && <span className="muted small"> · jede Antwort erst mit deinem Klick auf Senden im Fall</span>}
          </span>
          {owner && onSending && <button className={setup.sending.on ? "" : "primary"} onClick={() => onSending(!setup.sending!.on)}>{setup.sending.on ? "Versand sperren" : "Versand freischalten"}</button>}
        </div>
      )}
      {children}
    </section>
  );
}

const JOB_LABEL: Record<string, string> = { "mail.sync": "Mails abrufen", "case.enrich": "Bestellung suchen", "case.draft": "Entwurf schreiben", "outbox.dispatch": "Versand", "outbox.reconcile": "Versand bestätigen", "mail.subscription": "Benachrichtigung erneuern", "chat.mail_notice": "Chat-Antwort per Mail" };
const JOB_STATUS: Record<string, string> = { queued: "wartet", running: "läuft", failed: "fehlgeschlagen" };

/** Turns raw provider errors into a sentence that says what to do. */
function explainError(raw: string): string {
  if (/AADSTS7000215|invalid client secret/i.test(raw)) return "Der geheime Schlüssel ist falsch. Unter „Schlüssel austauschen“ den „Wert“ aus Entra eintragen (nicht die „Geheime ID“).";
  if (/AADSTS7000222|expired/i.test(raw)) return "Der geheime Schlüssel ist abgelaufen. In Entra einen neuen anlegen und unter „Schlüssel austauschen“ eintragen.";
  if (/AADSTS700016/i.test(raw)) return "Die Anwendungs-ID passt nicht zum Microsoft-Mandanten.";
  if (/AADSTS90002/i.test(raw)) return "Die Verzeichnis-ID (Mandant) ist unbekannt.";
  if (/403|Access ?Denied|ErrorAccessDenied/i.test(raw)) return "Microsoft verweigert den Zugriff auf dieses Postfach. Der Exchange-Admin muss die Freigabe für genau dieses Postfach einrichten.";
  return raw;
}

/**
 * Mirakl documents inbox reads as "synchronous only — at each page that includes
 * an inbox display". SupportX therefore reads Mirakl marketplaces while its inbox is
 * open (at most every 10 minutes) and around the clock only after the operator's
 * permission is recorded here.
 */
function MiraklFetchMode({ c, owner, base, act }: { c: Connection; owner: boolean; base: string; act: (fn: () => Promise<unknown>, success?: (result: unknown) => string) => Promise<void> }) {
  const [open, setOpen] = useState(false);
  const [note, setNote] = useState("");
  const allowed = !!c.config.backgroundSyncAllowed;
  const minutes = Math.round((c.config.pollIntervalSec ?? 900) / 60);
  const name = PLATFORM_LABEL[c.default_source_platform] ?? "der Marktplatz";
  if (allowed) {
    return (
      <div className="notice small">
        Automatischer Abruf alle {minutes} Min., auch wenn niemand den Posteingang offen hat. Freigabe: {c.config.backgroundSyncEvidence}
        {owner && <> <button className="link" onClick={() => { if (window.confirm(`Automatischen Abruf ausschalten? Dann wird ${name} nur noch abgerufen, solange der Posteingang offen ist.`)) void act(() => api("POST", `${base}/connections/${c.id}/mirakl-background-sync`, { allowed: false }), () => "Automatischer Abruf aus."); }}>Ausschalten</button></>}
      </div>
    );
  }
  return (
    <div className="notice small">
      {name} wird automatisch abgerufen, sobald jemand SupportX öffnet, und danach alle 10 Min., solange der Posteingang offen ist. So sieht es Mirakl vor. Rund um die Uhr erst, wenn {name} das erlaubt.
      {owner && !open && <> <button className="link" onClick={() => setOpen(true)}>Freigabe eintragen</button></>}
      {owner && open && (
        <form className="stack" onSubmit={(e) => { e.preventDefault(); void act(() => api("POST", `${base}/connections/${c.id}/mirakl-background-sync`, { allowed: true, evidenceNote: note }), () => `Automatischer Abruf an, alle ${minutes} Min.`).then(() => { setOpen(false); setNote(""); }); }}>
          <label>Wo hat {name} den automatischen Abruf erlaubt?
            <textarea rows={2} value={note} onChange={(e) => setNote(e.target.value)} placeholder="z. B. Mail von Partner-Management vom 14.11., Ticket-Nr. …" />
          </label>
          <div className="row"><button className="primary" type="submit" disabled={note.trim().length < 10}>Automatischen Abruf einschalten</button><button type="button" onClick={() => setOpen(false)}>Abbrechen</button></div>
        </form>
      )}
    </div>
  );
}

function ConnectionCard({ c, owner, duplicate, base, act, checkResult, credentialsOpen, onCredentials }: {
  c: Connection; owner: boolean; duplicate: boolean; base: string;
  act: (fn: () => Promise<unknown>, success?: (result: unknown) => string) => Promise<void>; checkResult: (r: unknown) => string;
  credentialsOpen: boolean; onCredentials: (open: boolean) => void;
}) {
  const [secretOpen, setSecretOpen] = useState(false);
  const status = c.paused ? { label: "Pausiert", cls: "pill warn" } : c.health === "ok" ? { label: "Verbunden", cls: "pill ok" } : c.health === "error" ? { label: "Fehler", cls: "pill bad" } : { label: "Noch nicht geprüft", cls: "pill muted" };
  const graph = c.kind === "microsoft_graph";
  const where = graph ? `im Microsoft-Postfach` : `bei ${connectionMarket(c)}`;
  const ident = graph ? c.config.mailbox : c.kind === "ebay_messages" ? c.config.sellerUsername ?? "noch nicht angemeldet" : c.kind === "mirakl_inbox" ? `${c.config.baseUrl}${c.config.shopId ? ` · Shop ${c.config.shopId}` : ""}` : c.config.storefronts?.length ? `Storefronts ${c.config.storefronts.join(", ")}` : "alle Storefronts";
  const ebayLogin = () => act(async () => { const r = await api<{ url: string }>("POST", `${base}/connections/${c.id}/ebay/authorize`); window.location.assign(r.url); });
  const remove = () => {
    if (!window.confirm(`Verbindung „${c.display_name}“ (${ident}) löschen?\n\nAlle Fälle, die über diese Verbindung geholt wurden, werden in SupportX mitgelöscht. ${where.charAt(0).toUpperCase() + where.slice(1)} bleibt alles unverändert.`)) return;
    void act(() => api("DELETE", `${base}/connections/${c.id}`), (r) => `Verbindung gelöscht${(r as { deletedCases: number }).deletedCases ? `, ${(r as { deletedCases: number }).deletedCases} Fälle entfernt` : ""}.`);
  };
  return (
    <div className="connection">
      <div className="conn-head">
        <div>
          <div className="row wrap"><strong className="conn-name">{c.display_name}</strong><span className="pill muted">{connectionMarket(c)}</span><span className={status.cls}>{status.label}</span></div>
          <div className="muted small"><code>{ident}</code> · Letzter Abruf: {c.last_sync_at ? fmtDate(c.last_sync_at) : "noch nie"}</div>
        </div>
        {owner && (
          <div className="row wrap">
            {c.kind === "ebay_messages" && !c.config.sellerUsername ? <button className="primary" onClick={ebayLogin}>Bei eBay anmelden</button> : <button className="primary" disabled={c.paused} onClick={() => act(() => api("POST", `${base}/connections/${c.id}/sync`), () => "Abruf gestartet. Neue Mails erscheinen in wenigen Minuten im Posteingang.")}>Jetzt abrufen</button>}
            <button onClick={() => act(() => api("POST", `${base}/connections/${c.id}/check`), checkResult)}>Verbindung testen</button>
          </div>
        )}
      </div>
      {duplicate && <p className="notice warn small">Dieses Postfach ist mehrfach verbunden, dadurch kommt jede Mail doppelt an. Behalte eine Verbindung, die anderen löschen.</p>}
      {!c.paused && isStale(c.last_sync_at) && (c.kind !== "ebay_messages" || c.config.sellerUsername) && <p className="notice warn small">{c.last_sync_at ? `Seit ${sinceLabel(c.last_sync_at).replace(/^vor /, "")} nicht abgerufen.` : "Noch nie abgerufen."} Neue Nachrichten fehlen womöglich im Posteingang. „Jetzt abrufen“ holt sie.</p>}
      {c.kind === "mirakl_inbox" && <MiraklFetchMode c={c} owner={owner} base={base} act={act} />}
      {c.last_error && !c.paused && <p className="notice bad small">{explainError(c.last_error)}</p>}
      {owner && (
        <div className="row wrap">
          {graph && <button onClick={() => setSecretOpen(!secretOpen)}>Schlüssel austauschen</button>}
          {!graph && !credentialsOpen && <button className={c.health === "error" && !c.paused ? "primary" : ""} onClick={() => onCredentials(true)}>Zugangsdaten ändern</button>}
          {c.kind === "ebay_messages" && c.config.sellerUsername && <button onClick={ebayLogin}>Bei eBay neu anmelden</button>}
          <button onClick={() => act(() => api("POST", `${base}/connections/${c.id}/paused`, { paused: !c.paused }))}>{c.paused ? "Fortsetzen" : "Pausieren"}</button>
          <button className="danger" onClick={remove}>Löschen</button>
        </div>
      )}
      {credentialsOpen && owner && !graph && (
        <CredentialsForm kind={c.kind} onCancel={() => onCredentials(false)} onSubmit={(body) => {
          onCredentials(false);
          void act(() => api("POST", `${base}/connections/${c.id}/credentials`, body), (r) => (r as { needsEbayLogin?: boolean }).needsEbayLogin ? "Zugangsdaten gespeichert. Jetzt „Bei eBay anmelden“ klicken." : "Zugangsdaten gespeichert. Bitte einmal „Verbindung testen“.");
        }} />
      )}
      {secretOpen && owner && <SecretForm onSubmit={(clientSecret) => { setSecretOpen(false); void act(() => api("POST", `${base}/connections/${c.id}/secret`, { clientSecret }), () => "Schlüssel ausgetauscht. Bitte einmal „Verbindung testen“."); }} />}
    </div>
  );
}

function SecretField({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const [show, setShow] = useState(false);
  const v = value.trim();
  const looksLikeId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
  return (
    <label>
      Geheimer Clientschlüssel
      <div className="row"><input type={show ? "text" : "password"} value={value} onChange={(e) => onChange(e.target.value)} required autoComplete="off" spellCheck={false} /><button type="button" onClick={() => setShow(!show)}>{show ? "verbergen" : "anzeigen"}</button></div>
      <span className={looksLikeId ? "error small" : "muted small"}>
        {looksLikeId ? "Das ist die „Geheime ID“. Gebraucht wird die Spalte „Wert“ daneben." : v ? `Beginnt mit ${v.slice(0, 3)}…, ${v.length} Zeichen. In Entra steht er als „${v.slice(0, 3)}***“.` : "In Entra unter „Zertifikate & Geheimnisse“ die Spalte „Wert“ kopieren, nicht „Geheime ID“."}
      </span>
    </label>
  );
}

function SecretForm({ onSubmit }: { onSubmit: (secret: string) => void }) {
  const [secret, setSecret] = useState("");
  return (
    <form className="stack inset" onSubmit={(e) => { e.preventDefault(); onSubmit(secret); }}>
      <SecretField value={secret} onChange={setSecret} />
      <div className="row"><button type="submit" className="primary">Schlüssel speichern</button></div>
    </form>
  );
}

interface TeamMember { userId: string; email: string; displayName: string; role: Role; isMe: boolean; otherWorkspaces: boolean; activeSessions: number }
const ROLES: Role[] = ["agent", "viewer", "owner"];

/** Owners add colleagues here. Passwords are typed into hidden fields and never shown again. */
function TeamCard({ base }: { base: string }) {
  const [members, setMembers] = useState<TeamMember[] | null>(null);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [adding, setAdding] = useState(false);
  const [pwFor, setPwFor] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    try {
      setMembers((await api<{ members: TeamMember[] }>("GET", `${base}/team`)).members);
    } catch (err) {
      setMessage({ ok: false, text: (err as Error).message });
    }
  }, [base]);
  useEffect(() => void load(), [load]);
  const run = async (fn: () => Promise<string>) => {
    setBusy(true);
    setMessage(null);
    try {
      setMessage({ ok: true, text: await fn() });
      await load();
      return true;
    } catch (err) {
      setMessage({ ok: false, text: (err as Error).message });
      return false;
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="card wide">
      <h3>Team</h3>
      <p className="muted">Wer sich hier anmelden darf. Neue Personen bekommen ein Startpasswort, das Sie ihnen selbst mitteilen (nicht per Mail im Klartext). Danach ändern sie es unter „Mein Passwort“.</p>
      {members === null ? <p className="small muted">Lädt …</p> : (
        <table>
          <thead><tr><th>Name</th><th>E-Mail</th><th>Rolle</th><th /></tr></thead>
          <tbody>{members.map((m) => (
            <tr key={m.userId}>
              <td>{m.displayName}{m.isMe && <span className="small muted"> (Sie)</span>}</td>
              <td><code>{m.email}</code></td>
              <td>
                {m.isMe ? ROLE_LABEL[m.role] : (
                  <select value={m.role} disabled={busy} aria-label={`Rolle von ${m.displayName}`}
                    onChange={(e) => void run(async () => { await api("POST", `${base}/team/${m.userId}/role`, { role: e.target.value }); return `${m.displayName} ist jetzt ${ROLE_LABEL[e.target.value as Role]}.`; })}>
                    {ROLES.map((r) => <option key={r} value={r}>{ROLE_LABEL[r]}</option>)}
                  </select>
                )}
              </td>
              <td>
                {!m.isMe && (
                  <div className="row">
                    {!m.otherWorkspaces && <button className="link" disabled={busy} onClick={() => setPwFor(pwFor === m.userId ? null : m.userId)}>Passwort neu setzen</button>}
                    <button className="link" disabled={busy} onClick={() => { if (window.confirm(`${m.displayName} aus dem Team entfernen? Die Anmeldung hier ist danach gesperrt.`)) void run(async () => { await api("DELETE", `${base}/team/${m.userId}`); return `${m.displayName} ist entfernt und abgemeldet.`; }); }}>entfernen</button>
                  </div>
                )}
                {pwFor === m.userId && (
                  <NewPasswordForm label={`Neues Passwort für ${m.displayName}`} busy={busy} submitLabel="Passwort setzen" onCancel={() => setPwFor(null)}
                    onSubmit={async (password) => { const ok = await run(async () => { await api("POST", `${base}/team/${m.userId}/password`, { password }); return `Neues Passwort für ${m.displayName} gesetzt. Alle Geräte sind abgemeldet.`; }); if (ok) setPwFor(null); return ok; }} />
                )}
              </td>
            </tr>
          ))}</tbody>
        </table>
      )}
      <p className="small muted">{ROLES.map((r) => `${ROLE_LABEL[r]}: ${ROLE_HINT[r]}`).join(" · ")}</p>
      {!adding ? <div className="row"><button type="button" onClick={() => { setAdding(true); setMessage(null); }}>Person hinzufügen</button></div> : (
        <AddMemberForm busy={busy} onCancel={() => setAdding(false)}
          onSubmit={async (body) => {
            const ok = await run(async () => {
              const r = await api<{ existingLogin: boolean }>("POST", `${base}/team`, body);
              return r.existingLogin
                ? `${body.displayName} hat schon einen SupportX-Login und meldet sich mit dem bisherigen Passwort an. Das eingetragene Startpasswort wurde nicht verwendet.`
                : `${body.displayName} ist angelegt. Anmeldung mit ${body.email} und dem Startpasswort, das Sie eben vergeben haben.`;
            });
            if (ok) setAdding(false);
            return ok;
          }} />
      )}
      {message && <p className={message.ok ? "small ok-text" : "small error"} role="status">{message.text}</p>}
    </section>
  );
}

function AddMemberForm({ busy, onSubmit, onCancel }: { busy: boolean; onSubmit: (body: { displayName: string; email: string; role: Role; password: string }) => Promise<boolean>; onCancel: () => void }) {
  const [displayName, setName] = useState("");
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<Role>("agent");
  return (
    <div className="stack inset">
      <label>Name<input value={displayName} onChange={(e) => setName(e.target.value)} autoComplete="off" required /></label>
      <label>E-Mail (damit meldet sich die Person an)<input type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="off" spellCheck={false} required /></label>
      <label>Rolle
        <select value={role} onChange={(e) => setRole(e.target.value as Role)}>
          {ROLES.map((r) => <option key={r} value={r}>{ROLE_LABEL[r]} ({ROLE_HINT[r]})</option>)}
        </select>
      </label>
      <NewPasswordForm label="Startpasswort (mindestens 10 Zeichen)" busy={busy} submitLabel="Anlegen" onCancel={onCancel}
        onSubmit={(password) => onSubmit({ displayName, email, role, password })} disabled={!displayName.trim() || !email.trim()} />
    </div>
  );
}

/** Password typed twice into hidden fields; cleared after a successful save. */
function NewPasswordForm({ label, submitLabel, busy, disabled, onSubmit, onCancel }: { label: string; submitLabel: string; busy: boolean; disabled?: boolean; onSubmit: (password: string) => Promise<boolean>; onCancel: () => void }) {
  const [password, setPassword] = useState("");
  const [repeat, setRepeat] = useState("");
  const mismatch = repeat !== "" && repeat !== password;
  return (
    <form className="stack" onSubmit={async (e) => { e.preventDefault(); if (mismatch) return; if (await onSubmit(password)) { setPassword(""); setRepeat(""); } }}>
      <label>{label}<input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password" minLength={10} required /></label>
      <label>Wiederholen<input type="password" value={repeat} onChange={(e) => setRepeat(e.target.value)} autoComplete="new-password" required /></label>
      {mismatch && <p className="error">Die beiden Passwörter sind nicht gleich.</p>}
      <div className="row">
        <button type="submit" className="primary" disabled={busy || mismatch || disabled}>{submitLabel}</button>
        <button type="button" onClick={onCancel}>Abbrechen</button>
      </div>
    </form>
  );
}

function PasswordForm({ onSubmit }: { onSubmit: (body: { oldPassword: string; newPassword: string }) => Promise<void> }) {
  const [oldPassword, setOld] = useState("");
  const [newPassword, setNew] = useState("");
  const [repeat, setRepeat] = useState("");
  const mismatch = repeat !== "" && repeat !== newPassword;
  return (
    <section className="card">
      <h3>Mein Passwort</h3>
      <form className="stack" onSubmit={async (e) => { e.preventDefault(); if (mismatch) return; await onSubmit({ oldPassword, newPassword }); setOld(""); setNew(""); setRepeat(""); }}>
        <label>Bisheriges Passwort<input type="password" value={oldPassword} onChange={(e) => setOld(e.target.value)} autoComplete="current-password" required /></label>
        <label>Neues Passwort (mindestens 10 Zeichen)<input type="password" value={newPassword} onChange={(e) => setNew(e.target.value)} autoComplete="new-password" minLength={10} required /></label>
        <label>Neues Passwort wiederholen<input type="password" value={repeat} onChange={(e) => setRepeat(e.target.value)} autoComplete="new-password" required /></label>
        {mismatch && <p className="error">Die beiden neuen Passwörter sind nicht gleich.</p>}
        <div className="row"><button type="submit" className="primary" disabled={mismatch}>Passwort ändern</button></div>
      </form>
    </section>
  );
}

function AiKeyCard({ data, owner, onSave, onCheck }: { data: SettingsData; owner: boolean; onSave: (apiKey: string | null) => Promise<void>; onCheck: () => Promise<void> }) {
  const [key, setKey] = useState("");
  const [show, setShow] = useState(false);
  const [editing, setEditing] = useState(false);
  const ws = data.workspace;
  const serverClaude = data.ai.provider === "claude";
  const state = !ws.ai_enabled ? "Aus: Entwürfe kommen aus Regelvorlagen." : ws.has_ai_key ? "Claude mit eigenem Schlüssel (gespeichert)." : serverClaude ? "Claude mit dem Schlüssel dieser Installation." : "Kein Claude-Schlüssel: Entwürfe kommen aus Regelvorlagen.";
  return (
    <section className="card">
      <h3>KI für Antwortentwürfe</h3>
      <p className="muted">{state}</p>
      <p className="muted">Die Zuordnung zu Bestellungen läuft immer ohne KI. Claude formuliert nur den Entwurf, und jeder Entwurf wird vor dem Versand von einem Menschen geprüft.</p>
      {owner && ws.has_ai_key && !editing && (
        <div className="row">
          <button type="button" onClick={() => setEditing(true)}>Schlüssel ändern</button>
          <button type="button" onClick={() => void onCheck()}>Schlüssel testen</button>
          <button type="button" onClick={() => { if (window.confirm("Eigenen Claude-Schlüssel entfernen?")) void onSave(null); }}>Entfernen</button>
        </div>
      )}
      {owner && (!ws.has_ai_key || editing) && (
        <form className="stack" onSubmit={async (e) => { e.preventDefault(); await onSave(key); setKey(""); setEditing(false); }}>
          <label>Eigener Claude-API-Schlüssel (aus console.anthropic.com, beginnt mit „sk-ant-“)
            <div className="row"><input type={show ? "text" : "password"} value={key} onChange={(e) => setKey(e.target.value)} autoComplete="off" spellCheck={false} placeholder={ws.has_ai_key ? "neuen Schlüssel eintragen, um ihn zu ersetzen" : "sk-ant-…"} required /><button type="button" onClick={() => setShow(!show)}>{show ? "verbergen" : "anzeigen"}</button></div>
          </label>
          <div className="row">
            <button type="submit" className="primary">Prüfen und speichern</button>
            {editing && <button type="button" onClick={() => { setKey(""); setEditing(false); }}>Abbrechen</button>}
          </div>
        </form>
      )}
      <p className="muted small">Der Schlüssel wird verschlüsselt gespeichert und nie wieder angezeigt. Kosten rechnet Anthropic direkt mit dem Inhaber des Schlüssels ab. Gilt für alle neuen Entwürfe dieses Arbeitsbereichs.</p>
    </section>
  );
}

function WorkspaceForm({ data, owner, onSave }: { data: SettingsData; owner: boolean; onSave: (body: unknown) => void }) {
  const [signature, setSignature] = useState(data.workspace.reply_signature);
  const [tone, setTone] = useState(data.workspace.reply_tone);
  const [links, setLinks] = useState(data.workspace.allowed_link_prefixes.join("\n"));
  const [aiEnabled, setAiEnabled] = useState(data.workspace.ai_enabled);
  return (
    <section className="card">
      <h3>Antworten</h3>
      <label>Signatur<textarea rows={3} value={signature} onChange={(e) => setSignature(e.target.value)} disabled={!owner} /></label>
      <label>Tonalität<input value={tone} onChange={(e) => setTone(e.target.value)} disabled={!owner} /></label>
      <label>Freigegebene Link-Anfänge (je Zeile, z. B. Retourenportal)<textarea rows={3} value={links} onChange={(e) => setLinks(e.target.value)} disabled={!owner} /></label>
      <label className="row"><input type="checkbox" checked={aiEnabled} onChange={(e) => setAiEnabled(e.target.checked)} disabled={!owner} /> KI-Entwürfe verwenden (sonst Regelvorlagen)</label>
      {owner && <button onClick={() => onSave({ replySignature: signature, replyTone: tone, allowedLinkPrefixes: links.split("\n").map((l) => l.trim()).filter(Boolean), aiEnabled })}>Speichern</button>}
    </section>
  );
}

function ErpForm({ current, onSubmit }: { current: string; onSubmit: (body: unknown) => void }) {
  const [baseUrl, setBaseUrl] = useState(current);
  const [token, setToken] = useState("");
  return (
    <form className="row wrap" onSubmit={(e) => { e.preventDefault(); onSubmit({ baseUrl, ...(token ? { apiToken: token } : {}) }); setToken(""); }}>
      <input placeholder="https://<mandant>.weclapp.com/webapp/api/v2" value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} required size={40} />
      <input type="password" placeholder={current ? "Token (leer = unverändert)" : "API-Token"} value={token} onChange={(e) => setToken(e.target.value)} autoComplete="off" />
      <button type="submit">weclapp speichern</button>
    </form>
  );
}

function PlentyForm({ current, onSubmit, onCancel }: { current: { base_url: string; username?: string | null } | null; onSubmit: (body: unknown) => void; onCancel?: () => void }) {
  const [form, setForm] = useState({ baseUrl: current?.base_url ?? "", username: current?.username ?? "", password: "" });
  const userChanged = !!current && form.username.trim() !== (current.username ?? "");
  return (
    <form className="stack inset" onSubmit={(e) => { e.preventDefault(); onSubmit({ baseUrl: form.baseUrl.trim(), username: form.username.trim(), ...(form.password ? { password: form.password } : {}) }); setForm({ ...form, password: "" }); }}>
      <h4>plentymarkets verbinden</h4>
      <p className="muted small">Die Adresse steht in plentymarkets unter Einrichtung → Einstellungen → API → Daten (z. B. https://p12345.my.plentysystems.com). Für SupportX einen eigenen REST-Benutzer anlegen, der Aufträge lesen darf. SupportX liest nur und ändert nichts in plentymarkets.</p>
      <label>Adresse<input placeholder="https://p12345.my.plentysystems.com" value={form.baseUrl} onChange={(e) => setForm({ ...form, baseUrl: e.target.value })} required spellCheck={false} /></label>
      <label>REST-Benutzer<input value={form.username} onChange={(e) => setForm({ ...form, username: e.target.value })} required autoComplete="off" spellCheck={false} /></label>
      <label>Passwort<input type="password" value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} required={!current || userChanged} autoComplete="new-password" placeholder={current ? "leer = gespeichertes Passwort bleibt" : ""} /></label>
      <p className="muted small">Das Passwort wird verschlüsselt gespeichert und nie wieder angezeigt.</p>
      <div className="row">
        <button type="submit" className="primary">Speichern</button>
        {onCancel && <button type="button" onClick={onCancel}>Abbrechen</button>}
      </div>
    </form>
  );
}

function GraphForm({ onSubmit, onCancel }: { onSubmit: (body: unknown) => void; onCancel: () => void }) {
  const [form, setForm] = useState({ displayName: "", tenantId: "", clientId: "", clientSecret: "", mailbox: "", ownAddresses: "", defaultSourcePlatform: "email" });
  const set = (key: keyof typeof form) => (e: { target: { value: string } }) => setForm({ ...form, [key]: e.target.value });
  return (
    <form
      className="stack inset"
      onSubmit={(e) => {
        e.preventDefault();
        onSubmit({ ...form, ownAddresses: form.ownAddresses.split(/[\s,]+/).filter(Boolean) });
      }}
    >
      <h4>Postfach verbinden</h4>
      <p className="muted small">Die Angaben stehen in Entra bei der App unter „Übersicht“ und „Zertifikate &amp; Geheimnisse“. Der Exchange-Admin muss den Zugriff vorher auf genau dieses Postfach beschränkt haben.</p>
      <label>Name<input placeholder="z. B. Kundenservice" value={form.displayName} onChange={set("displayName")} required /></label>
      <label>Postfach<input placeholder="service@firma.de" value={form.mailbox} onChange={set("mailbox")} required /></label>
      <label>Verzeichnis-ID (Mandant)<input placeholder="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx" value={form.tenantId} onChange={set("tenantId")} required /></label>
      <label>Anwendungs-ID (Client)<input placeholder="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx" value={form.clientId} onChange={set("clientId")} required /></label>
      <SecretField value={form.clientSecret} onChange={(v) => setForm({ ...form, clientSecret: v })} />
      <details className="more">
        <summary>Optional</summary>
        <label>Weitere eigene Absenderadressen (mit Komma)<input value={form.ownAddresses} onChange={set("ownAddresses")} /></label>
        <label>Plattform, wenn keine Regel passt<select value={form.defaultSourcePlatform} onChange={set("defaultSourcePlatform")}>{PLATFORMS.map((p) => <option key={p} value={p}>{PLATFORM_LABEL[p]}</option>)}</select></label>
      </details>
      <div className="row"><button type="submit" className="primary">Verbinden</button><button type="button" onClick={onCancel}>Abbrechen</button></div>
    </form>
  );
}

function HiddenField({ label, value, onChange }: { label: string; value: string; onChange: (v: string) => void }) {
  return <label>{label}<input type="password" value={value} onChange={(e) => onChange(e.target.value)} required autoComplete="off" spellCheck={false} /></label>;
}

function EbayForm({ onSubmit, onCancel }: { onSubmit: (body: unknown) => void; onCancel: () => void }) {
  const [form, setForm] = useState({ displayName: "eBay", clientId: "", clientSecret: "", ruName: "", sandbox: false });
  const set = (key: keyof typeof form) => (e: { target: { value: string } }) => setForm({ ...form, [key]: e.target.value });
  return (
    <form className="stack inset" onSubmit={(e) => { e.preventDefault(); onSubmit({ ...form, clientSecret: form.clientSecret.trim() });  }}>
      <h4>eBay verbinden</h4>
      <p className="muted small">Die Angaben stehen im eBay Developer Program unter „Application Keys“ (Production). Beim RuName als „Auth accepted URL“ eintragen: <code>{window.location.origin}/oauth/ebay/callback</code>. Danach mit dem Verkäuferkonto „Bei eBay anmelden“.</p>
      <label>Name<input value={form.displayName} onChange={set("displayName")} required /></label>
      <label>App ID (Client ID)<input value={form.clientId} onChange={set("clientId")} required autoComplete="off" /></label>
      <HiddenField label="Cert ID (Client Secret)" value={form.clientSecret} onChange={(v) => setForm({ ...form, clientSecret: v })} />
      <label>RuName<input value={form.ruName} onChange={set("ruName")} required autoComplete="off" /></label>
      <label className="row"><input type="checkbox" checked={form.sandbox} onChange={(e) => setForm({ ...form, sandbox: e.target.checked })} /> Sandbox (nur zum Ausprobieren)</label>
      <div className="row"><button type="submit" className="primary">Anlegen</button><button type="button" onClick={onCancel}>Abbrechen</button></div>
    </form>
  );
}

function KauflandForm({ onSubmit, onCancel }: { onSubmit: (body: unknown) => void; onCancel: () => void }) {
  const [form, setForm] = useState({ displayName: "Kaufland", clientKey: "", secretKey: "", storefronts: "" });
  const set = (key: keyof typeof form) => (e: { target: { value: string } }) => setForm({ ...form, [key]: e.target.value });
  return (
    <form className="stack inset" onSubmit={(e) => { e.preventDefault(); onSubmit({ ...form, clientKey: form.clientKey.trim(), secretKey: form.secretKey.trim(), storefronts: form.storefronts.split(/[\s,]+/).filter(Boolean) });  }}>
      <h4>Kaufland verbinden</h4>
      <p className="muted small">Die Schlüssel stehen im Kaufland Seller Portal unter Einstellungen → API. Bestehende Schlüssel einfach kopieren, nicht neu erzeugen, sonst hören andere Programme damit auf. Tickets werden höchstens alle 5 Minuten abgefragt.</p>
      <label>Name<input value={form.displayName} onChange={set("displayName")} required /></label>
      <label>Client Key<input value={form.clientKey} onChange={set("clientKey")} required autoComplete="off" spellCheck={false} /></label>
      <HiddenField label="Secret Key" value={form.secretKey} onChange={(v) => setForm({ ...form, secretKey: v })} />
      <label>Storefronts (leer = alle, z. B. de)<input value={form.storefronts} onChange={set("storefronts")} /></label>
      <div className="row"><button type="submit" className="primary">Verbinden</button><button type="button" onClick={onCancel}>Abbrechen</button></div>
    </form>
  );
}

/** New keys for an existing marketplace connection. Stored values are never shown; empty optional fields keep them. */
function CredentialsForm({ kind, onSubmit, onCancel }: { kind: ChannelKind; onSubmit: (body: Record<string, string>) => void; onCancel: () => void }) {
  const [form, setForm] = useState<Record<string, string>>({});
  const set = (key: string) => (v: string) => setForm({ ...form, [key]: v });
  const text = (label: string, key: string) => <label>{label}<input value={form[key] ?? ""} onChange={(e) => set(key)(e.target.value)} autoComplete="off" spellCheck={false} /></label>;
  return (
    <form className="stack inset" onSubmit={(e) => { e.preventDefault(); onSubmit(Object.fromEntries(Object.entries(form).map(([k, v]) => [k, v.trim()]).filter(([, v]) => v))); }}>
      <h4>Zugangsdaten ändern</h4>
      {kind === "kaufland_tickets" && <>
        <p className="muted small">Die Schlüssel stehen im Kaufland Seller Portal unter Einstellungen → API. Die gespeicherten Schlüssel werden ersetzt, Fälle und Einstellungen bleiben erhalten.</p>
        <HiddenField label="Client Key" value={form.clientKey ?? ""} onChange={set("clientKey")} />
        <HiddenField label="Secret Key" value={form.secretKey ?? ""} onChange={set("secretKey")} />
      </>}
      {kind === "mirakl_inbox" && <>
        <p className="muted small">Der API-Schlüssel steht im Mirakl-Backoffice oben rechts unter dem Benutzer → API-Schlüssel. Fälle und Einstellungen bleiben erhalten.</p>
        <HiddenField label="API-Schlüssel" value={form.apiKey ?? ""} onChange={set("apiKey")} />
      </>}
      {kind === "ebay_messages" && <>
        <p className="muted small">Aus dem eBay Developer Program unter „Application Keys“ (Production). Leere Felder behalten den gespeicherten Wert. Mit einer neuen App ID muss sich das Verkäuferkonto danach neu bei eBay anmelden.</p>
        {text("App ID (Client ID, leer = unverändert)", "clientId")}
        <HiddenField label="Cert ID (Client Secret)" value={form.clientSecret ?? ""} onChange={set("clientSecret")} />
        {text("RuName (leer = unverändert)", "ruName")}
      </>}
      <div className="row"><button type="submit" className="primary">Speichern</button><button type="button" onClick={onCancel}>Abbrechen</button></div>
    </form>
  );
}

function MiraklForm({ platform, name, more, onSubmit, onCancel }: { platform: string; name: string; more?: boolean; onSubmit: (body: unknown) => void; onCancel: () => void }) {
  // A further account (another shop or client at the same marketplace) needs its own name to tell the cases apart.
  const [form, setForm] = useState({ displayName: more ? "" : name, baseUrl: "", apiKey: "", shopId: "" });
  const set = (key: keyof typeof form) => (e: { target: { value: string } }) => setForm({ ...form, [key]: e.target.value });
  return (
    <form className="stack inset" onSubmit={(e) => { e.preventDefault(); onSubmit({ ...form, platform, apiKey: form.apiKey.trim(), shopId: form.shopId.trim() || undefined });  }}>
      <h4>{more ? `Weiteres ${name}-Konto verbinden` : `${name} verbinden`}</h4>
      {more && <p className="muted small">Für einen zweiten Shop oder Mandanten bei {name}. Jedes Konto wird für sich abgerufen, im Fall steht der Name des Kontos. Liegen beide Shops unter demselben Benutzer und Schlüssel, bei jedem die Shop-ID eintragen.</p>}
      <p className="muted small">{name} läuft auf Mirakl. Adresse und API-Schlüssel stehen im Mirakl-Backoffice oben rechts unter dem Benutzer → API-Schlüssel. Gelesen wird automatisch beim Öffnen von SupportX, danach alle 10 Min., solange der Posteingang offen ist, und per Klick auf „Jetzt abrufen“.</p>
      <label>Name<input value={form.displayName} placeholder={more ? `z. B. ${name} Österreich` : undefined} onChange={set("displayName")} required /></label>
      <label>Adresse der Instanz<input placeholder="https://….mirakl.net" value={form.baseUrl} onChange={set("baseUrl")} required /></label>
      <HiddenField label="API-Schlüssel" value={form.apiKey} onChange={(v) => setForm({ ...form, apiKey: v })} />
      <label>Shop-ID (nur bei mehreren Shops)<input value={form.shopId} onChange={set("shopId")} /></label>
      <div className="row"><button type="submit" className="primary">Verbinden</button><button type="button" onClick={onCancel}>Abbrechen</button></div>
    </form>
  );
}


interface DesignReading { theme: unknown; found: Array<{ field: string; label: string; value: string }>; warnings: string[]; css: string }
interface WorkspaceThemeInfo { custom: { productName?: string; colors: Record<string, string>; fonts: { sans?: string; mono?: string }; radius?: number } | null; logoUrl: string | null }
const MAX_LOGO = 300_000;
const PREVIEW_STYLE = "ws-theme-preview";

/** Shows a look on the whole page without saving it; null removes the preview. */
function showPreview(css: string | null) {
  document.getElementById(PREVIEW_STYLE)?.remove();
  if (css === null) return;
  const el = document.createElement("style");
  el.id = PREVIEW_STYLE;
  el.textContent = css;
  document.head.appendChild(el);
}

/** Look of this workspace from an uploaded DESIGN.md and logo: preview on the page first, active only after "Übernehmen". */
function DesignCard({ base, owner }: { base: string; owner: boolean }) {
  const [info, setInfo] = useState<WorkspaceThemeInfo>({ custom: null, logoUrl: null });
  const [reading, setReading] = useState<DesignReading | null>(null);
  const [fileName, setFileName] = useState("");
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const current = info.custom;
  const reload = useCallback(async () => {
    const t = await api<WorkspaceThemeInfo>("GET", `${base}/theme`).catch(() => ({ custom: null, logoUrl: null }));
    setInfo({ custom: t.custom, logoUrl: t.logoUrl });
  }, [base]);
  useEffect(() => void reload(), [reload]);
  // Leaving the settings ends an unsaved preview.
  useEffect(() => () => showPreview(null), []);
  const changed = () => window.dispatchEvent(new Event("supportx-theme"));

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setMessage(null);
    try { await fn(); } catch (err) { setMessage({ ok: false, text: (err as Error).message }); } finally { setBusy(false); }
  };
  const onFile = (file: File | undefined) => {
    if (!file) return;
    if (file.size > 200_000) return setMessage({ ok: false, text: "Die Datei ist zu groß (höchstens 200 KB)." });
    setFileName(file.name);
    void run(async () => {
      const r = await api<DesignReading>("POST", `${base}/design/preview`, { text: await file.text() });
      setReading(r);
      showPreview(r.found.length > 0 ? r.css : null);
    });
  };
  const discard = () => { showPreview(null); setReading(null); };
  const onLogo = (file: File | undefined) => {
    if (!file) return;
    if (file.size > MAX_LOGO) return setMessage({ ok: false, text: "Das Logo ist zu groß (höchstens 300 KB)." });
    void run(async () => {
      await api("PUT", `${base}/logo`, { base64: await readBase64(file) });
      await reload();
      changed();
      setMessage({ ok: true, text: "Logo übernommen. Es steht jetzt oben links." });
    });
  };
  const parts = [
    current ? `${Object.keys(current.colors).length} Farben` : null,
    current?.fonts.sans ? current.fonts.sans.split(",")[0]!.replace(/"/g, "") : null,
    info.logoUrl ? "eigenes Logo" : null,
  ].filter(Boolean);
  const summary = parts.length ? `Eigenes Design aktiv · ${parts.join(" · ")}` : "Standard-Design";
  const swatches = (found: DesignReading["found"]) => (
    <ul className="design-found">
      {found.map((f) => (
        <li key={f.field}>
          {f.field.startsWith("colors.") && <i className="swatch" style={{ background: f.value }} aria-hidden="true" />}
          <span>{f.label}</span>
          <code>{f.value}</code>
        </li>
      ))}
    </ul>
  );

  return (
    <section className="card">
      <h3>Design</h3>
      <p className="muted small">{summary}</p>
      <p className="muted small">Lade eine DESIGN.md hoch, damit SupportX zu deinem Auftritt passt. SupportX liest daraus Farben (als #rrggbb mit Rolle, z. B. „Hintergrund: #ffffff“), Schriften, den Eckenradius und den Namen oben links. Am einfachsten: Vorlage herunterladen, Werte ändern, wieder hochladen. Vor dem Übernehmen siehst du die ganze Seite im neuen Design. Schlecht lesbare Farbpaare werden nicht übernommen.</p>
      <div className="row">
        {owner && (
          <label className="file-pick">
            <input type="file" accept=".md,.markdown,.txt,text/markdown,text/plain" disabled={busy} onChange={(e) => { onFile(e.target.files?.[0]); e.target.value = ""; }} />
            <span className="button">DESIGN.md hochladen</span>
          </label>
        )}
        <a className="button" href={`${base}/design.md`} download>{current ? "Aktuelles Design herunterladen" : "Vorlage herunterladen"}</a>
      </div>
      {reading && (
        <div className="design-preview">
          <h4>Erkannt in {fileName}</h4>
          {reading.found.length > 0 && <p className="small design-live" role="status">Vorschau: Die Seite zeigt gerade dieses Design. Gespeichert wird es erst mit „Übernehmen“.</p>}
          {reading.found.length > 0 && swatches(reading.found)}
          {reading.warnings.map((w) => <p key={w} className="small warn-text">{w}</p>)}
          <div className="row">
            {reading.found.length > 0 && <button className="primary" disabled={busy} onClick={() => void run(async () => {
              const r = await api<{ warnings: string[] }>("PUT", `${base}/design`, reading.theme);
              setReading(null);
              await reload();
              changed();
              showPreview(null);
              setMessage({ ok: true, text: r.warnings.length ? `Übernommen. ${r.warnings.join(" ")}` : "Übernommen. Das Design gilt jetzt für diesen Arbeitsbereich." });
            })}>Übernehmen</button>}
            <button disabled={busy} onClick={discard}>Verwerfen</button>
          </div>
        </div>
      )}
      <div className="design-logo">
        <h4>Logo</h4>
        {info.logoUrl ? <img className="logo-preview" src={info.logoUrl} alt="Eigenes Logo" /> : <p className="muted small">Kein eigenes Logo. Oben links steht der Name.</p>}
        {owner && (
          <div className="row">
            <label className="file-pick">
              <input type="file" accept="image/png,image/jpeg,image/webp" disabled={busy} onChange={(e) => { onLogo(e.target.files?.[0]); e.target.value = ""; }} />
              <span className="button">{info.logoUrl ? "Anderes Logo hochladen" : "Logo hochladen"}</span>
            </label>
            {info.logoUrl && <button disabled={busy} onClick={() => void run(async () => {
              await api("DELETE", `${base}/logo`);
              await reload();
              changed();
              setMessage({ ok: true, text: "Logo entfernt." });
            })}>Logo entfernen</button>}
          </div>
        )}
        <p className="muted small">PNG, JPG oder WebP, höchstens 300 KB. Am besten quer, mit durchsichtigem Hintergrund.</p>
      </div>
      {owner && (current || info.logoUrl) && !reading && (
        <div className="row">
          <button disabled={busy} onClick={() => void run(async () => {
            await api("DELETE", `${base}/design`);
            await reload();
            changed();
            setMessage({ ok: true, text: "Standard-Design wiederhergestellt." });
          })}>Auf Standard zurücksetzen</button>
        </div>
      )}
      {message && <p className={message.ok ? "small ok-text" : "small error"} role="status">{message.text}</p>}
      <p className="muted small">Gilt für alle in diesem Arbeitsbereich, sobald sie die Seite neu laden.</p>
    </section>
  );
}

interface DocumentRow { id: string; name: string; size: number; created_at: string }
const MAX_PDF = 3 * 1024 * 1024;
const fmtSize = (bytes: number) => (bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1).replace(".", ",")} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`);

function readBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).replace(/^data:[^,]*,/, ""));
    reader.onerror = () => reject(new Error("Die Datei konnte nicht gelesen werden."));
    reader.readAsDataURL(file);
  });
}

/** PDFs kept ready to attach to replies, e.g. the return instructions. */
const AUTO_INVOICE: Record<"off" | "draft" | "send", string> = {
  off: "Aus: nur auf Klick „Rechnung senden“",
  draft: "Automatisch vorbereiten: Rechnung anhängen, Senden per Klick",
  send: "Automatisch senden, wenn nichts dagegen spricht",
};

/** Customer asks for the invoice: what SupportX does on its own (no AI, fixed template). */
/** Reply written on arrival, and learning from what the team sent. Both on by default. */
function LearningCard({ data, owner, onSave, onForget }: { data: SettingsData; owner: boolean; onSave: (body: unknown) => void; onForget: () => void }) {
  const preDraft = data.workspace.pre_draft ?? true;
  const learn = data.workspace.learn_from_replies ?? true;
  const learning = data.learning ?? { total: 0, edited: 0, byTopic: [] };
  const ai = data.workspace.ai_enabled && (data.workspace.has_ai_key || data.ai.provider === "claude");
  return (
    <section className="card">
      <h3>Antwortvorschläge und Lernen</h3>
      <label className="row"><input type="checkbox" checked={preDraft} disabled={!owner} onChange={(e) => onSave({ preDraft: e.target.checked })} /> Jede neue Kundenanfrage bekommt beim Eingang einen Antwortvorschlag</label>
      <p className="muted small">
        Der Vorschlag steht schon im Antwortfeld, wenn der Fall geöffnet wird. Gesendet wird nur per Klick. Ein Klick auf „Kunde hat recht“ und die anderen Entscheidungen schreibt ihn neu.
        {ai ? " Mit Claude kostet jeder Vorschlag Claude-Guthaben, meist 3 bis 6 Cent je Fall (Opus 5.5, mittlerer Denkaufwand)." : " Ohne Claude kommt er aus der Regelvorlage, ohne Kosten."}
      </p>
      <label className="row"><input type="checkbox" checked={learn} disabled={!owner} onChange={(e) => onSave({ learnFromReplies: e.target.checked })} /> Aus gesendeten Antworten lernen</label>
      <p className="muted small">
        Was ihr sendet, merkt sich SupportX je Thema und Entscheidung, auch was ihr am Vorschlag geändert habt. Neue Vorschläge in ähnlichen Fällen bekommen bis zu drei dieser Antworten als Vorbild. Namen, Adressen, E-Mails, Telefonnummern, Bestell- und Paketnummern, Links und die Signatur werden vorher ersetzt. Fakten nimmt Claude weiter nur aus der aktuellen Bestellung.
      </p>
      <p className="small">
        {learning.total === 0 ? "Noch keine gesendete Antwort gespeichert." : `${learning.total} gesendete Antworten gespeichert, davon ${learning.edited} von euch geändert oder selbst geschrieben: ${learning.byTopic.map((t) => `${INTENT_LABEL[t.topic] ?? t.topic} ${t.count}`).join(", ")}.`}
      </p>
      {owner && learning.total > 0 && <button className="link" onClick={onForget}>Gespeicherte Antworten löschen</button>}
    </section>
  );
}

function AutoInvoiceCard({ value, owner, onChange }: { value: "off" | "draft" | "send"; owner: boolean; onChange: (v: "off" | "draft" | "send") => void }) {
  return (
    <section className="card">
      <h3>Rechnungsanfragen</h3>
      <p className="muted small">Fragt ein Kunde nach seiner Rechnung, holt SupportX die Rechnungs-PDF der zugeordneten Bestellung aus weclapp und antwortet aus einer festen Vorlage, ohne KI-Kosten.</p>
      <label>Bei neuen Anfragen
        <select value={value} disabled={!owner} onChange={(e) => onChange(e.target.value as "off" | "draft" | "send")}>
          {Object.entries(AUTO_INVOICE).map(([k, label]) => <option key={k} value={k}>{label}</option>)}
        </select>
      </label>
      <p className="muted small">Automatisch gesendet wird nur, wenn die Bestellung eindeutig ist, die Rechnung als PDF vorliegt, der Kanal Dateien annimmt, der Versand für die Verbindung freigeschaltet ist und es keinen Hinweis gibt. Nennt der Kunde eine eigene Mailadresse, wird nichts automatisch gesendet und nie an diese Adresse. Gilt für Nachrichten ab jetzt, nicht für ältere.</p>
    </section>
  );
}

function DocumentsCard({ base, owner }: { base: string; owner: boolean }) {
  const [docs, setDocs] = useState<DocumentRow[] | null>(null);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const reload = useCallback(async () => {
    const r = await api<{ documents: DocumentRow[] }>("GET", `${base}/documents`).catch(() => ({ documents: [] }));
    setDocs(r.documents);
  }, [base]);
  useEffect(() => void reload(), [reload]);
  const run = async (fn: () => Promise<string>) => {
    setBusy(true);
    setMessage(null);
    try { setMessage({ ok: true, text: await fn() }); await reload(); } catch (err) { setMessage({ ok: false, text: (err as Error).message }); } finally { setBusy(false); }
  };
  const onFile = (file: File | undefined) => {
    if (!file) return;
    if (file.type && file.type !== "application/pdf") return setMessage({ ok: false, text: "Bitte nur PDF-Dateien hochladen." });
    if (file.size > MAX_PDF) return setMessage({ ok: false, text: `Die PDF ist zu groß (${fmtSize(file.size)}, höchstens 3 MB). Bitte verkleinern, z. B. beim Export „für Web“ wählen.` });
    void run(async () => {
      await api("POST", `${base}/documents`, { name: file.name, dataBase64: await readBase64(file) });
      return `${file.name} hinterlegt. Du kannst sie jetzt an Antworten hängen.`;
    });
  };
  const count = docs?.length ?? 0;
  return (
    <section className="card">
      <h3>Dokumente</h3>
      <p className="muted small">{count === 0 ? "Noch keine PDFs" : `${count} ${count === 1 ? "PDF" : "PDFs"} hinterlegt`}</p>
      <p className="muted small">Vorlagen, die ihr oft mitschickt, z. B. das Formular für Retouren. Im Fall wählst du sie unter der Antwort mit „aus Vorlage wählen“. Nur PDF, höchstens 3 MB je Datei und je Antwort.</p>
      {docs && docs.length > 0 && (
        <ul className="doc-list">
          {docs.map((d) => (
            <li key={d.id}>
              <a href={`${base}/documents/${d.id}`} download>{d.name}</a>
              <span className="muted small">{fmtSize(d.size)}</span>
              {owner && <button className="link" disabled={busy} onClick={() => { if (window.confirm(`„${d.name}“ aus der Liste entfernen?\n\nBereits freigegebene Antworten schicken sie trotzdem mit.`)) void run(async () => { await api("DELETE", `${base}/documents/${d.id}`); return `${d.name} entfernt.`; }); }}>entfernen</button>}
            </li>
          ))}
        </ul>
      )}
      {owner && (
        <label className="file-pick">
          <input type="file" accept="application/pdf,.pdf" disabled={busy} onChange={(e) => { onFile(e.target.files?.[0]); e.target.value = ""; }} />
          <span className="button">{busy ? "Lädt hoch …" : "PDF hochladen"}</span>
        </label>
      )}
      {message && <p className={message.ok ? "small ok-text" : "small error"} role="status">{message.text}</p>}
      <p className="muted small">Bei eBay gehen keine Dateien mit, dort bitte einen Link oder den Text verwenden.</p>
    </section>
  );
}

/** Hours per platform until a customer message should be answered; saved per field on leaving it. */
function DeadlinesCard({ value, owner, onSave }: { value: Record<string, number>; owner: boolean; onSave: (v: Record<string, number>) => Promise<void> }) {
  const current = (p: string) => value[p] ?? DEFAULT_REPLY_DEADLINES[p as keyof typeof DEFAULT_REPLY_DEADLINES] ?? 0;
  const [draft, setDraft] = useState<Record<string, string>>({});
  return (
    <section className="card">
      <h3>Antwortfristen</h3>
      <p className="muted small">Ab der ersten unbeantworteten Kundennachricht läuft die Frist. In der Liste zeigt eine Ampel die Restzeit (gelb ab der Hälfte, rot in den letzten Stunden), und was zuerst abläuft, steht oben. „Wartet“ und „Erledigt“ halten die Uhr an. Amazon erwartet 24 Stunden, auch am Wochenende.</p>
      <div className="deadline-grid">
        {DEADLINE_PLATFORMS.map((p) => (
          <label key={p} className="field"><span>{PLATFORM_LABEL[p] ?? p}</span>
            <span className="row">
              <input type="number" min={0} max={MAX_DEADLINE_HOURS} step={1} disabled={!owner} value={draft[p] ?? String(current(p))}
                onChange={(e) => setDraft({ ...draft, [p]: e.target.value })}
                onKeyDown={(e) => { if (e.key === "Escape") setDraft({ ...draft, [p]: String(current(p)) }); if (e.key === "Enter") (e.target as HTMLInputElement).blur(); }}
                onBlur={() => {
                  const raw = draft[p];
                  if (raw === undefined || raw === String(current(p))) return;
                  void onSave({ [p]: raw === "" ? 0 : Number(raw) }).then(() => setDraft((d) => { const n = { ...d }; delete n[p]; return n; }));
                }} />
              <span className="small muted">Std.</span>
            </span>
          </label>
        ))}
      </div>
      <p className="muted small">0 = keine Frist. Gilt sofort für alle offenen Fälle.</p>
    </section>
  );
}

interface SnippetRow { id: string; title: string; body: string; updated_at: string }

const SNIPPET_EXAMPLE = "Guten Tag {Name},\n\nvielen Dank für Ihre Nachricht zur Bestellung {Bestellnummer}. Ihr Paket hat die Sendungsnummer {Sendungsnummer}:\n{Trackinglink}\n\n{Signatur}";

/** Text blocks: written once, used in every case with data from weclapp, without AI. */
function SnippetsCard({ base, canEdit }: { base: string; canEdit: boolean }) {
  const [list, setList] = useState<SnippetRow[] | null>(null);
  const [editing, setEditing] = useState<{ id?: string; title: string; body: string } | null>(null);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => api<{ snippets: SnippetRow[] }>("GET", `${base}/snippets`).then((r) => setList(r.snippets), (e) => setMessage({ ok: false, text: (e as Error).message })), [base]);
  useEffect(() => void load(), [load]);
  const run = async (fn: () => Promise<unknown>, text: string) => {
    setBusy(true);
    setMessage(null);
    try {
      await fn();
      setMessage({ ok: true, text });
      setEditing(null);
      await load();
    } catch (e) {
      setMessage({ ok: false, text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="card">
      <h3>Textbausteine</h3>
      <p className="muted small">Antworten, die ihr oft schreibt. Im Fall unter „Antwort“ wählen oder in einen Entwurf einfügen. Platzhalter werden aus dem Fall und aus weclapp gefüllt, ohne KI-Kosten: {Object.entries(SNIPPET_PLACEHOLDERS).map(([k, v], i) => <span key={k}>{i ? ", " : ""}<code title={v}>{`{${k}}`}</code></span>)}. Fehlt ein Wert, bleibt der Platzhalter stehen und der Entwurf lässt sich erst nach dem Ausfüllen senden.</p>
      {list === null ? <p className="small muted">Lädt …</p> : list.length === 0 ? <p className="small muted">Noch keine Textbausteine.</p> : (
        <ul className="snippet-list">
          {list.map((sn) => (
            <li key={sn.id}>
              <div className="row wrap"><strong>{sn.title}</strong><span className="spacer" />
                {canEdit && <><button className="link" onClick={() => setEditing({ id: sn.id, title: sn.title, body: sn.body })}>bearbeiten</button>
                <button className="link" disabled={busy} onClick={() => { if (window.confirm(`Textbaustein „${sn.title}“ löschen?`)) void run(() => api("DELETE", `${base}/snippets/${sn.id}`), "Textbaustein gelöscht."); }}>löschen</button></>}
              </div>
              <div className="small muted ellipsis">{sn.body.split("\n").find((l) => l.trim() && !/^guten tag|^hallo/i.test(l.trim())) ?? sn.body}</div>
            </li>
          ))}
        </ul>
      )}
      {canEdit && !editing && <button onClick={() => setEditing({ title: "", body: SNIPPET_EXAMPLE })}>Textbaustein anlegen</button>}
      {canEdit && editing && (
        <form className="snippet-form" onSubmit={(e) => { e.preventDefault(); void run(() => api("POST", `${base}/snippets`, editing), editing.id ? "Textbaustein gespeichert." : "Textbaustein angelegt."); }}>
          <label className="field"><span>Name</span><input value={editing.title} maxLength={120} onChange={(e) => setEditing({ ...editing, title: e.target.value })} placeholder="z. B. Sendungsverfolgung" autoFocus /></label>
          <label className="field"><span>Text</span><textarea rows={8} value={editing.body} onChange={(e) => setEditing({ ...editing, body: e.target.value })} /></label>
          <div className="row wrap">
            <button type="submit" className="primary" disabled={busy || !editing.title.trim() || !editing.body.trim()}>Speichern</button>
            <button type="button" className="ghost" onClick={() => setEditing(null)}>Abbrechen</button>
          </div>
        </form>
      )}
      {message && <p className={message.ok ? "small notice ok" : "small error"}>{message.text}</p>}
      <p className="muted small">Gilt für alle im Team. Inhaber und Bearbeiter dürfen Textbausteine ändern.</p>
    </section>
  );
}

const AUTO_PARCEL: Record<"off" | "draft" | "send", string> = {
  off: "Aus: Antwort erst nach Entscheidung einer Person",
  draft: "Automatisch vorbereiten: Antwort mit Trackinglink, Senden per Klick",
  send: "Automatisch senden, wenn nichts dagegen spricht",
};

/** "Wo ist mein Paket?": fixed template with the tracking link from weclapp, no AI. */
function AutoParcelCard({ value, owner, onChange }: { value: "off" | "draft" | "send"; owner: boolean; onChange: (v: "off" | "draft" | "send") => void }) {
  return (
    <section className="card">
      <h3>Paketstatus-Anfragen</h3>
      <p className="muted small">Fragt ein Kunde, wo sein Paket ist, antwortet SupportX aus einer festen Vorlage mit Lieferstand und Trackinglink aus weclapp, ohne KI-Kosten. Das Anliegen erkennt SupportX beim Eingang; im Fall lässt es sich ändern.</p>
      <label>Bei neuen Anfragen
        <select value={value} disabled={!owner} onChange={(e) => onChange(e.target.value as "off" | "draft" | "send")}>
          {Object.entries(AUTO_PARCEL).map(([k, label]) => <option key={k} value={k}>{label}</option>)}
        </select>
      </label>
      <p className="muted small">Automatisch gesendet wird nur, wenn die Bestellung eindeutig ist, jede Lieferung einen Trackinglink hat, die Nachricht kein heikles Thema enthält (z. B. „nie angekommen“, Erstattung, Gesundheit), die Entwurfsprüfung keinen Hinweis hat und der Versand für den Kanal freigeschaltet ist. Sonst liegt die Antwort fertig im Fall und der Grund steht dabei. Gilt für Nachrichten ab jetzt.</p>
    </section>
  );
}
