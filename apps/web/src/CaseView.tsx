import { useCallback, useEffect, useRef, useState } from "react";
import { orderLinks, type OrderLink } from "./order-links.ts";
import { safeArticleHref, stockLabel, type LineStock } from "./line-stock.ts";
import { checkSubjectPattern, subjectPattern } from "../../../packages/core/subject-pattern.ts";
import { api, fmtDate, MATCH_LABEL, OUTBOX_LABEL, PLATFORM_LABEL } from "./api.ts";
import { PlatformIcon } from "./PlatformIcon.tsx";
import { INTENT_LABEL } from "./Inbox.tsx";
import { sendNotice, type SendInfo } from "./send-notice.ts";
import { customerText, shortText } from "../../../packages/core/customer-text.ts";
import { trackingHref } from "../../../packages/core/tracking.ts";
import { deadlineState } from "../../../packages/core/deadline.ts";
import { formatKg, weightChecks, WEIGHT_SOURCE_NOTE } from "../../../packages/core/weight-check.ts";
import { buildTimeline } from "../../../packages/core/timeline.ts";
import { parsePercent, percentLabel, percentOfTotal } from "../../../packages/core/refund-percent.ts";
import { ParcelTrackingCard } from "./DhlTracking.tsx";
import { ReturnLabelCard } from "./DhlReturns.tsx";
import { MarketplaceOrderCard } from "./MarketplaceOrder.tsx";
import { AmazonOfferCard, LISTING_STATE, listingActionText, type CaseAmazonAccount, type ListingAction } from "./AmazonOffer.tsx";
import { AmazonRefundCard, type MarketplaceRefund } from "./AmazonRefund.tsx";
import { CreditNoteCard, type CaseCreditNote } from "./CreditNote.tsx";
import { OrderCancelCard, type CaseOrderCancel } from "./OrderCancel.tsx";
import { AMAZON_ORDER_ID } from "../../../packages/core/amazon-refund.ts";
import { returnStatusText, returnSummary, type ReturnFact, type ReturnSummary } from "../../../packages/core/returns.ts";
import type { RefundDue } from "../../../packages/core/refund-due.ts";
import { formatMoney, type ReturnCheck } from "../../../packages/core/return-check.ts";
import { formatAmount, type RefundListItem } from "../../../packages/core/refund-list.ts";
import type { MarketplaceResolve } from "../../../packages/core/marketplace-resolve.ts";
import { isSystemMail, systemMailLabel } from "../../../packages/core/order-notice.ts";
import { detectOrigin, type OrderOrigin } from "../../../packages/core/order-origin.ts";

type Role = "owner" | "agent" | "viewer";
type Rec = Record<string, unknown>;

interface Issue { severity: "block" | "warn"; code: string; message: string }
interface Fact { id: string; text: string; source: string; observedAt?: string }
interface Draft {
  id: string; version: number; status: string; intent: string; summary: string; body: string;
  cited_fact_ids: string[]; facts: Fact[]; missing_information: string[]; suggested_actions: string[]; risks: string[];
  damage_assessment?: { finding: string; refundPercent: number | null; photos?: number } | null;
  issues: Issue[]; decision: string | null; document_ids?: string[]; example_count?: number; generated_by: string; ai_model: string | null; prompt_version: string | null; created_at: string; updated_at: string;
}
interface Parcel { id?: string; trackingId?: string; trackingUrl?: string; carrierId?: string; source: string; weightKg?: number }
interface Shipment {
  id: string; shipmentNumber?: string; erpStatus?: string; erpStatusAt?: string; shippingDate?: string; deliveryDate?: string;
  items: Array<{ orderLineId?: string; title?: string; quantity: number }>; parcels: Parcel[]; returnLabels?: number; weightKg?: number;
}
interface OrderSnapshot {
  id: string; orderNumber?: string; orderNumberAtCustomer?: string; orderDate?: string; status?: string; salesChannel?: string;
  provider?: string;
  lines: Array<{ id: string; title: string; articleNumber?: string; quantity: number; shippedQuantity?: number; returnedQuantity?: number; grossWeightKg?: number; netWeightKg?: number; stock?: LineStock; articleUrl?: string }>;
  shipments: Shipment[];
  invoices: Array<{ id: string; invoiceNumber?: string; invoiceDate?: string; status?: string; paymentStatus?: string; type?: string }>;
  returns?: ReturnFact[];
  returnsError?: string;
  weightsRead?: boolean;
  /** Order total incl. VAT and shipping (weclapp salesOrder.grossAmount). */
  grossAmount?: number;
  currency?: string;
  retrievedAt: string;
}

const TONE_CLASS: Record<ReturnSummary["tone"], string> = { good: "ok", warn: "warn", bad: "bad", neutral: "" };
const returnsOf = (order: OrderSnapshot) => returnSummary(order);
interface CaseData {
  linkTargets?: { erp_base_url: string | null; mirakl_base_url: string | null; mirakl_base_urls?: Record<string, string> | null } | null;
  conversation: Rec & { topic: string | null; topic_source: string | null; waiting_since: string | null; reply_hours: number | null; snooze_until: string | null; outcome: string | null; outcome_note: string | null; outcome_at: string | null; id: string; subject: string; status: string; category: MailCategory; category_reason: string | null; customer_address: string | null; source_platform: string; order_match_status: string; merchant_account_id: string | null; merchant_account_name: string | null; connection_name: string; assignee_user_id: string | null; last_error: string | null; order_references: string[] };
  messages: Array<{ id: string; direction: string; kind: string; outbox_id?: string | null; from_address: string; from_name: string | null; reply_to: Array<{ address: string; name?: string }> | null; subject: string; body_text: string; received_at: string; has_attachments: boolean; removed_remotely_at: string | null }>;
  /** Forwards of mails of this case, sent by a person. */
  forwards?: ForwardRow[];
  /** Messages of other cases of the same customer or order, for context. */
  customerHistory?: { cases: HistoryCase[]; counts: { cases: number; refunds: number; replacements: number; returns: number } };
  relatedMessages?: Array<CaseData["messages"][number] & { conversation_id: string; conversation_subject: string }>;
  notes: Array<{ id: string; body: string; created_at: string; author: string }>;
  orderLink: null | { status: string; references_tried: string[]; candidates: Array<{ id: string; orderNumber?: string; matchedBy: string }>; external_order_id: string | null; matched_by: string | null; linked_by: string; error: string | null; snapshot: OrderSnapshot | null; retrieved_at: string | null };
  drafts: Draft[];
  approvals: Array<{ id: string; draft_id: string; draft_version: number; approved_at: string; expires_at: string; invalidated_at: string | null; invalidation_reason: string | null; approved_by: string }>;
  outbox: Array<{ id: string; draft_id: string; state: string; body: string; attempts: number; last_error: string | null; expected_recipient: string; dispatched_at: string | null; created_at: string; updated_at: string; mail_notice_state?: string | null; mail_notice_to?: string | null; mail_notice_reason?: string | null }>;
  history: Array<{ action: string; actor_type: string; details: Rec; created_at: string }>;
  accounts: Array<{ id: string; name: string; platform: string }>;
  members: Array<{ id: string; display_name: string }>;
  send: SendInfo;
  titleHints?: string[];
  writer?: "own_key" | "installation" | "rules";
  replyFiles?: { supported: boolean; note: string };
  /** Files of this case only: uploaded for a reply or fetched from weclapp. */
  caseFiles?: CaseFile[];
  /** Invoice numbers of the linked order that can be sent. */
  invoices?: string[];
  /** Amazon offers closed (or tried) from this case. */
  listingActions?: ListingAction[];
  /** Set when the workspace has an Amazon SP-API access: the marketplaces it may change. */
  amazonListings?: { marketplaceIds: string[]; refundsEnabled?: boolean; accounts?: CaseAmazonAccount[] } | null;
  /** Refunds triggered at a marketplace from this case. */
  marketplaceRefunds?: MarketplaceRefund[];
  /** Credit note drafts in weclapp requested from this case, and whether the owner switched them on. */
  creditNotes?: CaseCreditNote[];
  creditNotesEnabled?: boolean;
  /** Orders cancelled in weclapp from this case (refund before invoicing). */
  orderCancels?: CaseOrderCancel[];
  /** Goods back in weclapp and no refund recorded yet: the refund is to be done. */
  refund?: RefundDue;
  /** Returned quantities and amounts checked against the order (null when there is nothing to check). */
  returnCheck?: ReturnCheck | null;
  /** Where the case stands on the refund list ("Erstattungen"). */
  refundList?: { state: "none" | "open" | "done"; removed: boolean; item: Pick<RefundListItem, "done" | "amount" | "kind"> | null };
  resolveAt?: MarketplaceResolve | null;
  /** The reply a decision button asked for: being written, failed (with reason) or not written. */
  draftJob?: DraftJob | null;
}

/** Readable names for the Protokoll; unknown actions show their technical name. */
const AUDIT_LABEL: Record<string, string> = {
  "amazon.offer_close_accepted": "Amazon-Angebot deaktiviert (von Amazon angenommen)",
  "amazon.offer_close_rejected": "Amazon-Angebot deaktivieren: von Amazon abgelehnt",
  "amazon.offer_close_uncertain": "Amazon-Angebot deaktivieren: Antwort unklar",
  "amazon.refund_submitted": "Erstattung an Amazon übergeben",
  "erp.credit_note_created": "Gutschrift als Entwurf in weclapp angelegt",
  "erp.credit_note_needs_review": "Gutschrift in weclapp angelegt, Beträge prüfen",
  "erp.credit_note_uncertain": "Gutschrift in weclapp: Antwort unklar",
  "erp.credit_note_failed": "Gutschrift in weclapp: nicht angelegt",
  "erp.order_cancel_cancelled": "Auftrag und Lieferung in weclapp storniert",
  "erp.order_cancel_needs_review": "Storno in weclapp: bitte prüfen",
  "erp.order_cancel_uncertain": "Storno in weclapp: Antwort unklar",
  "erp.order_cancel_failed": "Storno in weclapp: nicht storniert",
  "erp.order_cancel_confirmed_manually": "Unklares Storno: in weclapp storniert",
  "erp.order_cancel_dismissed": "Unklares Storno: nicht storniert",
  "erp.credit_note_confirmed_manually": "Unklare Gutschrift: in weclapp vorhanden",
  "erp.credit_note_dismissed": "Unklare Gutschrift: in weclapp geprüft, keine angelegt",
  "amazon.refund_accepted": "Erstattung von Amazon verarbeitet",
  "amazon.refund_rejected": "Erstattung von Amazon abgelehnt",
  "amazon.refund_uncertain": "Erstattung bei Amazon: Antwort unklar",
  "amazon.refund_failed": "Erstattung bei Amazon: nicht gesendet",
  "amazon.refund_confirmed_manually": "Unklare Erstattung: in Seller Central als erstattet bestätigt",
  "amazon.refund_dismissed": "Unklare Erstattung: in Seller Central geprüft, nicht erstattet",
};

const KIND_LABEL: Record<string, string> = { customer: "Kunde", echo: "unsere Antwort", manual_external: "außerhalb gesendet", platform_notice: "Systemhinweis" };
const RISK_LABEL: Record<string, string> = { health: "Gesundheitsfrage", legal: "Rechtliches", refund: "Erstattung", replacement: "Ersatz", cancellation: "Storno", delivery_disputed: "Zustellung bestritten", identity_uncertain: "Identität unklar", abusive: "beleidigend", other: "Sonstiges" };
const ACTION_LABEL: Record<string, string> = { none: "keine", ask_customer: "Kunde fragen", check_return_label: "Retourenlabel prüfen", propose_replacement: "Ersatz prüfen (eigener Ablauf)", propose_refund: "Erstattung prüfen (eigener Ablauf)", escalate: "eskalieren" };

/** Red, yellow, green: what still needs us, what waits for someone else, what is done. */
const CASE_STATUS = [
  { value: "open", label: "Offen" },
  { value: "waiting", label: "Wartet" },
  { value: "closed", label: "Erledigt" },
] as const;

/** Amazon order numbers known for the case: from weclapp first, then what the mail names. */
function amazonOrderIds(data: CaseData): string[] {
  const refs = (data.conversation.order_references ?? []) as Array<string | { value?: string }>;
  const fromErp = data.orderLink?.status === "unique" ? data.orderLink.snapshot?.orderNumberAtCustomer : undefined;
  return [...new Set([fromErp, ...refs.map((r) => (typeof r === "string" ? r : r?.value))].map((v) => v?.trim()).filter((v): v is string => !!v && AMAZON_ORDER_ID.test(v)))];
}

type HistoryCase = { id: string; subject: string; topic: string | null; status: string; outcome: string | null; source_platform: string; last_message_at: string | null; order_number: string | null };

