import { useRef, useState } from "react";
import { api, fmtDate } from "./api.ts";

export interface CaseOrderCancel {
  id: string; order_id: string; order_number: string | null;
  state: "pending" | "cancelled" | "needs_review" | "uncertain" | "failed" | "dismissed";
  order_status: string | null; shipments: Array<{ id: string; number?: string; before?: string; after?: string }>;
  error: string | null; created_at: string; requested_by: string;
}

interface CancelView {
  orderId: string; orderNumber?: string; orderNumberAtCustomer?: string; status?: string; grossAmount?: number; currency?: string;
  shipments: Array<{ id: string; number?: string; status?: string }>;
  blocked?: string;
}

const STATE: Record<CaseOrderCancel["state"], { label: string; tone: string }> = {
  pending: { label: "wird storniert", tone: "muted" },
  cancelled: { label: "in weclapp storniert", tone: "ok" },
  needs_review: { label: "in weclapp prüfen", tone: "warn" },
  uncertain: { label: "unklar, in weclapp nachsehen", tone: "warn" },
  failed: { label: "nicht storniert", tone: "bad" },
  dismissed: { label: "geprüft: nicht storniert", tone: "muted" },
};

const euro = (v: number | undefined, cur = "EUR") => (v === undefined ? "" : new Intl.NumberFormat("de-DE", { style: "currency", currency: cur }).format(v));

/**
 * Case card: refund before invoicing. Without an invoice there is no credit note;
 * the order and its shipments that have not left are cancelled in weclapp. The
 * money goes back through the marketplace.
 */
export function OrderCancelCard({ base, caseId, cancels, canEdit, onDone }: { base: string; caseId: string; cancels: CaseOrderCancel[]; canEdit: boolean; onDone: () => void }) {
  const [view, setView] = useState<CancelView | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ tone: string; text: string } | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const settleDialog = useRef<HTMLDialogElement>(null);
  const [settle, setSettle] = useState<CaseOrderCancel | null>(null);

  const run = async (fn: () => Promise<void>) => {
    setBusy(true); setError(null); setNotice(null);
    try { await fn(); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  const lookup = () => run(async () => setView(await api<CancelView>("POST", `${base}/cases/${caseId}/order-cancel/lookup`)));
  const send = () => { dialog.current?.close(); if (view) void run(async () => {
    const r = await api<{ state: string; orderNumber?: string; error?: string }>("POST", `${base}/cases/${caseId}/order-cancel`, { confirm: true, orderId: view.orderId });
    if (r.state === "cancelled") setNotice({ tone: "ok", text: `Auftrag ${r.orderNumber ?? ""} und Lieferung sind in weclapp storniert. Die Erstattung an den Kunden läuft über den Marktplatz; danach auf der Erstattungsliste abhaken.` });
    else if (r.state === "needs_review") setNotice({ tone: "warn", text: r.error ?? "Bitte in weclapp prüfen." });
    else if (r.state === "uncertain") setNotice({ tone: "warn", text: "Keine Antwort von weclapp. Bitte in weclapp nachsehen, ob storniert wurde, bevor du es noch einmal versuchst." });
    else setNotice({ tone: "bad", text: `Nicht storniert: ${r.error ?? "unbekannter Fehler"}` });
    setView(null);
    onDone();
  }); };
  const settleAs = (outcome: "cancelled" | "not_cancelled") => { settleDialog.current?.close(); if (settle) void run(async () => {
    await api("POST", `${base}/cases/${caseId}/order-cancel/${settle.id}/settle`, { confirm: true, outcome });
    setNotice({ tone: "ok", text: outcome === "cancelled" ? "Vermerkt: in weclapp storniert." : "Vermerkt. Der Auftrag kann neu storniert werden." });
    onDone();
  }); };

  return (
    <section className="card">
      <h3>Storno in weclapp</h3>
      <p className="muted small">Ohne Rechnung gibt es keine Gutschrift. Für die Erstattung werden stattdessen Auftrag und Lieferung in weclapp storniert, solange nichts versendet ist.</p>
      {canEdit && <div className="row"><button onClick={() => void lookup()} disabled={busy}>Storno prüfen</button></div>}
      {error && <p className="notice bad small">{error}</p>}
      {notice && <p className={`notice ${notice.tone} small`}>{notice.text}</p>}
      {view && (
        <div className="stack">
          <div className="facts">
            <div className="kv"><span>Auftrag</span><span>{view.orderNumber ?? view.orderId}{view.grossAmount !== undefined ? ` · ${euro(view.grossAmount, view.currency)}` : ""}</span></div>
            <div className="kv"><span>Status</span><span className="mono">{view.status ?? "unbekannt"}</span></div>
            {view.shipments.map((s) => <div key={s.id} className="kv"><span>Lieferung {s.number ?? s.id}</span><span className="mono">{s.status ?? "unbekannt"}</span></div>)}
          </div>
          {view.blocked ? <p className="small warn-text">{view.blocked}</p>
            : canEdit && <div className="row"><button className="primary" disabled={busy} onClick={() => dialog.current?.showModal()}>Auftrag und Lieferung stornieren …</button></div>}
        </div>
      )}
      <dialog ref={dialog} className="confirm-dialog" aria-labelledby={`oc-confirm-${caseId}`}>
        <h3 id={`oc-confirm-${caseId}`}>Auftrag {view?.orderNumber ?? ""} in weclapp stornieren?</h3>
        <ul className="small">
          {view?.shipments.filter((s) => s.status !== "CANCELLED").map((s) => <li key={s.id}>Lieferung {s.number ?? s.id} wird storniert</li>)}
          <li>Auftrag {view?.orderNumber ?? ""} wird storniert</li>
        </ul>
        <p className="small">Das lässt sich in weclapp nicht einfach rückgängig machen. Geld fließt dadurch nicht zurück; die Erstattung an den Kunden läuft über den Marktplatz.</p>
        <div className="row">
          <button className="primary" onClick={send}>Ja, stornieren</button>
          <button onClick={() => dialog.current?.close()}>Abbrechen</button>
        </div>
      </dialog>
      <dialog ref={settleDialog} className="confirm-dialog" aria-labelledby={`oc-settle-${caseId}`}>
        <h3 id={`oc-settle-${caseId}`}>Unklares Storno klären</h3>
        <p className="small">Bitte in weclapp bei Auftrag {settle?.order_number ?? settle?.order_id} nachsehen, ob er storniert ist.</p>
        <div className="row wrap">
          <button onClick={() => settleAs("cancelled")}>Ist storniert</button>
          <button onClick={() => settleAs("not_cancelled")}>Ist nicht storniert</button>
          <button onClick={() => settleDialog.current?.close()}>Abbrechen</button>
        </div>
      </dialog>
      {cancels.length > 0 && (
        <>
          <h4>Bisher in diesem Fall</h4>
          <ul className="history">
            {cancels.map((n) => (
              <li key={n.id}>
                <span className="muted small">{fmtDate(n.created_at)}</span> Auftrag {n.order_number ?? n.order_id} <span className={`pill ${STATE[n.state].tone}`}>{STATE[n.state].label}</span>
                <div className="muted small">von {n.requested_by}{n.shipments.length ? ` · Lieferung ${n.shipments.map((s) => `${s.number ?? s.id} ${s.after ?? ""}`).join(", ")}` : ""}{n.error ? ` · ${n.error}` : ""}</div>
                {canEdit && n.state === "uncertain" && <button className="small" disabled={busy} onClick={() => { setSettle(n); settleDialog.current?.showModal(); }}>In weclapp geprüft …</button>}
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