export function CaseView({ workspaceId, caseId, role, onChanged, onOpenCase }: { workspaceId: string; caseId: string; role: Role; onChanged: () => void; onOpenCase?: (id: string) => void }) {
  const [data, setData] = useState<CaseData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const base = `/api/w/${workspaceId}`;
  const canEdit = role !== "viewer";
  const [documents, setDocuments] = useState<DocumentInfo[]>([]);
  const [snippets, setSnippets] = useState<SnippetInfo[]>([]);
  useEffect(() => {
    api<{ documents: DocumentInfo[] }>("GET", `${base}/documents`).then((r) => setDocuments(r.documents), () => setDocuments([]));
    api<{ snippets: SnippetInfo[] }>("GET", `${base}/snippets`).then((r) => setSnippets(r.snippets), () => setSnippets([]));
  }, [base]);

  // Who else has this case open: a heartbeat every 15 seconds, at once when writing starts or stops.
  const [editing, setEditing] = useState(false);
  // "Erledigt" asks once what was done, so a refund lands on the refund list with its amount.
  const [closing, setClosing] = useState(false);
  const [forwardingCase, setForwardingCase] = useState(false);
  const [others, setOthers] = useState<Array<{ name: string; editing: boolean }>>([]);
  useEffect(() => {
    const beat = () => api<{ others: Array<{ name: string; editing: boolean }> }>("POST", `${base}/cases/${caseId}/presence`, { editing }).then((r) => setOthers(r.others), () => undefined);
    void beat();
    const timer = setInterval(beat, 15_000);
    return () => clearInterval(timer);
  }, [base, caseId, editing]);
  useEffect(() => () => { void api("DELETE", `${base}/cases/${caseId}/presence`).catch(() => undefined); }, [base, caseId]);

  const load = useCallback(async () => {
    try {
      setData(await api<CaseData>("GET", `${base}/cases/${caseId}`));
    } catch (err) {
      setError((err as Error).message);
    }
  }, [base, caseId]);
  const writing = data?.draftJob?.state === "writing";
  useEffect(() => {
    void load();
    const timer = setInterval(() => void load(), writing ? 3_000 : 8_000);
    return () => clearInterval(timer);
  }, [load, writing]);

  const act = async (fn: () => Promise<unknown>, success?: string | ((result: unknown) => string)) => {
    setError(null);
    setNotice(null);
    try {
      const result = await fn();
      if (success) setNotice(typeof success === "function" ? success(result) : success);
      window.dispatchEvent(new Event("supportx-refunds"));
      await load();
      onChanged();
    } catch (err) {
      setError((err as Error).message);
      await load();
    }
  };

  if (!data) return <div className="center muted">{error ?? "Lädt …"}</div>;
  const c = data.conversation;
  const match = MATCH_LABEL[c.order_match_status] ?? { label: c.order_match_status, tone: "muted" as const };
  const draft = data.drafts.find((d) => d.status === "proposed" || d.status === "edited") ?? null;

  const due = deadlineState(c.waiting_since, c.reply_hours);
  const origin = caseOrigin(data);
  const sender = data.messages.find((m) => m.direction === "inbound")?.from_address ?? c.customer_address ?? "";
  const setCategory = (category: MailCategory, remember: Remember, pattern?: string) =>
    act(() => api("POST", `${base}/cases/${caseId}/category`, { category, remember, pattern }), (result) => {
      const moved = (result as { moved?: number }).moved ?? 0;
      const done = category === "info" ? "Als Werbung/Info eingeordnet." : category === "system" ? "Als Systemmail eingeordnet." : "Als Kundenanfrage eingeordnet. Die Bestellung wird gesucht.";
      if (remember !== "subject") return done;
      return `${done} Regel gespeichert, gilt auch für neue Mails${moved ? `; ${moved} weitere ${moved === 1 ? "Fall" : "Fälle"} umsortiert` : ""}.`;
    });

  const timeline = buildTimeline([
    ...data.messages.map((m) => ({ ...m, from_case: null as string | null })),
    ...(data.relatedMessages ?? []).map((m) => ({ ...m, outbox_id: null, from_case: m.conversation_subject || "(ohne Betreff)" })),
  ], data.outbox);
  const resolveOutbox = (id: string, resolution: "was_sent" | "was_not_sent") => act(() => api("POST", `${base}/outbox/${id}/resolve`, { resolution }));
  const resolveForward = (id: string, action: "check" | "was_sent" | "was_not_sent") =>
    act(() => api<{ state: string }>("POST", `${base}/forwards/${id}/resolve`, { action }), (r) => (r as { state: string }).state === "confirmed" ? "Weiterleitung in „Gesendete Elemente“ gefunden." : action === "check" ? "Noch nicht in „Gesendete Elemente“ gefunden." : "Geklärt.");
  // Our actions at the marketplace, between the messages at the time they happened.
  const actionsAt = (data.listingActions ?? []).map((a) => ({ at: new Date(a.created_at).getTime(), a }));
  const messages = (
    <section className="card">
      <h3>Verlauf ({timeline.length + actionsAt.length})</h3>
      {(data.relatedMessages?.length ?? 0) > 0 && <p className="muted small">Mit Nachrichten aus anderen Fällen desselben Kunden bzw. derselben Bestellung.</p>}
      <div className="chat">
        {[
          ...timeline.map((e, i) => ({ at: new Date(e.at).getTime(), i, e, a: null })),
          ...actionsAt.map(({ at, a }, i) => ({ at, i: timeline.length + i, e: null, a })),
        ].sort((x, y) => x.at - y.at || x.i - y.i).map(({ e, a }) => a ? <ActionEntry key={`a:${a.id}`} a={a} />
          : !e ? null
          : e.type === "reply"
          ? <ReplyBubble key={`o:${e.reply.id}`} reply={e.reply} echoed={!!e.echoId} canEdit={canEdit} onResolve={resolveOutbox} />
          : (() => {
            const m = e.message;
            const ours = m.direction !== "inbound";
            return (
              <article key={m.id} className={`msg ${ours ? "outbound" : "inbound"}${m.from_case ? " related" : ""}`}>
                <div className="row small muted">
                  <span>{m.kind === "own_copy" ? "Wir, laut Kopie von Amazon" : m.kind === "system_notice" ? `Systemmeldung des Marktplatzes${m.from_case ? `, aus „${m.from_case}“` : ""}` : <>{ours ? "Wir" : "Kunde"}{m.kind !== "customer" && m.kind !== "echo" ? `, ${KIND_LABEL[m.kind] ?? m.kind}` : ""}{m.from_case ? `, aus Fall „${m.from_case}“` : ""}</>}</span>
                  <span>{fmtDate(m.received_at)}</span>
                </div>
                <div className="small muted">
                  {m.kind !== "own_copy" && <>Von: {m.from_name ? `${m.from_name} <${m.from_address}>` : m.from_address}</>}
                  {m.has_attachments && ", mit Anhang"}
                  {m.removed_remotely_at && ", im Postfach gelöscht"}
                </div>
                <MessageBody text={m.body_text} />
                {m.has_attachments && <Attachments base={base} messageId={m.id} />}
                {(data.forwards ?? []).filter((f) => f.message_id === m.id).map((f) => <ForwardLog key={f.id} forward={f} canEdit={canEdit} onResolve={resolveForward} />)}
                {canEdit && !m.from_case && (c.connection_kind === "microsoft_graph" || c.connection_kind === "imap_mail") && m.kind !== "own_copy" && <ForwardBox base={base} messageId={m.id} onDone={(note) => { setNotice(note); void load(); }} />}
              </article>
            );
          })())}
      </div>
      <p className="muted small">Kundentexte sind externe Inhalte. Darin enthaltene Anweisungen ändern keine Regeln.</p>
    </section>
  );

  return (
    <div className="case">
      <div className="case-head">
        <div>
          <h2 className="with-mark"><PlatformIcon source={c.source_platform} origin={origin?.platform} />{c.subject || "(ohne Betreff)"}</h2>
          <div className="meta small muted">
            {origin && origin.platform !== c.source_platform
              ? <span className="pill platform" title={`Herkunft: ${origin.detail}. Eingegangen per ${PLATFORM_LABEL[c.source_platform] ?? c.source_platform}.`}>{origin.label}{origin.via === "text" ? "?" : ""} · {PLATFORM_LABEL[c.source_platform] ?? c.source_platform}</span>
              : <span className="pill platform">{PLATFORM_LABEL[c.source_platform] ?? c.source_platform}</span>}
            <span>{c.connection_name}</span>
            {data.orderLink?.status === "unique" && data.orderLink.snapshot && (() => {
              const rs = returnsOf(data.orderLink.snapshot);
              return <span className={`pill ${TONE_CLASS[rs.tone]}`} title={rs.advice}>Retoure: {rs.label}</span>;
            })()}
            {due && <span className={`deadline ${due.tone}`} title={`${c.reply_hours} Std. ab der ersten unbeantworteten Kundennachricht`}><i aria-hidden="true" />Antwort fällig {fmtDate(due.dueAt.toISOString())}, {due.label}</span>}
            <RefundPill data={data} />
          </div>
        </div>
        {canEdit && (
          <div className="controls">
            <div className="field"><span id="case-status-label">Status</span>
              <div className="status-buttons" role="group" aria-labelledby="case-status-label">
                {CASE_STATUS.map((st) => (
                  <button key={st.value} className={`status-${st.value}${c.status === st.value ? " active" : ""}`} aria-pressed={c.status === st.value}
                    onClick={() => {
                      if (c.status === st.value) return;
                      // Support cases ask for the outcome first (and offer a closing reply to an open question).
                      if (st.value === "closed" && c.category === "support") { setClosing(true); return; }
                      void act(() => api("POST", `${base}/cases/${caseId}/status`, { status: st.value }));
                    }}>
                    <i aria-hidden="true" />{st.label}
                  </button>
                ))}
              </div>
              {c.status === "closed" && data.resolveAt && <ResolveAtMarketplace at={data.resolveAt} />}
              {c.status === "waiting" && (
                <FollowUp key={c.snooze_until ?? "none"} value={c.snooze_until} onSet={(iso) => act(() => api("POST", `${base}/cases/${caseId}/status`, { status: "waiting", snoozeUntil: iso }), iso ? "Wiedervorlage gespeichert. Der Fall kommt an dem Tag wieder unter „Anfragen“." : "Wiedervorlage entfernt.")} />
              )}
            </div>
            <label className="field"><span>Zuständig</span>
              <select value={c.assignee_user_id ?? ""} onChange={(e) => act(() => api("POST", `${base}/cases/${caseId}/assign`, { userId: e.target.value || null }))}>
                <option value="">niemand</option>
                {data.members.map((m) => <option key={m.id} value={m.id}>{m.display_name}</option>)}
              </select>
            </label>
            {c.category === "support" && <CategoryBar category={c.category} reason={c.category_reason} sender={sender} subject={c.subject} base={base} canEdit={canEdit} onSet={setCategory} />}
            {canEdit && <button className="ghost" onClick={() => setForwardingCase((v) => !v)} aria-expanded={forwardingCase} title="Den ganzen Fall mit allen Nachrichten, Antworten, Bestelldaten und Anhängen per E-Mail weiterleiten">Weiterleiten</button>}
          </div>
        )}
      </div>
      {others.length > 0 && (
        <p className="notice presence">
          {others.some((o) => o.editing)
            ? `${others.filter((o) => o.editing).map((o) => o.name).join(", ")} schreibt gerade an einer Antwort. Bitte absprechen, bevor du auch antwortest.`
            : `${others.map((o) => o.name).join(", ")} hat diesen Fall gerade offen.`}
        </p>
      )}
      {forwardingCase && canEdit && (
        <ForwardBox base={base} url={`${base}/cases/${caseId}/forward`} forCase autoOpen onClose={() => setForwardingCase(false)} onDone={(note) => { setNotice(note); void load(); }} />
      )}
      {(data.forwards ?? []).filter((f) => f.message_id === null).map((f) => <ForwardLog key={f.id} forward={f} canEdit={canEdit} onResolve={resolveForward} />)}
      {closing && canEdit && (
        <CloseCase key={c.outcome ?? "none"} data={data} openQuestion={data.resolveAt?.state === "open"} hasDraft={data.drafts.length > 0} closingDraft={closesOnSend(draft?.decision) ? draft!.decision! : null} onCancel={() => setClosing(false)}
          onClose={async (outcome, note, amount, mode) => {
            setClosing(false);
            const refund = outcome === "refund" || outcome === "partial_refund";
            const listed = refund ? " Die Erstattung steht auf der Erstattungsliste." : "";
            await act(async () => {
              if (outcome !== undefined) await api("POST", `${base}/cases/${caseId}/outcome`, { outcome, note, ...(amount !== undefined ? { amount } : {}) });
              // An open question gets a closing reply first; the case is closed when it is sent.
              // A waiting "Bestellung erstatten" reply already closes the case when it is sent.
              if (mode === "wrap_up") await api("POST", `${base}/cases/${caseId}/redraft`, { decision: "wrap_up" });
              else if (mode === "close") await api("POST", `${base}/cases/${caseId}/status`, { status: "closed" });
            }, mode === "wrap_up"
              ? `Die Abschluss-Antwort mit Dank wird geschrieben und erscheint unten im Antwortfeld. Bitte lesen und senden, danach ist der Fall erledigt.${listed}`
              : mode === "send_draft"
              ? `Gespeichert. Bitte die Antwort unten senden, danach ist der Fall erledigt.${listed}`
              : [refund ? "Erledigt. Die Erstattung steht auf der Erstattungsliste." : "Erledigt.", data.resolveAt ? RESOLVE_NOTICE[data.resolveAt.state] : ""].filter(Boolean).join(" "));
          }} />
      )}
      {error && <p className="notice bad">{error}</p>}
      {notice && <p className="notice ok">{notice}</p>}
      {c.last_error && <p className="notice bad">Letzter Fehler: {c.last_error}</p>}
      {c.category !== "support" && <CategoryBar category={c.category} reason={c.category_reason} sender={sender} subject={c.subject} base={base} canEdit={canEdit} onSet={setCategory} />}

      {c.category !== "support" ? messages : (
      <div className="case-layout">
        <div className="case-main">
          <Concern data={data} draft={draft} canEdit={canEdit} onTopic={(topic) => act(() => api("POST", `${base}/cases/${caseId}/topic`, { topic }), topic ? "Anliegen gespeichert." : "Anliegen wird wieder automatisch erkannt.")} />

          {messages}

          <section className="card">
            <h3>Antwort</h3>
            {canEdit && (
              <Decision
                current={draft?.decision ?? null}
                hasDraft={!!draft}
                writer={data.writer ?? "rules"}
                pendingOrder={c.order_match_status === "pending"}
                draftJob={data.draftJob ?? null}
                onDecide={async (decision) => { await api("POST", `${base}/cases/${caseId}/redraft`, { decision }); await load(); }}
                invoices={data.invoices ?? []}
                orderUnique={c.order_match_status === "unique"}
                onInvoice={() => act(() => api("POST", `${base}/cases/${caseId}/invoice-reply`), data.replyFiles?.supported ? "Rechnung aus weclapp angehängt. Bitte lesen und senden." : "Rechnung aus weclapp geholt. Dieser Kanal nimmt keine Dateien an, siehe Hinweis.")}
                snippets={snippets}
                onSnippet={(snippetId) => act(() => api<{ missing: string[] }>("POST", `${base}/cases/${caseId}/snippet-reply`, { snippetId }), (r) => {
                  const missing = (r as { missing: string[] }).missing;
                  return missing.length ? `Textbaustein übernommen. Ohne Wert geblieben: ${missing.map((m) => `{${m}}`).join(", ")}. Bitte im Entwurf ausfüllen.` : "Textbaustein übernommen. Bitte lesen und senden.";
                })}
                files={{
                  waiting: (data.caseFiles ?? []).filter((f) => f.for_next_reply),
                  replyFiles: data.replyFiles ?? { supported: false, note: "" },
                  base: `${base}/documents`,
                  onUpload: (file) => act(async () => api("POST", `${base}/cases/${caseId}/files`, { name: file.name, dataBase64: await readBase64(file) }), "Datei angehängt. Sie geht mit der Antwort raus, sobald du entschieden hast."),
                  onRemove: (id) => act(() => api("DELETE", `${base}/cases/${caseId}/files/${id}`), "Anhang entfernt."),
                  templates: documents,
                  invoiceLabel: invoiceChoice(data.invoices ?? [], c.order_match_status === "unique"),
                  onTemplate: (id) => act(() => api("POST", `${base}/cases/${caseId}/template-files`, { documentId: id }), "Vorlage angehängt. Sie geht mit der Antwort raus, sobald du entschieden hast."),
                  onInvoice: () => act(() => api("POST", `${base}/cases/${caseId}/invoice-files`), "Rechnung aus weclapp angehängt. Sie geht mit der Antwort raus, sobald du entschieden hast."),
                }}
                onCompose={(instruction) => act(() => api("POST", `${base}/cases/${caseId}/compose`, { instruction }), (data.writer ?? "rules") !== "rules" ? "Ausformuliert. Bitte noch einmal lesen und dann senden." : "Als Antwort übernommen. Bitte noch einmal lesen und dann senden.")}
              />
            )}
            {!draft ? null : (
              <DraftEditor
                key={`${draft.id}:${draft.version}`}
                draft={draft}
                snippets={snippets}
                renderSnippet={(snippetId) => api<{ text: string; missing: string[] }>("GET", `${base}/cases/${caseId}/snippets/${snippetId}`)}
                onEditing={setEditing}
                canEdit={canEdit}
                send={data.send}
                onSave={(body) => act(() => api("PUT", `${base}/drafts/${draft.id}`, { body, expectedVersion: draft.version }), "Entwurf gespeichert.")}
                onSend={(ack) => act(() => api("POST", `${base}/drafts/${draft.id}/send`, { expectedVersion: draft.version, acknowledgeWarnings: ack }), "In den Postausgang gestellt.")}
                onDiscard={() => act(() => api("POST", `${base}/drafts/${draft.id}/discard`))}
                canPolish={(data.writer ?? "rules") !== "rules"}
                onPolish={(body) => act(() => api("POST", `${base}/drafts/${draft.id}/polish`, { body, expectedVersion: draft.version }), "Neu formuliert und gespeichert. Bitte noch einmal lesen.")}
                documents={documents}
                caseFiles={data.caseFiles ?? []}
                replyFiles={data.replyFiles ?? { supported: false, note: "" }}
                documentBase={`${base}/documents`}
                onUpload={(file) => act(async () => api("POST", `${base}/drafts/${draft.id}/files`, { name: file.name, dataBase64: await readBase64(file), expectedVersion: draft.version }), "Datei angehängt. Bitte Antwort mit Anhang lesen und senden.")}
                onDocuments={(ids) => act(() => api("PUT", `${base}/drafts/${draft.id}/documents`, { documentIds: ids, expectedVersion: draft.version }), ids.length ? "Anhang gespeichert. Bitte Antwort mit Anhang lesen und senden." : "Anhang entfernt.")}
                invoiceLabel={invoiceChoice(data.invoices ?? [], c.order_match_status === "unique")}
                onInvoice={() => act(() => api("POST", `${base}/cases/${caseId}/invoice-files`), "Rechnung aus weclapp angehängt. Bitte Antwort mit Anhang lesen und senden.")}
              />
            )}
          </section>
        </div>

        <div className="case-side">
          <section className="card">
            <div className="row wrap"><h3>Bestellung in weclapp</h3><span className={`pill ${match.tone}`}>{match.label}</span></div>
            <OrderPanel
              data={data}
              canEdit={canEdit}
              onLink={(body) => act(() => api("POST", `${base}/cases/${caseId}/order-link`, body), "Zuordnung aktualisiert.")}
              onRefresh={() => act(() => api<{ changed: boolean }>("POST", `${base}/cases/${caseId}/order-refresh`), (r) => (r as { changed: boolean }).changed ? "Bestellung neu aus weclapp abgerufen. Es hat sich etwas geändert; bitte den Entwurf noch einmal lesen." : "Bestellung neu aus weclapp abgerufen. Unverändert.")}
              invoiceFiles={(data.caseFiles ?? []).filter((f) => f.source === "erp_invoice")}
              documentBase={`${base}/documents`}
              draft={draft}
              replyFiles={data.replyFiles ?? { supported: false, note: "" }}
              onFetchInvoices={() => act(async () => {
                const r = await api<{ files: CaseFile[] }>("POST", `${base}/cases/${caseId}/invoices/fetch`);
                // Start the download right away; the file also stays in the list.
                for (const f of r.files) { const a = document.createElement("a"); a.href = `${base}/documents/${f.id}`; a.download = f.name; a.click(); }
              }, "Rechnung aus weclapp geholt.")}
              onRefundClicked={() => {
                // The refund form opens in a new tab; here the reply to the customer is written at once.
                if (!canEdit) return;
                if (draft?.decision === "refund") return;
                if (editing) { setNotice("Antwort nicht neu geschrieben: Im Entwurf sind ungespeicherte Änderungen."); return; }
                void act(() => api("POST", `${base}/cases/${caseId}/refund-reply`), "Antwort geschrieben: Die Erstattung erfolgt umgehend. Bitte lesen und senden.");
              }}
              onAttach={(fileId, on) => draft && act(() => api("PUT", `${base}/drafts/${draft.id}/documents`, { documentIds: on ? [...(draft.document_ids ?? []), fileId] : (draft.document_ids ?? []).filter((x) => x !== fileId), expectedVersion: draft.version }), on ? "Rechnung wird mit der Antwort gesendet. Bitte Antwort lesen und senden." : "Rechnung aus der Antwort genommen.")}
            />
          </section>

          <ParcelTrackingCard base={base} caseId={caseId} canEdit={canEdit} refreshKey={`${data.orderLink?.external_order_id ?? ""}|${data.orderLink?.retrieved_at ?? ""}|${(c.order_references ?? []).length}`} />

          <ReturnLabelCard base={base} caseId={caseId} canEdit={canEdit} orderUnique={c.order_match_status === "unique"} onChanged={() => void load()} />

          <MarketplaceOrderCard base={base} caseId={caseId} platform={c.source_platform} refreshKey={`${data.orderLink?.external_order_id ?? ""}|${(c.order_references ?? []).length}`} />

          {data.amazonListings && (c.source_platform === "amazon" || (data.listingActions?.length ?? 0) > 0) && (
            <AmazonOfferCard
              key={caseId}
              base={base}
              caseId={caseId}
              accounts={data.amazonListings.accounts ?? []}
              skus={[...new Set((data.orderLink?.status === "unique" ? data.orderLink.snapshot?.lines ?? [] : []).map((l) => l.articleNumber).filter((x): x is string => !!x))]}
              actions={data.listingActions ?? []}
              canEdit={canEdit}
              onDone={() => { void load(); onChanged(); }}
            />
          )}
          {data.amazonListings?.refundsEnabled && (c.source_platform === "amazon" || amazonOrderIds(data).length > 0 || (data.marketplaceRefunds?.length ?? 0) > 0) && (
            <AmazonRefundCard
              key={`refund-${caseId}`}
              base={base}
              caseId={caseId}
              orderIds={amazonOrderIds(data)}
              suggestedCents={data.refundList?.item?.amount?.cents ?? null}
              refunds={data.marketplaceRefunds ?? []}
              severalAccounts={(data.amazonListings.accounts?.length ?? 0) > 1}
              canEdit={canEdit}
              onDone={() => { void load(); onChanged(); }}
            />
          )}
          {data.creditNotesEnabled && ((data.orderLink?.status === "unique" && hasInvoice(data)) || (data.creditNotes?.length ?? 0) > 0) && (
            <CreditNoteCard key={`cn-${caseId}`} base={base} caseId={caseId} notes={data.creditNotes ?? []} canEdit={canEdit} onDone={() => { void load(); onChanged(); }} />
          )}
          {data.creditNotesEnabled && ((data.orderLink?.status === "unique" && !hasInvoice(data)) || (data.orderCancels?.length ?? 0) > 0) && (
            <OrderCancelCard key={`oc-${caseId}`} base={base} caseId={caseId} cancels={data.orderCancels ?? []} canEdit={canEdit} onDone={() => { void load(); onChanged(); }} />
          )}
          <Outcome key={`${c.id}:${c.outcome_at ?? ""}`} data={data} canEdit={canEdit} onSave={(outcome, note, amount) => act(() => api("POST", `${base}/cases/${caseId}/outcome`, { outcome, note, ...(amount !== undefined ? { amount } : {}) }), "Gespeichert.")}
            onAddToRefunds={() => act(() => api("POST", `${base}/cases/${caseId}/refund-list`), "Steht jetzt auf der Erstattungsliste.")} />
          <CustomerHistory history={data.customerHistory} onOpen={onOpenCase} />
          {canEdit && (
            <section className="card">
              <h3>Nachweis</h3>
              <p className="muted small">Für einen Antrag bei Amazon (A-bis-z-Garantie) oder einen eBay-Fall („nicht erhalten“, „nicht wie beschrieben“): Bestellung, Versand mit Sendungsnummern, Rechnungen und der ganze Verlauf als PDF.</p>
              <a className="button" href={`${base}/cases/${caseId}/evidence.pdf`} download>Nachweis als PDF</a>
            </section>
          )}

          <section className="card">
            <h3>Interne Notizen</h3>
            <p className="muted small">Nur intern sichtbar. Notizen gehen weder an die KI noch an Kunden.</p>
            {data.notes.map((n) => (
              <div key={n.id} className="note"><div className="small muted">{n.author}, {fmtDate(n.created_at)}</div><div>{n.body}</div></div>
            ))}
            {canEdit && <NoteForm onSubmit={(body) => act(() => api("POST", `${base}/cases/${caseId}/notes`, { body }))} />}
          </section>

          <details className="card">
            <summary><h3>Protokoll</h3></summary>
            <ul className="history">
              {data.history.map((h, i) => (
                <li key={i}><span className="muted small">{fmtDate(h.created_at)}</span> {AUDIT_LABEL[h.action] ?? h.action} <span className="muted small">({h.actor_type})</span></li>
              ))}
            </ul>
          </details>
        </div>
      </div>
      )}
    </div>
  );
}

function ActionEntry({ a }: { a: ListingAction }) {
  return (
    <article className="msg action">
      <div className="row small muted"><span>SupportX, Aktion bei Amazon</span><span>{fmtDate(a.created_at)}</span></div>
      <div>{listingActionText(a)} <span className={`pill ${LISTING_STATE[a.state].tone}`}>{LISTING_STATE[a.state].label}</span></div>
      {a.error && <div className="small muted">{a.error}</div>}
    </article>
  );
}

/** What the customer wants, on top: topic, the AI's one-line summary if there is one, and the customer's own words. */
const TOPIC_SOURCE: Record<string, string> = { auto: "automatisch erkannt", ai: "von der KI erkannt", person: "von Hand gesetzt" };

function Concern({ data, draft, canEdit, onTopic }: { data: CaseData; draft: Draft | null; canEdit: boolean; onTopic: (topic: string | null) => void }) {
  const inbound = [...data.messages].reverse().find((m) => m.direction === "inbound");
  if (!inbound) return null;
  const words = customerText(inbound.body_text);
  const aiSummary = draft && draft.generated_by !== "rules" && draft.generated_by !== "snippet" && draft.summary ? draft.summary : null;
  return (
    <section className="card concern">
      <div className="row wrap">
        <h3>Anliegen</h3>
        {(() => {
          const c = data.conversation;
          const topic = c.topic ?? draft?.intent ?? null;
          if (!canEdit) return topic ? <span className="pill muted">{INTENT_LABEL[topic] ?? topic}</span> : null;
          return (
            <span className="topic-pick small">
              <select value={topic ?? ""} onChange={(e) => onTopic(e.target.value || null)} aria-label="Anliegen">
                {!topic && <option value="">noch nicht erkannt</option>}
                {Object.entries(INTENT_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
              </select>
              {c.topic_source && <span className="muted">{TOPIC_SOURCE[c.topic_source] ?? c.topic_source}</span>}
              {c.topic_source === "person" && <button className="link" onClick={() => onTopic(null)}>automatisch</button>}
            </span>
          );
        })()}
      </div>
      {aiSummary && <p>{aiSummary}</p>}
      {words && <blockquote>{shortText(words, 600)}</blockquote>}
      {(data.titleHints?.length ?? 0) > 0 && (
        <div className="title-hint">
          <strong>Abweichung zwischen Kunde, Bestellung und Artikel</strong>
          <ul>{data.titleHints!.map((h) => <li key={h}>{h}</li>)}</ul>
          <p className="small muted">Bitte den Titel, das Bild und die Menge des Angebots auf dem Marktplatz mit dem Artikel in weclapp vergleichen. Mögliche Ursachen: Falschlieferung, falsche Artikelzuordnung oder ein falsch eingestelltes Angebot.</p>
        </div>
      )}
    </section>
  );
}

interface AttachmentRow { id: string; name: string; contentType: string; size: number; inline: boolean }

/** Customer files, read live from the mailbox or marketplace: images as previews, the rest as downloads. */
function Attachments({ base, messageId }: { base: string; messageId: string }) {
  const [rows, setRows] = useState<AttachmentRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api<{ attachments: AttachmentRow[] }>("GET", `${base}/messages/${messageId}/attachments`)
      .then((r) => setRows(r.attachments))
      .catch((e: Error) => setError(e.message));
  }, [base, messageId]);
  if (error) return <p className="small warn-text">Anhänge: {error}</p>;
  if (!rows) return <p className="small muted">Anhänge werden geladen …</p>;
  if (rows.length === 0) return <p className="small muted">Mit Anhang, aber keine Datei zum Anzeigen (z. B. nur eingebettete Grafiken).</p>;
  const url = (a: AttachmentRow) => `${base}/messages/${messageId}/attachments/${encodeURIComponent(a.id)}`;
  return (
    <div className="attachments">
      {rows.map((a) => a.inline ? (
        <a key={a.id} href={url(a)} target="_blank" rel="noreferrer" className="thumb" title={`${a.name} öffnen`}>
          <img src={url(a)} alt={a.name} loading="lazy" />
          <span className="small">{a.name}</span>
        </a>
      ) : (
        <a key={a.id} href={url(a)} download={a.name} className="button file">{a.name} ({Math.max(1, Math.round(a.size / 1024))} KB) herunterladen</a>
      ))}
    </div>
  );
}

type ForwardRow = { id: string; message_id: string | null; recipients: string[]; comment: string; mode: "original" | "text" | "case"; state: string; attachments_included: number | null; attachments_left_out: string[]; last_error: string | null; created_at: string; created_by_name: string | null };
type ForwardInfo = { mode?: "original" | "text"; subject: string; notice: string; suggestions: string[]; blockers: string[]; contents?: CaseForwardContents };
type CaseForwardContents = { messages: number; replies: number; order: string | null; files: number; notes: number; masked: boolean };

/** "3 Kundennachrichten, 2 Antworten, Bestellung 4711, Anhänge aus 2 Nachrichten/Dateien". */
function contentsLine(c: CaseForwardContents): string {
  return [
    `${c.messages} ${c.messages === 1 ? "Kundennachricht" : "Kundennachrichten"}`,
    `${c.replies} ${c.replies === 1 ? "Antwort" : "Antworten"}`,
    c.order ? `Bestellung ${c.order} mit Positionen, Versand, Rechnungen und Retouren` : "keine Bestellung zugeordnet",
    c.files ? `Anhänge (${c.files} ${c.files === 1 ? "Quelle" : "Quellen"}, zusammen bis 3 MB)` : "keine Anhänge",
  ].join(", ");
}
const FORWARD_STATE: Record<string, { label: string; tone: string }> = {
  sending: { label: "wird gesendet", tone: "muted" }, sent: { label: "vom Postfach angenommen", tone: "ok" }, confirmed: { label: "in Gesendete Elemente", tone: "ok" },
  uncertain: { label: "ungeklärt", tone: "bad" }, failed: { label: "nicht gesendet", tone: "bad" },
};

/** "Weitergeleitet an … am …" under the forwarded mail. */
function ForwardLog({ forward: f, canEdit, onResolve }: { forward: ForwardRow; canEdit: boolean; onResolve: (id: string, action: "check" | "was_sent" | "was_not_sent") => void }) {
  const st = FORWARD_STATE[f.state] ?? { label: f.state, tone: "muted" };
  return (
    <div className="forward-log small">
      <div className="row wrap">
        <span>{f.mode === "case" ? "Fall weitergeleitet" : "Weitergeleitet"} an {f.recipients.join(", ")} am {fmtDate(f.created_at)}{f.created_by_name ? ` von ${f.created_by_name}` : ""}</span>
        <span className={`pill ${st.tone}`}>{st.label}</span>
        {f.mode === "text" && <span className="muted">nur Text, ohne Adressen{f.attachments_included ? `, ${f.attachments_included} Anhang/Anhänge` : ""}</span>}
        {f.mode === "case" && <span className="muted">ganzer Fall mit Bestelldaten{f.attachments_included ? `, ${f.attachments_included} Anhang/Anhänge` : ""}</span>}
      </div>
      {f.comment && <p className="muted">Begleittext: {f.comment}</p>}
      {f.attachments_left_out.length > 0 && <p className="warn-text">Nicht mitgesendet (zu groß): {f.attachments_left_out.join(", ")}</p>}
      {f.last_error && <p className="error">{f.last_error}</p>}
      {canEdit && (f.state === "uncertain" || f.state === "sending") && (
        <div className="row wrap">
          <span>Bitte in „Gesendete Elemente“ prüfen:</span>
          <button onClick={() => onResolve(f.id, "check")}>Automatisch prüfen</button>
          <button onClick={() => onResolve(f.id, "was_sent")}>Wurde gesendet</button>
          <button onClick={() => onResolve(f.id, "was_not_sent")}>Wurde nicht gesendet</button>
        </div>
      )}
    </div>
  );
}

const EMAIL_RE = /^[^\s@<>(),;:"]+@[^\s@<>(),;:"]+\.[^\s@<>(),;:"]+$/;

/**
 * Forward one mail (under the mail) or the whole case (header button): recipients,
 * optional own text, confirm, send through the mailbox.
 */
function ForwardBox({ base, messageId, url: givenUrl, forCase = false, autoOpen = false, onClose, onDone }: {
  base: string; messageId?: string; url?: string; forCase?: boolean; autoOpen?: boolean; onClose?: () => void; onDone: (notice: string) => void;
}) {
  const url = givenUrl ?? `${base}/messages/${messageId}/forward`;
  const [open, setOpen] = useState(false);
  const [includeNotes, setIncludeNotes] = useState(false);
  const [info, setInfo] = useState<ForwardInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [to, setTo] = useState<string[]>([]);
  const [typed, setTyped] = useState("");
  const [comment, setComment] = useState("");
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const forwardId = useRef<string>("");

  const start = async () => {
    setOpen(true);
    setError(null);
    setConfirming(false);
    forwardId.current = crypto.randomUUID();
    try {
      setInfo(await api<ForwardInfo>("GET", url));
    } catch (err) {
      setError((err as Error).message);
    }
  };
  useEffect(() => {
    if (autoOpen) void start();
  }, []);
  const close = () => {
    onClose?.();
    setOpen(false);
    setIncludeNotes(false);
    setTo([]);
    setTyped("");
    setComment("");
    setConfirming(false);
  };
  const add = (raw: string) => {
    const parts = raw.split(/[\s,;]+/).map((p) => p.trim().toLowerCase()).filter(Boolean);
    const bad = parts.filter((p) => !EMAIL_RE.test(p));
    setTo((cur) => [...cur, ...parts.filter((p) => EMAIL_RE.test(p) && !cur.includes(p))]);
    setTyped(bad.join(", "));
    setError(bad.length ? `Keine gültige E-Mail-Adresse: ${bad.join(", ")}` : null);
  };
  const send = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await api<{ state: string; error?: string }>("POST", url, { forwardId: forwardId.current, to, comment, ...(forCase ? { includeNotes } : {}) });
      if (r.state === "failed") {
        setError(r.error ?? "Weiterleitung fehlgeschlagen. Es wurde nichts gesendet.");
        forwardId.current = crypto.randomUUID();
        setConfirming(false);
        onDone("");
        return;
      }
      onDone(r.state === "uncertain" ? "Weiterleitung ungeklärt: bitte in „Gesendete Elemente“ prüfen." : `${forCase ? "Fall weitergeleitet" : "Weitergeleitet"} an ${to.join(", ")}.`);
      close();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  if (!open) return <div className="row"><button className="link small" onClick={() => void start()}>Weiterleiten</button></div>;
  const pending = typed.trim() !== "";
  const blocked = (info?.blockers.length ?? 0) > 0;
  const masked = forCase ? info?.contents?.masked : info?.mode === "text";
  return (
    <div className={`forward-box${forCase ? " case-forward" : ""}`}>
      <div className="row"><strong className="small">{forCase ? "Ganzen Fall weiterleiten" : "Weiterleiten"}</strong><button className="link small" onClick={close}>Abbrechen</button></div>
      {!info && !error && <p className="small muted">Lädt …</p>}
      {info && !confirming && (
        <>
          <label className="field"><span>An</span>
            <div className="recipients">
              {to.map((a) => <span key={a} className="pill">{a} <button className="link" aria-label={`${a} entfernen`} onClick={() => setTo(to.filter((x) => x !== a))}>×</button></span>)}
              <input type="email" value={typed} placeholder={to.length ? "weitere Adresse" : "name@firma.de"} onChange={(e) => setTyped(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Enter" || e.key === "," || e.key === ";") { e.preventDefault(); add(typed); } }} onBlur={() => typed.trim() && add(typed)} />
            </div>
          </label>
          {info.suggestions.filter((sug) => !to.includes(sug)).length > 0 && (
            <div className="row wrap small"><span className="muted">Zuletzt verwendet:</span>
              {info.suggestions.filter((sug) => !to.includes(sug)).slice(0, 8).map((sug) => <button key={sug} className="chip" onClick={() => setTo([...to, sug])}>{sug}</button>)}
            </div>
          )}
          <label className="field"><span>Eigener Text (optional)</span>
            <textarea rows={3} value={comment} maxLength={5000} onChange={(e) => setComment(e.target.value)} placeholder="z. B. Bitte prüfen, ob die Ware so ausgeliefert wurde." />
          </label>
          {forCase && info.contents && <p className="small">Enthält: {contentsLine(info.contents)}.</p>}
          {forCase && (info.contents?.notes ?? 0) > 0 && (
            <label className="row small check"><input type="checkbox" checked={includeNotes} onChange={(e) => setIncludeNotes(e.target.checked)} /> Interne Notizen mitsenden ({info.contents!.notes})</label>
          )}
          <p className={`small ${masked ? "warn-text" : "muted"}`}>{info.notice}</p>
          {blocked && <p className="small error">{info.blockers.join(" ")}</p>}
          <div className="row"><button className="primary" disabled={to.length === 0 || pending || blocked} onClick={() => setConfirming(true)}>Weiter</button></div>
        </>
      )}
      {info && confirming && (
        <div className="confirm small">
          <p><strong>Wirklich weiterleiten?</strong></p>
          <p>An: {to.join(", ")}</p>
          <p>Betreff: {info.subject}</p>
          {comment.trim() && <p>Eigener Text: {comment.trim()}</p>}
          {forCase
            ? <p className={masked ? "warn-text" : "muted"}>{info.contents ? `${contentsLine(info.contents)}${includeNotes ? ", mit internen Notizen" : ""}.` : ""}{masked ? " Ohne E-Mail-Adressen." : ""}</p>
            : <p className={info.mode === "text" ? "warn-text" : "muted"}>{info.mode === "text" ? "Nur der Text ohne E-Mail-Adressen, Anhänge bis 3 MB." : "Die Original-Mail mit Absender und Anhängen."}</p>}
          <div className="row"><button onClick={() => setConfirming(false)} disabled={busy}>Zurück</button><button className="primary" onClick={() => void send()} disabled={busy}>{busy ? "Wird gesendet …" : "Jetzt weiterleiten"}</button></div>
        </div>
      )}
      {error && <p className="small error">{error}</p>}
    </div>
  );
}

/** Our reply in the history, right-aligned like a chat, with its send state. */
function ReplyBubble({ reply, echoed, canEdit, onResolve }: { reply: CaseData["outbox"][number]; echoed: boolean; canEdit: boolean; onResolve: (id: string, resolution: "was_sent" | "was_not_sent") => void }) {
  const tone = reply.state === "delivery_uncertain" || reply.state === "failed" ? "bad" : reply.state === "confirmed" || reply.state === "provider_accepted" ? "ok" : "muted";
  const when = reply.dispatched_at ?? reply.created_at;
  return (
    <article className={`msg outbound reply state-${reply.state}`}>
      <div className="row small muted">
        <span>Wir{reply.state === "planned" || reply.state === "dispatching" ? ", eingeplant" : ""}</span>
        <span>{fmtDate(when)}</span>
      </div>
      <div className="row wrap small">
        <span className={`pill ${tone}`}>{OUTBOX_LABEL[reply.state] ?? reply.state}</span>
        {reply.expected_recipient && <span className="muted">an {reply.expected_recipient}</span>}
        {reply.attempts > 1 && <span className="muted">{reply.attempts} Versuche</span>}
        {echoed && <span className="muted">im Postfach als gesendet gefunden</span>}
      </div>
      <MessageBody text={reply.body} />
      {reply.last_error && <p className="small error">{reply.last_error}</p>}
      {reply.mail_notice_state && <p className={`small ${reply.mail_notice_state === "uncertain" || reply.mail_notice_state === "failed" ? "error" : "muted"}`}>{chatMailNoticeLine(reply.mail_notice_state, reply.mail_notice_to ?? "", reply.mail_notice_reason ?? null)}</p>}
      {reply.state === "delivery_uncertain" && canEdit && (
        <div className="row wrap">
          <span className="small">Bitte in „Gesendete Elemente“ prüfen:</span>
          <button onClick={() => onResolve(reply.id, "was_sent")}>Wurde gesendet</button>
          <button onClick={() => onResolve(reply.id, "was_not_sent")}>Wurde nicht gesendet</button>
        </div>
      )}
    </article>
  );
}

/** Live chat: whether the reply also went out by mail because the visitor had left the window. */
function chatMailNoticeLine(state: string, to: string, reason: string | null): string {
  if (state === "sent" || state === "confirmed") return `Besucher war nicht mehr im Chat: Antwort zusätzlich per Mail an ${to} geschickt.`;
  if (state === "sending") return `Antwort wird zusätzlich per Mail an ${to} geschickt …`;
  if (state === "uncertain") return `Unklar, ob die Mail an ${to} rausging (${reason ?? "keine Antwort vom Postfach"}). Bitte in „Gesendete Elemente“ prüfen; sie wird nicht noch einmal geschickt.`;
  if (state === "failed") return `Mail an ${to} ging nicht raus: ${reason ?? "unbekannter Fehler"}`;
  return `Keine Mail an ${to}: ${reason ?? "nicht nötig"}`;
}

/** The full message as received; long ones start folded. */
function MessageBody({ text }: { text: string }) {
  // Marketplace mails wrap the customer's words in links and boilerplate: show the words, keep the raw mail one click away.
  const words = customerText(text);
  const extracted = words.trim() !== "" && words.trim() !== text.trim();
  const long = extracted || text.length > 700 || text.split("\n").length > 14;
  const [open, setOpen] = useState(!long);
  return (
    <>
      {extracted && !open ? <pre className="body">{words}</pre> : <pre className={`body${open ? "" : " folded"}`}>{text}</pre>}
      {long && <button className="link small" onClick={() => setOpen(!open)}>{open ? "Weniger anzeigen" : "Ganze Nachricht anzeigen"}</button>}
    </>
  );
}

const STATUS_LABEL: Record<string, string> = { open: "offen", waiting: "wartet", closed: "erledigt" };

/** Earlier cases of this customer (same address or same weclapp customer). */
function CustomerHistory({ history, onOpen }: { history: CaseData["customerHistory"]; onOpen?: (id: string) => void }) {
  if (!history) return null;
  const { cases, counts } = history;
  const done = [counts.refunds && `${counts.refunds} × erstattet`, counts.replacements && `${counts.replacements} × Ersatz`, counts.returns && `${counts.returns} × Rücksendung`].filter(Boolean);
  return (
    <section className="card">
      <h3>Kundenhistorie</h3>
      {cases.length === 0 ? <p className="muted small">Erster Fall dieses Kunden in SupportX.</p> : (
        <>
          <p className="small">{cases.length === 1 ? "1 früherer Fall" : `${cases.length} frühere Fälle`}{done.length > 0 ? ` · ${done.join(" · ")}` : ""}</p>
          <ul className="history-cases">
            {cases.map((h) => (
              <li key={h.id}>
                <button className="link" onClick={() => onOpen?.(h.id)} disabled={!onOpen}>{h.subject || "(ohne Betreff)"}</button>
                <span className="muted small">
                  {[h.last_message_at ? fmtDate(h.last_message_at) : null, PLATFORM_LABEL[h.source_platform] ?? h.source_platform, h.order_number, h.topic ? INTENT_LABEL[h.topic] ?? h.topic : null, STATUS_LABEL[h.status] ?? h.status, h.outcome ? OUTCOME_LABEL[h.outcome] : null].filter(Boolean).join(" · ")}
                </span>
              </li>
            ))}
          </ul>
        </>
      )}
      <p className="muted small">Gleiche Absenderadresse oder gleicher Kunde in weclapp.</p>
    </section>
  );
}

export const OUTCOME_LABEL: Record<string, string> = {
  none: "Nichts weiter nötig",
  replacement: "Ersatz geschickt",
  refund: "Erstattet",
  partial_refund: "Teilweise erstattet",
  return: "Rücksendung vereinbart",
  question: "Rückfrage an den Kunden",
  other: "Sonstiges",
};

/** What was answered and what was done afterwards: the base for later automation. */
function Outcome({ data, canEdit, onSave, onAddToRefunds }: { data: CaseData; canEdit: boolean; onSave: (outcome: string | null, note: string, amount?: string | null) => void; onAddToRefunds: () => void }) {
  const c = data.conversation;
  const [note, setNote] = useState(c.outcome_note ?? "");
  const savedAmount = enteredAmount(data);
  const [amount, setAmount] = useState(savedAmount);
  const isRefund = c.outcome === "refund" || c.outcome === "partial_refund";
  const savedNote = c.outcome_note ?? "";
  // A percent below 100 makes it a partial refund, 100 % a full one (saved with the button).
  const [pickedPct, setPickedPct] = useState<number | null>(null);
  const targetOutcome = isRefund && pickedPct !== null ? (pickedPct < 100 ? "partial_refund" : "refund") : c.outcome;
  // Note and amount are saved together with the button (or Enter), not on leaving a field.
  const dirty = note !== savedNote || (isRefund && amount.trim() !== savedAmount) || targetOutcome !== c.outcome;
  const sent = data.outbox.find((o) => o.state === "provider_accepted" || o.state === "confirmed");
  const full = fullAmount(data);
  const isFull = c.outcome === "refund" && full !== null && savedAmount === full.text;
  return (
    <section className="card">
      <h3>Ergebnis</h3>
      <div className="kv"><span>Antwort</span><span>{sent ? `über SupportX gesendet ${fmtDate(sent.dispatched_at ?? sent.created_at)}` : "noch nicht über SupportX gesendet"}</span></div>
      {sent && <p className="muted small">Der Antworttext steht im Verlauf.</p>}
      <p className="muted small">Hier notierst du nur, was passiert ist. Es wird dabei nichts ausgezahlt und nichts in weclapp geändert.</p>
      <label className="stack small">Was wurde gemacht?
        <select value={c.outcome ?? ""} disabled={!canEdit} onChange={(e) => onSave(e.target.value || null, note)}>
          <option value="">noch offen</option>
          {Object.entries(OUTCOME_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
        </select>
      </label>
      {canEdit && (!c.outcome || isRefund || c.outcome === "return") && (
        full ? (
          isFull ? <p className="small ok-text">Voller Betrag erstattet: {full.label} (Bestellsumme laut weclapp).</p>
            : <button type="button" className="small full-refund" onClick={() => onSave("refund", note, full.text)} title="Notiert „Erstattet“ mit der ganzen Bestellsumme laut weclapp (inkl. Versand) und speichert. Zahlt nichts aus.">Notieren: voller Betrag erstattet ({full.label})</button>
        ) : data.orderLink?.status === "unique" ? <p className="small muted">Die Bestellsumme fehlt noch. Klick oben bei der Bestellung auf „Neu aus weclapp abrufen“, dann kannst du hier „voller Betrag erstattet“ notieren.</p> : null
      )}
      {c.outcome && (
        <form className="outcome-details" onSubmit={(e) => { e.preventDefault(); if (dirty) { onSave(targetOutcome, note, isRefund ? amount.trim() || null : undefined); setPickedPct(null); } }}>
          {isRefund && canEdit && full && (
            <PercentRefund total={full.total} amount={amount} onPick={(text, pct) => {
              setAmount(text);
              setPickedPct(pct);
              if (!note.trim() || /^\d+(,\d+)? % vom Bestellwert$/.test(note.trim())) setNote(`${percentLabel(pct)} % vom Bestellwert`);
            }} />
          )}
          {isRefund && (
            <label className="stack small refund-amount-field">Erstatteter Betrag in €
              <input inputMode="decimal" placeholder="z. B. 12,50" value={amount} disabled={!canEdit} onChange={(e) => { setAmount(e.target.value); setPickedPct(null); }} />
            </label>
          )}
          <label className="stack small">{isRefund ? "Vermerk" : "Notiz"}
            <input placeholder={isRefund ? "z. B. 25 % für fehlende Packung, keine Retoure" : "z. B. Artikel oder Antwort außerhalb von SupportX"} value={note} disabled={!canEdit} onChange={(e) => setNote(e.target.value)} />
          </label>
          {canEdit && (
            <div className="row wrap">
              <button type="submit" className={dirty ? "primary small" : "small"} disabled={!dirty}>Speichern</button>
              {dirty
                ? <><span className="small warn-text">Noch nicht gespeichert.</span><button type="button" className="link small" onClick={() => { setNote(savedNote); setAmount(savedAmount); setPickedPct(null); }}>Verwerfen</button></>
                : <span className="small muted">Gespeichert.</span>}
            </div>
          )}
        </form>
      )}
      {c.outcome_at && <p className="muted small">Erfasst {fmtDate(c.outcome_at)}</p>}
      <RefundListStatus status={data.refundList} canEdit={canEdit} onAdd={onAddToRefunds} />
    </section>
  );
}

/** Order total from weclapp for "Voller Betrag erstattet": "24,24" for the field, "24,24 €" to show. */
function fullAmount(data: CaseData): { text: string; label: string; total: number } | null {
  const order = data.orderLink?.status === "unique" ? data.orderLink.snapshot : null;
  const total = order?.grossAmount;
  if (typeof total !== "number" || !(total > 0)) return null;
  return { text: total.toFixed(2).replace(".", ","), label: formatMoney(total, order?.currency), total };
}

const QUICK_PERCENTS = [25, 50] as const;

/** "25 %", "50 %" and a free percent field: fill the amount with that share of the weclapp order total. */
function PercentRefund({ total, amount, onPick }: { total: number; amount: string; onPick: (amountText: string, percent: number) => void }) {
  const [custom, setCustom] = useState("");
  const customPct = parsePercent(custom);
  const pick = (pct: number) => { const text = percentOfTotal(total, pct); if (text) onPick(text, pct); };
  return (
    <div className="row wrap percent-refund" role="group" aria-label="Erstattung in Prozent der Bestellsumme">
      <span className="small muted">Prozent der Bestellsumme:</span>
      {QUICK_PERCENTS.map((p) => {
        const active = amount.trim() === percentOfTotal(total, p) && !custom.trim();
        return <button type="button" key={p} className={active ? "chip active small" : "chip small"} aria-pressed={active} onClick={() => { setCustom(""); pick(p); }}>{p} %</button>;
      })}
      <label className="row small pct-field">
        <input className={`pct-input${custom.trim() && customPct === null ? " invalid" : ""}`} inputMode="decimal" placeholder="z. B. 30" aria-label="Eigener Prozentsatz" value={custom}
          onChange={(e) => { setCustom(e.target.value); const pct = parsePercent(e.target.value); if (pct !== null) pick(pct); }} />
        <span>%</span>
      </label>
      {custom.trim() && customPct !== null && <span className="small muted">= {percentOfTotal(total, customPct)} €</span>}
    </div>
  );
}

/** Amount a person entered for this case's refund, as "12,50" (empty when none). */
function enteredAmount(data: CaseData): string {
  const a = data.refundList?.item?.amount;
  return a?.from === "entered" ? (a.cents / 100).toFixed(2).replace(".", ",") : "";
}

/** Header hint: what was refunded and whether it is ticked off in weclapp. */
function RefundPill({ data }: { data: CaseData }) {
  const outcome = data.conversation.outcome;
  const list = data.refundList;
  if (!list || list.state === "none") return null;
  const a = list.item?.amount;
  const what = outcome === "partial_refund" ? "Teilweise erstattet" : outcome === "refund" ? "Erstattet" : "Erstattung";
  const sum = a ? ` ${formatAmount(a.cents, a.currency).replace(/\u00a0/g, " ")}` : "";
  return list.state === "done"
    ? <span className="pill ok" title="Auf der Erstattungsliste als in weclapp erledigt abgehakt">{what}{sum} · in weclapp erledigt</span>
    : <span className="pill refund-open" title="Steht auf der Erstattungsliste, in weclapp noch nicht abgehakt">{what}{sum} · Erstattungsliste offen</span>;
}

const CLOSE_OUTCOMES = ["refund", "partial_refund", "replacement", "return", "none", "other"] as const;

/** Asked when a case is set to "Erledigt": what was done, and for a refund the amount. */
/** Replies that close the case once sent (services/replies.ts dispatch): closing reply, "Bestellung erstatten", cancellation. */
function closesOnSend(decision: string | null | undefined): boolean {
  return decision === "wrap_up" || decision === "refund" || decision === "cancel";
}

type CloseMode = "wrap_up" | "send_draft" | "close";

function CloseCase({ data, openQuestion, hasDraft, closingDraft, onClose, onCancel }: { data: CaseData; openQuestion: boolean; hasDraft: boolean; closingDraft: string | null; onClose: (outcome: string | undefined, note: string, amount: string | null | undefined, mode: CloseMode) => void; onCancel: () => void }) {
  const c = data.conversation;
  const [outcome, setOutcome] = useState(c.outcome ?? (closingDraft === "refund" ? "refund" : ""));
  const [note, setNote] = useState(c.outcome_note ?? "");
  const [amount, setAmount] = useState(enteredAmount(data));
  const isRefund = outcome === "refund" || outcome === "partial_refund";
  const full = fullAmount(data);
  return (
    <form className="card close-case" onSubmit={(e) => { e.preventDefault(); onClose(outcome || undefined, note, isRefund ? amount.trim() || null : undefined, !openQuestion ? "close" : closingDraft ? "send_draft" : "wrap_up"); }}>
      <h3>Fall erledigen</h3>
      <p className="small muted">Was wurde gemacht? Bei einer Erstattung kommt der Fall mit Betrag auf die Erstattungsliste, dort wird abgehakt, wenn die Gutschrift in weclapp angelegt ist.</p>
      <div className="row wrap" role="radiogroup" aria-label="Was wurde gemacht?">
        {CLOSE_OUTCOMES.map((o) => (
          <button type="button" key={o} className={outcome === o ? "chip active" : "chip"} aria-pressed={outcome === o} onClick={() => setOutcome(outcome === o ? "" : o)}>{OUTCOME_LABEL[o]}</button>
        ))}
      </div>
      {isRefund && (
        <div className="row wrap close-case-fields">
          <label className="field"><span>Betrag in €</span><input inputMode="decimal" placeholder="z. B. 12,50" value={amount} onChange={(e) => setAmount(e.target.value)} autoFocus /></label>
          {full && <button type="button" className="small" onClick={() => { setOutcome("refund"); setAmount(full.text); }}>Voller Betrag ({full.label})</button>}
        </div>
      )}
      {isRefund && full && (
        <PercentRefund total={full.total} amount={amount} onPick={(text, pct) => {
          setAmount(text);
          setOutcome(pct < 100 ? "partial_refund" : "refund");
          if (!note.trim() || /^\d+(,\d+)? % vom Bestellwert$/.test(note.trim())) setNote(`${percentLabel(pct)} % vom Bestellwert`);
        }} />
      )}
      {outcome && (
        <label className="field close-case-note"><span>{isRefund ? "Vermerk" : "Vermerk (optional)"}</span><textarea rows={3} placeholder={isRefund ? "z. B. 25 % für fehlende Packung, keine Retoure" : "z. B. Ersatz mit DHL verschickt, Kunde informiert"} value={note} onChange={(e) => setNote(e.target.value)} /></label>
      )}
      {openQuestion && closingDraft && (
        <p className="small notice">Im Antwortfeld liegt schon die Antwort „{DECISION_LABEL[closingDraft] ?? closingDraft}“. Sie beantwortet die letzte Kundennachricht: Speichern, dann unten lesen und senden, danach ist der Fall von selbst erledigt.</p>
      )}
      {openQuestion && !closingDraft && (
        <p className="small notice">Der Kunde hat auf seine letzte Nachricht noch keine Antwort, bei Amazon bleibt sie bis dahin offen. SupportX schreibt deshalb eine freundliche Abschluss-Antwort, die den Fall kurz zusammenfasst und sich bedankt. Du liest sie und sendest sie, danach ist der Fall erledigt.{hasDraft ? " Der Entwurf im Antwortfeld wird dabei ersetzt." : ""}</p>
      )}
      <div className="row wrap actions">
        <button className="primary" type="submit">{openQuestion ? (closingDraft ? "Speichern, Antwort senden" : "Abschluss-Antwort schreiben") : isRefund ? "Erledigt, auf die Erstattungsliste" : "Erledigt"}</button>
        {openQuestion && <button type="button" className="link" onClick={() => onClose(outcome || undefined, note, isRefund ? amount.trim() || null : undefined, "close")}>Ohne Antwort erledigen</button>}
        <button type="button" className="link" onClick={() => onClose(undefined, "", undefined, "close")}>Ohne Angabe erledigen</button>
        <button type="button" className="link" onClick={onCancel}>Abbrechen</button>
      </div>
    </form>
  );
}

/** The order has a real invoice (not a credit note, not cancelled): then a credit note fits, otherwise a cancellation. */
function hasInvoice(data: CaseData): boolean {
  return (data.orderLink?.snapshot?.invoices ?? []).some((i) => i.type !== "CREDIT_NOTE" && i.status !== "CANCELLED");
}

/** The case on the refund list: open, done in weclapp, or a button to put it there. */
function RefundListStatus({ status, canEdit, onAdd }: { status: CaseData["refundList"]; canEdit: boolean; onAdd: () => void }) {
  if (!status) return null;
  const done = status.item?.done;
  return (
    <div className="refund-list-status small">
      {status.state === "open" && <span className="refund-flag">Erstattungsliste</span>}
      {status.state === "open" && <span>Steht auf der Erstattungsliste (deine Merkliste für Erstattungen). Noch nicht abgehakt.</span>}
      {status.state === "done" && done && (
        <span className="ok-text">Erstattung in weclapp erledigt {fmtDate(done.at)}{done.by ? ` von ${done.by}` : ""}{done.creditNoteNumber ? ` (Gutschrift ${done.creditNoteNumber})` : ""}.</span>
      )}
      {status.state === "none" && canEdit && (
        <button className="small" onClick={onAdd} title="Die Erstattungsliste ist deine Merkliste für Erstattungen, die noch zu erledigen sind. Bei „Erstattet“ oder „Teilweise erstattet“ kommt der Fall von selbst dorthin.">
          {status.removed ? "Wieder auf die Merkliste „Erstattungen“" : "Auf die Merkliste „Erstattungen“ setzen"}
        </button>
      )}
    </div>
  );
}

/** Sales channel the enquiry belongs to (see core/order-origin.ts): case, seller account, weclapp channel, order number, then customer text. */
function caseOrigin(data: CaseData): OrderOrigin | null {
  const c = data.conversation;
  const order = data.orderLink?.status === "unique" ? data.orderLink.snapshot : null;
  const customer = data.messages.filter((m) => m.direction === "inbound" && m.kind === "customer").slice(0, 3).map((m) => m.body_text).join("\n");
  return detectOrigin({
    sourcePlatform: c.source_platform,
    accountPlatform: data.accounts.find((a) => a.id === c.merchant_account_id)?.platform,
    order,
    text: `${c.subject ?? ""}\n${customer}`,
  });
}

function OrderPanel({ data, canEdit, onLink, onRefresh, invoiceFiles, documentBase, draft, replyFiles, onFetchInvoices, onAttach, onRefundClicked }: {
  data: CaseData; canEdit: boolean; onLink: (body: { reference?: string; candidateId?: string }) => void; onRefresh: () => Promise<void> | void;
  invoiceFiles: CaseFile[]; documentBase: string; draft: Draft | null; replyFiles: { supported: boolean; note: string };
  onFetchInvoices: () => Promise<void> | void; onAttach: (fileId: string, on: boolean) => void; onRefundClicked: () => void;
}) {
  const [fetching, setFetching] = useState(false);
  const [reference, setReference] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const link = data.orderLink;
  const order = link?.snapshot ?? null;
  const c = data.conversation;
  const origin = caseOrigin(data);
  return (
    <div>
      {link && (
        <p className="small muted">
          Gesucht: {link.references_tried.length ? link.references_tried.join(", ") : "keine Referenz erkannt"}
          {link.matched_by ? ` · Treffer über ${link.matched_by}` : ""} · {link.linked_by === "user" ? "manuell zugeordnet" : "automatisch"}
          {link.retrieved_at ? ` · abgerufen ${fmtDate(link.retrieved_at)}` : ""}
        </p>
      )}
      {link?.error && <p className="notice bad">{link.error}</p>}
      {link?.status === "ambiguous" && (
        <div className="notice warn">
          <p>Mehrere Bestellungen passen. Bitte die richtige auswählen:</p>
          {link.candidates.map((cand) => (
            <div key={cand.id} className="row">
              <span>{cand.orderNumber ?? cand.id} <span className="muted small">(über {cand.matchedBy})</span></span>
              {canEdit && <button onClick={() => onLink({ candidateId: cand.id })}>Zuordnen</button>}
            </div>
          ))}
        </div>
      )}
      {order && (
        <OrderDetails
          order={order}
          refund={data.refund}
          onRefundClicked={onRefundClicked}
          check={data.returnCheck ?? null}
          returns={<><ReturnBox order={order} canEdit={canEdit} onRefresh={onRefresh} />{data.returnCheck?.applicable && <ReturnCheckBox check={data.returnCheck} />}</>}
          links={orderLinks({
            order,
            platforms: [c.source_platform, data.accounts.find((a) => a.id === c.merchant_account_id)?.platform, origin?.platform],
            erpBaseUrl: data.linkTargets?.erp_base_url,
            miraklBaseUrl: data.linkTargets?.mirakl_base_url,
            miraklBaseUrls: data.linkTargets?.mirakl_base_urls,
          })}
          origin={origin}
          invoices={
            <>
          <h4>Rechnungen</h4>
          {order.invoices.length > 0
            ? <ul>{order.invoices.map((inv) => <li key={inv.id} className="small">{inv.type === "CREDIT_NOTE" ? "Gutschrift " : ""}{inv.invoiceNumber ?? inv.id} · {fmtDate(inv.invoiceDate)} · {inv.paymentStatus ?? inv.status ?? "–"}</li>)}</ul>
            : <p className="small muted">Noch keine Rechnung abgerufen.</p>}
          {canEdit && (
            <button disabled={fetching} onClick={async () => { setFetching(true); try { await onFetchInvoices(); } finally { setFetching(false); } }} title="Holt die Rechnungs-PDF dieser Bestellung aus weclapp (nur lesend) und lädt sie herunter.">
              {fetching ? "Holt Rechnung …" : "Rechnung herunterladen"}
            </button>
          )}
          {invoiceFiles.length > 0 && (
            <ul className="invoice-files">
              {invoiceFiles.map((f) => {
                const attached = !!draft?.document_ids?.includes(f.id);
                return (
                  <li key={f.id} className="small">
                    <a className="button" href={`${documentBase}/${f.id}`} download>{f.name} herunterladen</a>
                    {canEdit && replyFiles.supported && (
                      <label className="row" title={draft ? undefined : "Erst eine Antwort schreiben lassen, dann anhaken."}>
                        <input type="checkbox" checked={attached} disabled={!draft || (!attached && (draft.document_ids?.length ?? 0) >= 3)} onChange={(e) => onAttach(f.id, e.target.checked)} />
                        Als Anhang mit der Antwort senden{!draft ? " (erst Antwort schreiben lassen)" : ""}
                      </label>
                    )}
                    {!replyFiles.supported && <span className="muted"> {replyFiles.note}</span>}
                  </li>
                );
              })}
            </ul>
          )}
            </>
          }
        />
      )}
      {canEdit && link?.status === "unique" && !searchOpen && (
        <button className="link small" onClick={() => setSearchOpen(true)}>Andere Bestellung zuordnen</button>
      )}
      {canEdit && (link?.status !== "unique" || searchOpen) && (
        <form className="row" onSubmit={(e) => { e.preventDefault(); if (reference.trim()) onLink({ reference: reference.trim() }); }}>
          <input placeholder="Bestell-, Rechnungs- oder Sendungsnummer suchen" value={reference} onChange={(e) => setReference(e.target.value)} />
          <button type="submit">Suchen &amp; zuordnen</button>
        </form>
      )}
    </div>
  );
}

/** Has the customer sent the goods back? Shown first, so a refund decision does not need a trip to weclapp. */
function ReturnBox({ order, canEdit, onRefresh }: { order: OrderSnapshot; canEdit: boolean; onRefresh: () => Promise<void> | void }) {
  const [busy, setBusy] = useState(false);
  const rs = returnsOf(order);
  return (
    <div className={`return-box ${TONE_CLASS[rs.tone]}`}>
      <div className="row wrap"><h4>Retoure</h4><span className={`pill ${TONE_CLASS[rs.tone]}`}>{rs.label}</span></div>
      <p className="small">{rs.advice}</p>
      {rs.returns.length > 0 && (
        <ul>
          {rs.returns.map((r) => (
            <li key={r.id} className="small">
              <strong>{r.returnNumber ?? "Retoure"}</strong> · {r.erpStatus ? returnStatusText(r.erpStatus) : "ohne Status"}{r.erpStatusAt ? ` (${fmtDate(r.erpStatusAt)})` : ""}
              {r.createdAt && <span className="muted"> · angelegt {fmtDate(r.createdAt)}</span>}
              {r.items.length > 0 && <div className="muted">{r.items.map((i) => `${i.quantity} × ${i.title ?? "Position"}${i.reason ? ` (Grund: ${i.reason})` : ""}`).join(", ")}</div>}
            </li>
          ))}
        </ul>
      )}
      {rs.creditNotes.length > 0 && (
        <p className="small">Gutschrift: {rs.creditNotes.map((cn) => `${cn.invoiceNumber ?? cn.id}${cn.invoiceDate ? ` vom ${fmtDate(cn.invoiceDate)}` : ""}`).join(", ")}</p>
      )}
      <p className="muted small">Stand weclapp {fmtDate(order.retrievedAt)}. Der Status ist eine Buchung in weclapp, kein Scan des Paketdienstes.</p>
      {canEdit && (
        <button disabled={busy} onClick={async () => { setBusy(true); try { await onRefresh(); } finally { setBusy(false); } }} title="Liest die Bestellung mit Lieferungen, Rechnungen und Retouren neu aus weclapp (nur lesend).">
          {busy ? "Ruft ab …" : "Neu aus weclapp abrufen"}
        </button>
      )}
    </div>
  );
}

/** Returned units per position against ordered and shipped, and the amount that fits the return. */
function ReturnCheckBox({ check }: { check: ReturnCheck }) {
  const a = check.amounts;
  const money = (n: number) => formatMoney(n, a?.currency);
  const announced = check.lines.some((l) => l.announced > 0);
  const toneText: Record<string, string> = { good: "ok-text", warn: "warn-text", bad: "error", neutral: "muted" };
  return (
    <div className={`return-box return-check ${TONE_CLASS[check.tone]}`}>
      <div className="row wrap"><h4>Retourenprüfung</h4><span className={`pill ${TONE_CLASS[check.tone]}`}>{check.receivedUnits} von {check.baseUnits} Stück zurück</span></div>
      <div className="table-wrap"><table className="small">
        <thead><tr><th>Position</th><th>bestellt</th><th>versendet</th><th>zurück</th>{announced && <th>angemeldet</th>}</tr></thead>
        <tbody>
          {check.lines.map((l) => (
            <tr key={l.lineId}>
              <td>{l.title}{a && l.unitGross !== undefined && <span className="muted"> (je {money(l.unitGross)}{l.partOf ? " aus dem Set-Preis" : ""})</span>}{l.isSet && <span className="muted"> · Set, Teile einzeln gezählt</span>}</td><td>{l.ordered}</td><td>{l.shipped ?? "?"}</td>
              <td className={l.received > l.ordered || (l.shipped !== undefined && l.received > l.shipped) ? "error" : undefined}>{l.isSet ? "–" : l.received}</td>
              {announced && <td>{l.announced || ""}</td>}
            </tr>
          ))}
        </tbody>
      </table></div>
      {a && (
        <p className="small">
          Ware zurück <strong>{money(a.goods)}</strong> · Versandkosten der Bestellung {money(a.shipping)}{check.complete ? " (bei vollständiger Rücksendung mit erstatten)" : " (Teilretoure: nicht automatisch mit erstatten)"} ·
          {" "}passend <strong>{money(a.expected)}</strong> · höchstens {money(a.maximum)}
          {a.credited > 0 && <> · Gutschrift {money(a.credited)}{a.creditedShipping > 0 ? ` (davon Versand ${money(a.creditedShipping)})` : ""}</>}
          {a.noticed > 0 && <> · Marktplatz-Erstattung {money(a.noticed)}</>}
        </p>
      )}
      <ul>
        {check.findings.map((f, i) => <li key={i} className={`small ${toneText[f.tone]}`}>{f.text}</li>)}
      </ul>
      <p className="muted small">Beträge brutto laut weclapp. Rücksendekosten stehen nicht in weclapp: Ob der Kunde sie trägt, richtet sich nach euren Bedingungen.</p>
    </div>
  );
}

/** Ordered weight (article master data) against the booked package weight: a strong hint when something is missing. */
function WeightBox({ order }: { order: OrderSnapshot }) {
  const checks = weightChecks(order);
  if (checks.length === 0) return null;
  return (
    <>
      {checks.map((c, i) => (
        <div key={c.shipmentId ?? i} className={`return-box weight-box ${TONE_CLASS[c.tone]}`}>
          <div className="row wrap">
            <h4>Gewicht{checks.length > 1 && c.shipmentNumber ? ` ${c.shipmentNumber}` : ""}</h4>
            <span className={`pill ${TONE_CLASS[c.tone]}`}>{c.label}</span>
          </div>
          {(c.expectedKg !== undefined || c.actualKg !== undefined) && (
            <p className="small">
              Soll (Artikel) <strong>{c.expectedKg !== undefined ? formatKg(c.expectedKg) : "unbekannt"}</strong> · Paket <strong>{c.actualKg !== undefined ? formatKg(c.actualKg) : "kein Gewicht"}</strong>
              {c.percent !== undefined && <span className="muted"> ({c.percent} %)</span>}
            </p>
          )}
          <p className="small">{c.advice}</p>
        </div>
      ))}
      <p className="muted small">{WEIGHT_SOURCE_NOTE} Paketgewicht inklusive Verpackung. Ob es gewogen oder berechnet wurde, zeigt weclapp nicht an.</p>
    </>
  );
}

function OrderDetails({ order, links, origin, invoices, returns, refund, check, onRefundClicked }: { order: OrderSnapshot; links: OrderLink[]; origin?: OrderOrigin | null; invoices: React.ReactNode; returns: React.ReactNode; refund?: RefundDue; check?: ReturnCheck | null; onRefundClicked: () => void }) {
  const due = refund?.state === "due";
  const blockers = check?.findings.filter((f) => f.tone === "bad") ?? [];
  const hasRefundLink = links.some((l) => l.kind === "refund");
  return (
    <div className="order">
      {due && (
        <div className="refund-due-notice" role="status">
          <strong>{refund!.headline}</strong>
          {blockers.length > 0 && <span className="small"><strong>Vorher prüfen:</strong> {blockers.map((b) => b.text).join(" ")}</span>}
          {check?.amounts && <span className="small">Passender Betrag laut Retoure: {formatMoney(check.amounts.expected, check.amounts.currency)}{check.complete ? "" : " (Teilretoure)"}.</span>}
          <span className="small">{hasRefundLink ? "Über „Bestellung erstatten“ im Marktplatz erstatten und danach unten unter Ergebnis „Erstattet“ wählen." : "Im Marktplatz bzw. in weclapp erstatten und danach unten unter Ergebnis „Erstattet“ wählen."}</span>
        </div>
      )}
      {refund?.state === "done" && <p className="small ok-text">{refund.headline}</p>}
      {links.length > 0 && (
        <div className="row wrap order-links">
          {links.map((l) => (
            <a key={l.href} className={l.kind === "refund" && due ? "button refund-due" : "button"} href={l.href} target="_blank" rel="noopener noreferrer"
              onClick={l.kind === "refund" ? onRefundClicked : l.copy ? () => { void navigator.clipboard?.writeText(l.copy!).catch(() => undefined); } : undefined}
              title={l.kind === "refund" ? `${due ? "Ware ist zurück, Erstattung ist noch offen. " : ""}Öffnet die Erstattung im Marktplatz und schreibt unten die Antwort, dass umgehend erstattet wird.` : l.copy ? `Öffnet die Bestellliste und kopiert die Nummer ${l.copy} für die Suche dort.` : undefined}>
              {l.label} ↗
            </a>
          ))}
        </div>
      )}
      {links.filter((l) => l.copy).map((l) => (
        <p key={`copy-${l.href}`} className="small muted">{l.label.replace(/^Bestellung bei /, "")} hat keinen direkten Link zur einzelnen Bestellung: Beim Klick wird {l.copy} kopiert, dort in die Suche einfügen.</p>
      ))}
      {origin && <div className="kv"><span>Herkunft</span><span title={origin.detail}>{origin.label}{origin.via === "text" ? " (laut Kundentext)" : ""}</span></div>}
      <div className="kv"><span>Auftrag</span><strong>{order.orderNumber ?? order.id}</strong></div>
      {order.orderNumberAtCustomer && <div className="kv"><span>Marktplatz-Nr.</span><span>{order.orderNumberAtCustomer}</span></div>}
      <div className="kv"><span>Datum / Status</span><span>{fmtDate(order.orderDate)} · {order.status ?? "–"}</span></div>
      {returns}
      <h4>Positionen</h4>
      <ul>
        {order.lines.map((l) => {
          const unitKg = l.grossWeightKg ?? l.netWeightKg;
          const cl = check?.applicable ? check.lines.find((x) => x.lineId === l.id) : undefined;
          const erp = l.returnedQuantity ?? 0;
          // The return check counts the returns themselves; weclapp's returnedQuantity on the line is often not updated.
          const back = cl?.isSet ? "Set, gezählt an den Teilen" : cl && cl.received !== erp ? `zurück ${cl.received} laut Retoure, am Auftrag ${erp}` : `retourniert ${cl ? cl.received : erp}`;
          const stock = stockLabel(l.stock, order.provider, order.retrievedAt, fmtDate);
          const href = safeArticleHref(l.articleUrl);
          const erpName = order.provider === "plentymarkets" ? "plentymarkets" : "weclapp";
          return (
            <li key={l.id}>
              {l.quantity} × {l.title} <span className="muted small">(versendet {l.shippedQuantity ?? 0}, {back}{cl?.partOf ? `, Teil von „${cl.partOf}“` : ""}{unitKg ? `, je ${formatKg(unitKg)}` : ""})</span>
              {stock && <span className={`line-stock ${stock.tone}`} title={stock.title}>{stock.text}</span>}
              {href && <a className="line-article small" href={href} target="_blank" rel="noopener noreferrer" title={`Artikel${l.articleNumber ? ` ${l.articleNumber}` : ""} in ${erpName} öffnen`}>Artikel ↗</a>}
            </li>
          );
        })}
      </ul>
      <h4>Lieferungen ({order.shipments.length})</h4>
      {order.shipments.length === 0 && <p className="muted small">Keine Lieferung in weclapp angelegt.</p>}
      {order.shipments.map((s) => (
        <div key={s.id} className="shipment">
          <div><strong>{s.shipmentNumber ?? s.id}</strong> · ERP-Status {s.erpStatus ?? "–"} {s.erpStatusAt ? `(${fmtDate(s.erpStatusAt)})` : ""}</div>
          <div className="small muted">{s.items.map((i) => `${i.quantity} × ${i.title ?? "?"}`).join(", ")}</div>
          {s.parcels.length === 0 ? (
            <div className="small warn-text">Keine Sendungsnummer hinterlegt.</div>
          ) : (
            <ul>
              {s.parcels.map((p, i) => (
                <li key={p.id ?? i} className="small">
                  Paket {i + 1}: {p.trackingId ?? "ohne Nummer"}{" "}
                  {trackingHref(p.trackingUrl, p.trackingId) ? <a href={trackingHref(p.trackingUrl, p.trackingId)} target="_blank" rel="noreferrer noopener">Trackinglink</a> : <span className="muted">kein Link</span>}
                  {p.source === "legacy_package_tracking" && <span className="muted"> (altes Einzelfeld)</span>}
                  {p.weightKg !== undefined && <span className="muted"> · {formatKg(p.weightKg)}</span>}
                </li>
              ))}
            </ul>
          )}
        </div>
      ))}
      <WeightBox order={order} />
      <p className="muted small">ERP-Status ist eine Buchung in weclapp, kein Scan des Paketdienstes. Ein Trackinglink belegt weder Versand noch Zustellung.</p>
      {invoices}
      <p className="muted small">Abgerufen: {fmtDate(order.retrievedAt)}</p>
    </div>
  );
}

type DraftJob =
  | { state: "writing"; decision: string | null; auto?: boolean; attempts: number; lastError: string | null; retryAt: string | null }
  | { state: "failed"; decision: string | null; auto?: boolean; error: string; at: string }
  | { state: "skipped"; decision: string | null; at: string };

const DECISION_LABEL: Record<string, string> = { customer_right: "Kunde hat recht", customer_wrong: "Kunde hat nicht recht", ask_customer: "Erst nachfragen", wrap_up: "Abschluss mit Dank", custom: "Individuell", invoice: "Rechnung senden", refund: "Bestellung erstatten", cancel: "Storno bestätigen" };
const WRITER_NOTE: Record<string, string> = {
  own_key: "Die Antwort schreibt Claude über euren Schlüssel. Jede Antwort, auch der Vorschlag beim Eingang, kostet Claude-Guthaben (meist 3 bis 6 Cent).",
  installation: "Die Antwort schreibt Claude. Jede Antwort, auch der Vorschlag beim Eingang, kostet Claude-Guthaben (meist 3 bis 6 Cent).",
  rules: "Die Antwort kommt aus einer Vorlage, ohne KI-Kosten.",
};

/**
 * A neutral reply proposal is written on arrival (if switched on in the settings). A decision
 * button rewrites it with that decision; nothing is ever sent without a person's click.
 */
function Decision({ current, hasDraft, writer, pendingOrder, invoices, orderUnique, onInvoice, onDecide, onCompose, snippets, onSnippet, files, draftJob }: {
  current: string | null; hasDraft: boolean; writer: string; pendingOrder: boolean; invoices: string[]; orderUnique: boolean; onInvoice: () => void; onDecide: (decision: string) => Promise<void>; onCompose: (instruction: string) => void;
  draftJob: DraftJob | null;
  snippets: SnippetInfo[]; onSnippet: (snippetId: string) => void;
  files: React.ComponentProps<typeof WaitingFiles>;
}) {
  const [fetching, setFetching] = useState(false);
  const [custom, setCustom] = useState(false);
  const [instruction, setInstruction] = useState("");
  const [busy, setBusy] = useState(false);
  // Right at the buttons: what the click started, or why it failed. Never silent.
  const [asking, setAsking] = useState<string | null>(null);
  const [clickError, setClickError] = useState<string | null>(null);
  const ai = writer !== "rules";
  const writing = asking !== null || draftJob?.state === "writing";
  const label = (key: string | null | undefined) => (key ? `„${DECISION_LABEL[key] ?? key}“` : "");
  // The proposal written on arrival has no decision: say so instead of an empty label.
  const what = (key: string | null | undefined, auto?: boolean) => (!key && auto ? "den Antwortvorschlag" : key ? `die Antwort ${label(key)}` : "die Antwort");
  const decide = async (key: string) => {
    if (writing) return;
    setClickError(null);
    setAsking(key);
    try {
      await onDecide(key);
    } catch (err) {
      setClickError(`Antwort ${label(key)} nicht angestoßen: ${(err as Error).message}`);
    } finally {
      setAsking(null);
    }
  };
  return (
    <div className="decision">
      <p className="small"><strong>{hasDraft ? "Andere Entscheidung? Dann wird die Antwort neu geschrieben." : "Entscheiden, dann wird die Antwort geschrieben."}</strong>{pendingOrder ? " Die Bestellung wird noch gesucht." : ""}</p>
      <div className="row wrap">
        {Object.entries(DECISION_LABEL).filter(([key]) => key !== "custom" && key !== "invoice" && key !== "refund" && key !== "wrap_up").map(([key, label]) => (
          <button key={key} className={current === key ? "primary" : key === "customer_right" && !hasDraft ? "primary" : ""} disabled={writing} aria-busy={asking === key || (draftJob?.state === "writing" && draftJob.decision === key)} onClick={() => void decide(key)}>
            {(asking === key || (asking === null && draftJob?.state === "writing" && draftJob.decision === key)) && <span className="spinner" aria-hidden="true" />}{label}
          </button>
        ))}
        <button className={custom || current === "custom" ? "primary" : ""} aria-expanded={custom} onClick={() => setCustom(!custom)}>Individuell</button>
        <button
          className={current === "invoice" ? "primary" : ""}
          disabled={fetching}
          onClick={async () => { setFetching(true); try { await onInvoice(); } finally { setFetching(false); } }}
          title="Holt die Rechnungs-PDF der zugeordneten Bestellung aus weclapp und hängt sie an eine Antwort aus der Vorlage (ohne KI-Kosten). Gesendet wird erst mit Klick auf Senden."
        >{fetching ? "Holt Rechnung …" : "Rechnung senden"}</button>
        {snippets.length > 0 && (
          <span className="snippet-pick">
            <select value="" onChange={(e) => e.target.value && onSnippet(e.target.value)} aria-label="Textbaustein als Antwort" title="Antwort aus einem Textbaustein, mit Daten aus weclapp gefüllt, ohne KI-Kosten">
              <option value="">Textbaustein …</option>
              {snippets.map((sn) => <option key={sn.id} value={sn.id}>{sn.title}</option>)}
            </select>
          </span>
        )}
      </div>
      {writing && (
        <p className="notice ok writing" role="status">
          <span className="spinner" aria-hidden="true" />
          <span>{ai ? "Claude schreibt" : "Die Vorlage schreibt"} {what(asking ?? draftJob?.decision, asking === null && draftJob?.state === "writing" && draftJob.auto)} … {ai ? "Das dauert meist 10 bis 30 Sekunden." : ""} Sie erscheint dann unten im Antwortfeld.
          {draftJob?.state === "writing" && draftJob.lastError && (
            <><br />Versuch {draftJob.attempts} ist fehlgeschlagen: {draftJob.lastError}{draftJob.retryAt ? ` Neuer Versuch ${fmtDate(draftJob.retryAt)}.` : ""}</>
          )}
          </span>
        </p>
      )}
      {clickError && <p className="notice bad" role="alert">{clickError}</p>}
      {!writing && draftJob?.state === "failed" && (
        <p className="notice bad" role="alert">{what(draftJob.decision, draftJob.auto).replace(/^d/, "D")} konnte nicht geschrieben werden ({fmtDate(draftJob.at)}): {draftJob.error} Bitte erneut klicken oder „Individuell“ nutzen.</p>
      )}
      {!writing && draftJob?.state === "skipped" && (
        <p className="notice bad" role="alert">Es wurde keine neue Antwort {label(draftJob.decision)} geschrieben, weil inzwischen eine neue Kundennachricht eingegangen ist. Bitte die neue Nachricht lesen und erneut entscheiden.</p>
      )}
      <p className="small muted">
        „Rechnung senden“: {!orderUnique ? "geht erst, wenn die Bestellung eindeutig zugeordnet ist." : invoices.length ? `holt ${invoices.length > 1 ? "die Rechnungen" : "die Rechnung"} ${invoices.join(", ")} als PDF aus weclapp, ohne KI-Kosten.` : "sucht die Rechnung der Bestellung in weclapp und holt sie als PDF, ohne KI-Kosten."}
      </p>
      {custom && (
        <form className="custom-reply" onSubmit={(e) => { e.preventDefault(); if (!instruction.trim()) return; setBusy(true); onCompose(instruction); setCustom(false); setInstruction(""); setBusy(false); }}>
          <label className="field"><span>Was soll der Kunde als Antwort bekommen?</span>
            <textarea rows={4} value={instruction} onChange={(e) => setInstruction(e.target.value)} placeholder="z. B. Sorry für die Verwechslung, die richtige Dose geht heute raus, die falsche darf er behalten." autoFocus />
          </label>
          <div className="row wrap">
            <button type="submit" className="primary" disabled={busy || !instruction.trim()}>{ai ? "Ausformulieren" : "Als Antwort übernehmen"}</button>
            <span className="small muted">{ai ? "Claude formuliert daraus eine freundliche, vollständige Antwort (kostet Claude-Guthaben)." : "Ohne Claude-Schlüssel wird dein Text mit Anrede und Signatur übernommen."}</span>
          </div>
        </form>
      )}
      {!hasDraft && <WaitingFiles {...files} />}
      <p className="small muted">{WRITER_NOTE[writer] ?? WRITER_NOTE.rules}</p>
    </div>
  );
}

function DraftEditor(props: {
  snippets: SnippetInfo[]; renderSnippet: (snippetId: string) => Promise<{ text: string; missing: string[] }>; onEditing: (editing: boolean) => void;
  draft: Draft; canEdit: boolean; send: CaseData["send"];
  onSave: (body: string) => void; onSend: (ack: boolean) => void; onDiscard: () => void; canPolish: boolean; onPolish: (body: string) => void;
  documents: DocumentInfo[]; caseFiles: CaseFile[]; replyFiles: { supported: boolean; note: string }; documentBase: string; onDocuments: (ids: string[]) => void; onUpload: (file: File) => void;
  invoiceLabel: string | null; onInvoice: () => void;
}) {
  const { draft, canEdit, send } = props;
  const notice = sendNotice(send);
  const [body, setBody] = useState(draft.body);
  const [ack, setAck] = useState(false);
  const [polishing, setPolishing] = useState(false);
  const dirty = body !== draft.body;
  const area = useRef<HTMLTextAreaElement>(null);
  const [snippetNote, setSnippetNote] = useState<string | null>(null);
  const { onEditing } = props;
  useEffect(() => { onEditing(dirty); }, [dirty, onEditing]);
  useEffect(() => () => onEditing(false), [onEditing]);
  const insertSnippet = async (snippetId: string) => {
    try {
      const r = await props.renderSnippet(snippetId);
      const el = area.current;
      const at = el ? el.selectionStart : body.length;
      const end = el ? el.selectionEnd : body.length;
      setBody(body.slice(0, at) + r.text + body.slice(end));
      setSnippetNote(r.missing.length ? `Eingefügt. Ohne Wert geblieben: ${r.missing.map((m) => `{${m}}`).join(", ")}. Bitte ausfüllen, dann speichern.` : "Eingefügt. Bitte speichern.");
    } catch (err) {
      setSnippetNote((err as Error).message);
    }
  };
  const blocking = draft.issues.filter((i) => i.severity === "block");
  const warnings = draft.issues.filter((i) => i.severity === "warn");
  return (
    <div className="draft">
      <div className="row wrap small">
        {draft.risks.map((r) => <span key={r} className="pill warn">Achtung: {RISK_LABEL[r] ?? r}</span>)}
        <span className="muted">{draft.decision ? `${DECISION_LABEL[draft.decision] ?? draft.decision}, ` : ""}{!draft.decision && (draft.generated_by === "claude" || draft.generated_by === "rules") ? "Vorschlag beim Eingang, " : ""}Entwurf {draft.generated_by === "rules" ? "aus Vorlage" : draft.generated_by === "snippet" ? "aus Textbaustein" : draft.generated_by === "person" ? "nach deiner Vorgabe" : "von der KI"}{draft.example_count ? `, mit ${draft.example_count} ${draft.example_count === 1 ? "früheren Antwort" : "früheren Antworten"} eures Teams als Vorbild` : ""}{draft.status === "edited" ? ", bearbeitet" : ""}, {fmtDate(draft.updated_at)}{closesOnSend(draft.decision) ? ". Nach dem Senden ist der Fall erledigt." : ""}</span>
      </div>
      <textarea ref={area} value={body} onChange={(e) => setBody(e.target.value)} rows={10} readOnly={!canEdit} />
      {canEdit && props.snippets.length > 0 && (
        <div className="row wrap small snippet-pick">
          <select value="" onChange={(e) => e.target.value && void insertSnippet(e.target.value)} aria-label="Textbaustein einfügen">
            <option value="">Textbaustein einfügen …</option>
            {props.snippets.map((sn) => <option key={sn.id} value={sn.id}>{sn.title}</option>)}
          </select>
          {snippetNote && <span className="muted">{snippetNote}</span>}
        </div>
      )}
      <DraftFiles draft={draft} canEdit={canEdit && !dirty} documents={props.documents} caseFiles={props.caseFiles} replyFiles={props.replyFiles} base={props.documentBase} invoiceLabel={props.invoiceLabel} onChange={props.onDocuments} onUpload={props.onUpload} onInvoice={props.onInvoice} />
      {(blocking.length > 0 || warnings.length > 0) && (
        <ul className="issues">
          {blocking.map((i, n) => <li key={`b${n}`} className="error">Blockiert: {i.message}</li>)}
          {warnings.map((i, n) => <li key={`w${n}`} className="warn-text">Hinweis: {i.message}</li>)}
        </ul>
      )}
      {draft.damage_assessment && (
        <div className="damage-assessment small">
          <strong>KI-Einschätzung {draft.damage_assessment.photos === 1 ? "des Kundenfotos" : "der Kundenfotos"}:</strong> {draft.damage_assessment.finding}
          {draft.damage_assessment.refundPercent !== null && <> · <strong>Vorschlag: {draft.damage_assessment.refundPercent} % Teilerstattung</strong> <span className="muted">(im Text als Angebot, nichts wird automatisch erstattet)</span></>}
        </div>
      )}
      {draft.missing_information.length > 0 && <p className="small"><strong>Fehlende Angaben:</strong> {draft.missing_information.join("; ")}</p>}
      {draft.suggested_actions.filter((a) => a !== "none").length > 0 && (
        <p className="small"><strong>Vorgeschlagene nächste Schritte (nur Hinweis, keine automatische Aktion):</strong> {draft.suggested_actions.filter((a) => a !== "none").map((a) => ACTION_LABEL[a] ?? a).join(", ")}</p>
      )}
      <details className="small">
        <summary>Belegte Fakten ({draft.facts.length}), davon zitiert {draft.cited_fact_ids.length}</summary>
        <ul>{draft.facts.map((f) => <li key={f.id} className={draft.cited_fact_ids.includes(f.id) ? "" : "muted"}><code>{f.id}</code> {f.text} <span className="muted">[{f.source}]</span></li>)}</ul>
      </details>
      {canEdit && (
        <div className="row wrap actions">
          {dirty && <button onClick={() => props.onSave(body)}>Änderungen speichern</button>}
          {props.canPolish && <button onClick={() => { setPolishing(true); props.onPolish(body); }} disabled={polishing || !body.trim()} title="Formuliert deinen Text freundlich und kundenorientiert (Claude, kostet Guthaben)">{polishing ? "Formuliert …" : "Freundlich formulieren"}</button>}
          <button className="ghost danger" onClick={props.onDiscard}>Verwerfen</button>
          <span className="spacer" />
          {warnings.length > 0 && <label className="small"><input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} /> Hinweise geprüft</label>}
          <button className="primary" disabled={!send.allowed || dirty || blocking.length > 0 || (warnings.length > 0 && !ack)} onClick={() => props.onSend(ack)} title={dirty ? "Erst speichern" : undefined}>Senden</button>
        </div>
      )}
      {notice.status && <p className="small"><span className={`pill ${notice.status.tone}`}>{notice.status.text}</span></p>}
      {notice.blocked.length > 0 && (
        <div className="send-blocked small">
          <strong>Senden ist gesperrt</strong>
          <ul>{notice.blocked.map((b) => <li key={b}>{b}</li>)}</ul>
          {notice.setupHint && <p className="muted">Freischalten in den Einstellungen: bei Marktplätzen auf der Karte des Marktplatzes, bei normalen E-Mails unter Anbindungen auf der Karte „Microsoft-Postfach“. Bis dahin den Text kopieren und im Marktplatz selbst senden.</p>}
        </div>
      )}
    </div>
  );
}

interface DocumentInfo { id: string; name: string; size: number }
interface SnippetInfo { id: string; title: string }

/** Date input next to "Wartet": on that day (8:00) the case comes back under "Anfragen". */
function FollowUp({ value, onSet }: { value: string | null; onSet: (iso: string | null) => void }) {
  const toInput = (iso: string) => {
    const d = new Date(iso);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  };
  const tomorrow = new Date(Date.now() + 86_400_000);
  return (
    <label className="follow-up small">Wiedervorlage am
      <input type="date" min={toInput(tomorrow.toISOString())} value={value ? toInput(value) : ""}
        onChange={(e) => {
          if (!e.target.value) return onSet(null);
          const [y, m, d] = e.target.value.split("-").map(Number);
          onSet(new Date(y!, m! - 1, d!, 8, 0, 0).toISOString());
        }} />
      {value && <button className="link" onClick={() => onSet(null)}>entfernen</button>}
    </label>
  );
}

const fmtSize = (bytes: number) => (bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1).replace(".", ",")} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`);

interface CaseFile { id: string; name: string; size: number; content_type: string; source: "upload" | "erp_invoice" | "return_label"; for_next_reply?: boolean }

const MAX_FILE = 3 * 1024 * 1024;

function readBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).replace(/^data:[^,]*,/, ""));
    reader.onerror = () => reject(new Error("Die Datei konnte nicht gelesen werden."));
    reader.readAsDataURL(file);
  });
}

/** Accepted by every channel that takes files; the server checks the content again. */
const FILE_ACCEPT = "application/pdf,.pdf,image/jpeg,.jpg,.jpeg,image/png,.png";

/**
 * "Datei anhängen" before a reply is written: the file waits with the case and goes
 * onto the next reply, whichever decision writes it.
 */
function WaitingFiles({ waiting, replyFiles, base, templates, invoiceLabel, onUpload, onTemplate, onInvoice, onRemove }: {
  waiting: CaseFile[]; replyFiles: { supported: boolean; note: string }; base: string; templates: DocumentInfo[]; invoiceLabel: string | null;
  onUpload: (file: File) => void; onTemplate: (id: string) => void; onInvoice: () => void; onRemove: (id: string) => void;
}) {
  if (!replyFiles.supported) {
    return (
      <div className="draft-files small">
        <strong>Anhang</strong>
        <button disabled title={replyFiles.note}>Datei anhängen</button>
        <span className="muted">{replyFiles.note}</span>
      </div>
    );
  }
  const used = waiting.reduce((sum, f) => sum + f.size, 0);
  return (
    <div className="draft-files small">
      <strong>Anhang</strong>
      {waiting.map((f) => (
        <span key={f.id} className="file-chip">
          <a href={`${base}/${f.id}`} download>{f.name}</a> <span className="muted">({fmtSize(f.size)})</span>
          <button className="link" onClick={() => onRemove(f.id)} aria-label={`${f.name} entfernen`}>entfernen</button>
        </span>
      ))}
      {waiting.length < 3 && <FilePick used={used} templates={templates} invoiceLabel={waiting.some((f) => f.source === "erp_invoice") ? null : invoiceLabel} onUpload={onUpload} onTemplate={onTemplate} onInvoice={onInvoice} />}
      <span className="muted">{waiting.length ? "Geht mit der nächsten Antwort raus, egal welche Entscheidung du wählst. " : "PDF, JPG oder PNG, bis 3 Dateien. "}{replyFiles.note}</span>
    </div>
  );
}

/**
 * "Datei anhängen" oder "aus Vorlage wählen": upload first, then the stored templates
 * (Einstellungen › Dokumente) and the order's invoice from weclapp.
 */
function FilePick({ used, templates, invoiceLabel, onUpload, onTemplate, onInvoice }: {
  used: number; templates: Array<{ id: string; name: string; size: number }>; invoiceLabel: string | null;
  onUpload: (file: File) => void; onTemplate: (id: string) => void; onInvoice: () => void;
}) {
  const [tooBig, setTooBig] = useState(false);
  const empty = templates.length === 0 && !invoiceLabel;
  return (
    <div className="file-actions">
      <label className="file-pick" title="PDF, JPG oder PNG, zusammen höchstens 3 MB je Antwort">
        <input
          type="file"
          accept={FILE_ACCEPT}
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = "";
            if (!file) return;
            if (used + file.size > MAX_FILE) { setTooBig(true); return; }
            setTooBig(false);
            onUpload(file);
          }}
        />
        <span className="button">Datei anhängen</span>
      </label>
      <span className="muted">oder</span>
      <select
        value=""
        disabled={empty}
        title={empty ? "Noch keine Vorlagen. Hinterlegen unter Einstellungen › Dokumente." : undefined}
        aria-label="Anhang aus Vorlage wählen"
        onChange={(e) => {
          const v = e.target.value;
          if (!v) return;
          if (v === INVOICE_OPTION) onInvoice(); else onTemplate(v);
        }}
      >
        <option value="">{empty ? "aus Vorlage wählen (keine hinterlegt)" : "aus Vorlage wählen …"}</option>
        {invoiceLabel && <option value={INVOICE_OPTION}>{invoiceLabel}</option>}
        {templates.map((d) => <option key={d.id} value={d.id}>{d.name} ({fmtSize(d.size)})</option>)}
      </select>
      {tooBig && <span className="error">Zu groß: höchstens 3 MB je Antwort, alle Anhänge zusammen.</span>}
    </div>
  );
}

const INVOICE_OPTION = "__invoice";

/** Label of the invoice choice, or null when there is no uniquely linked order. */
function invoiceChoice(invoices: string[], orderUnique: boolean): string | null {
  if (!orderUnique) return null;
  return invoices.length ? `Rechnung ${invoices.join(", ")} aus weclapp` : "Rechnung aus weclapp";
}

/**
 * Files that go out with this reply, approved together with the text: workspace PDFs,
 * files of this case (invoice from weclapp) or a file uploaded just for this reply.
 * Shown in every channel; where the channel takes no files it says so and why.
 */
function DraftFiles({ draft, canEdit, documents, caseFiles, replyFiles, base, invoiceLabel, onChange, onUpload, onInvoice }: {
  draft: Draft; canEdit: boolean; documents: DocumentInfo[]; caseFiles: CaseFile[]; replyFiles: { supported: boolean; note: string }; base: string; invoiceLabel: string | null;
  onChange: (ids: string[]) => void; onUpload: (file: File) => void; onInvoice: () => void;
}) {
  const chosen = draft.document_ids ?? [];
  const all: Array<{ id: string; name: string; size: number }> = [...caseFiles, ...documents];
  const available = all.filter((d) => !chosen.includes(d.id));
  const nameOf = (id: string) => all.find((d) => d.id === id)?.name ?? "Dokument (aus der Liste entfernt)";
  const used = chosen.reduce((sum, id) => sum + (all.find((d) => d.id === id)?.size ?? 0), 0);
  const invoiceAttached = caseFiles.some((f) => f.source === "erp_invoice" && chosen.includes(f.id));
  if (!replyFiles.supported) {
    return (
      <div className="draft-files small">
        <strong>Anhang</strong>
        {canEdit && <button disabled title={replyFiles.note}>Datei anhängen</button>}
        <span className="muted">{replyFiles.note}</span>
        {caseFiles.map((f) => <span key={f.id} className="file-chip"><a href={`${base}/${f.id}`} download>{f.name}</a> <span className="muted">zum Herunterladen</span></span>)}
      </div>
    );
  }
  return (
    <div className="draft-files small">
      <strong>Anhang</strong>
      {chosen.map((id) => (
        <span key={id} className="file-chip">
          <a href={`${base}/${id}`} download>{nameOf(id)}</a>
          {canEdit && <button className="link" onClick={() => onChange(chosen.filter((x) => x !== id))} aria-label={`${nameOf(id)} entfernen`}>entfernen</button>}
        </span>
      ))}
      {canEdit && chosen.length < 3 && (
        <FilePick
          used={used}
          templates={available}
          invoiceLabel={invoiceAttached ? null : invoiceLabel}
          onUpload={onUpload}
          onTemplate={(id) => onChange([...chosen, id])}
          onInvoice={onInvoice}
        />
      )}
      {chosen.length === 0 && <span className="muted">kein Anhang</span>}
      {chosen.length > 0 && <span className="muted">{replyFiles.note}</span>}
    </div>
  );
}

function NoteForm({ onSubmit }: { onSubmit: (body: string) => void }) {
  const [body, setBody] = useState("");
  return (
    <form onSubmit={(e) => { e.preventDefault(); if (body.trim()) { onSubmit(body); setBody(""); } }}>
      <textarea rows={3} value={body} onChange={(e) => setBody(e.target.value)} placeholder="Interne Notiz" />
      <button type="submit">Notiz speichern</button>
    </form>
  );
}

type Remember = "none" | "address" | "domain" | "subject";

type MailCategory = "support" | "info" | "system";
const CATEGORY_LABEL: Record<MailCategory, string> = { support: "Kundenanfrage", info: "Werbung/Info", system: "Systemmail" };

function CategoryBar({ category, reason, sender, subject, base, canEdit, onSet }: {
  category: MailCategory; reason: string | null; sender: string; subject: string; base: string; canEdit: boolean;
  onSet: (category: MailCategory, remember: Remember, pattern?: string) => void;
}) {
  const [asking, setAsking] = useState<false | "pick" | "choose" | "subject">(false);
  const [target, setTarget] = useState<MailCategory>(category === "support" ? "info" : "support");
  const domain = sender.includes("@") ? sender.slice(sender.lastIndexOf("@") + 1) : "";
  const close = () => setAsking(false);
  const start = (t: MailCategory) => { setTarget(t); setAsking("choose"); };
  const choices = asking === "subject" ? (
    <SubjectRuleEditor subject={subject} target={target} base={base} onCancel={close} onSave={(pattern) => { close(); onSet(target, "subject", pattern); }} />
  ) : (
    <div className="row wrap">
      <button onClick={() => { close(); onSet(target, "none"); }}>Nur diese Mail</button>
      {subject.trim() && <SubjectPatternButton subject={subject} target={target} base={base} onClick={() => setAsking("subject")} />}
      {sender && <button onClick={() => { close(); onSet(target, "address"); }}>Alle von {sender}</button>}
      {domain && <button onClick={() => { close(); onSet(target, "domain"); }}>Alle von @{domain}</button>}
      <button className="link" onClick={close}>Abbrechen</button>
    </div>
  );
  const heading = target === "support" ? "Als Kundenanfrage behandeln:" : target === "system" ? "Als Systemmail einordnen, ohne Antwort:" : "Als Werbung/Info einordnen, ohne Antwort:";
  if (category !== "support") {
    const other: MailCategory = category === "info" ? "system" : "info";
    const label = isSystemMail({ category, subject, category_reason: reason }) ? systemMailLabel(subject) : "Werbung oder Info";
    return (
      <div className={`notice info-bar${asking === "subject" ? " wide" : ""}`}>
        <div><strong>{label}</strong>, kein Antwortentwurf.{reason ? <span className="muted"> Erkannt an: {reason}.</span> : null}</div>
        {canEdit && (asking ? <><div className="small">{heading}</div>{choices}</> : (
          <div className="row wrap">
            <button onClick={() => start("support")}>Ist eine Kundenanfrage</button>
            <button className="ghost" onClick={() => start(other)}>Ist {other === "system" ? "eine Systemmail" : "Werbung"}</button>
          </div>
        ))}
      </div>
    );
  }
  if (!canEdit) return null;
  if (asking === "pick") {
    return (
      <div className="notice info-bar"><div className="small">Keine Kundenanfrage, sondern:</div>
        <div className="row wrap">
          <button onClick={() => start("info")}>Werbung oder Info</button>
          <button onClick={() => start("system")}>Systemmail</button>
          <button className="link" onClick={close}>Abbrechen</button>
        </div>
      </div>
    );
  }
  return asking ? (
    <div className={`notice info-bar${asking === "subject" ? " wide" : ""}`}><div className="small">{heading}</div>{choices}</div>
  ) : (
    <button className="ghost" onClick={() => setAsking("pick")} title="Als Werbung, Info oder Systemmail einordnen, ohne Antwort">Keine Kundenanfrage</button>
  );
}

/** Shows the proposed pattern itself and how many cases it would catch, so a person can judge it before opening the editor. */
function SubjectPatternButton({ subject, target, base, onClick }: { subject: string; target: MailCategory; base: string; onClick: () => void }) {
  const pattern = subjectPattern(subject);
  const [preview, setPreview] = useState<PatternPreview | null>(null);
  useEffect(() => {
    let stale = false;
    api<PatternPreview>("POST", `${base}/category-rules/preview`, { pattern, category: target })
      .then((p) => { if (!stale) setPreview(p); })
      .catch(() => undefined);
    return () => { stale = true; };
  }, [base, pattern, target]);
  const count = preview?.valid ? `${preview.matching} ${preview.matching === 1 ? "Fall" : "Fälle"}` : preview ? "zu allgemein, bitte anpassen" : "…";
  return (
    <button className="pattern-choice" onClick={onClick} title="Muster ansehen, anpassen und speichern">
      <span>Alle mit diesem Betreff-Muster ({count})</span>
      <code>{pattern}</code>
    </button>
  );
}

const checkPatternText = (raw: string): string => { const c = checkSubjectPattern(raw); return c.ok ? c.pattern : raw; };

interface PatternPreview { pattern: string; valid: boolean; error?: string; matching: number; moving: number; examples: Array<{ id: string; subject: string; category: MailCategory }> }

/** Proposes the subject with amounts and numbers as "*", lets the person edit it and shows what it would catch. */
function SubjectRuleEditor({ subject, target, base, onSave, onCancel }: {
  subject: string; target: MailCategory; base: string; onSave: (pattern: string) => void; onCancel: () => void;
}) {
  const [pattern, setPattern] = useState(() => subjectPattern(subject));
  const [preview, setPreview] = useState<PatternPreview | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  useEffect(() => {
    let stale = false;
    const timer = setTimeout(() => {
      api<PatternPreview>("POST", `${base}/category-rules/preview`, { pattern, category: target })
        .then((p) => { if (!stale) { setPreview(p); setFailed(null); } })
        .catch((err: Error) => { if (!stale) setFailed(err.message); });
    }, 300);
    return () => { stale = true; clearTimeout(timer); };
  }, [base, pattern, target]);
  const current = preview && preview.pattern === checkPatternText(pattern) ? preview : null;
  const label = CATEGORY_LABEL[target];
  return (
    <div className="subject-rule">
      <label className="field"><span>Betreff-Muster (* steht für Beträge, Nummern und andere wechselnde Teile)</span>
        <input value={pattern} onChange={(e) => setPattern(e.target.value)} maxLength={300} spellCheck={false} />
      </label>
      {failed && <p className="error small">{failed}</p>}
      {current && !current.valid && <p className="error small">{current.error}</p>}
      {current?.valid && (
        <div className="small">
          <p>
            Passt auf <strong>{current.matching}</strong> bestehende {current.matching === 1 ? "Fall" : "Fälle"}
            {current.moving > 0 ? <>, davon werden <strong>{current.moving}</strong> als {label} umsortiert</> : null}.
            {" "}Gilt danach für jede neue Mail mit diesem Betreff. Fälle, die schon beantwortet oder von Hand eingeordnet sind, bleiben, wie sie sind.
          </p>
          {current.examples.length > 0 && (
            <ul className="muted">{current.examples.map((e) => <li key={e.id}>{e.subject}{e.category === target ? " (schon so eingeordnet)" : ""}</li>)}</ul>
          )}
        </div>
      )}
      <div className="row wrap">
        <button className="primary" disabled={!current?.valid} onClick={() => onSave(pattern)}>Regel speichern{current?.valid && current.moving > 0 ? ` und ${current.moving} umsortieren` : ""}</button>
        <button className="link" onClick={onCancel}>Abbrechen</button>
      </div>
    </div>
  );
}

const RESOLVE_NOTICE: Record<MarketplaceResolve["state"], string> = {
  open: "Bei Amazon bleibt die letzte Nachricht des Kunden ohne Antwort offen.",
  answered: "Bei Amazon ist die Nachricht durch eure Antwort beantwortet.",
};

/** What "Erledigt" means at the marketplace. Amazon offers no interface for it: closed only in SupportX. */
function ResolveAtMarketplace({ at }: { at: MarketplaceResolve }) {
  if (at.state === "answered") return <p className="small muted resolve-at">Amazon: durch eure Antwort beantwortet.</p>;
  return <p className="small muted resolve-at">Nur in SupportX erledigt. Bei Amazon ist die letzte Nachricht des Kunden noch ohne Antwort.</p>;
}
