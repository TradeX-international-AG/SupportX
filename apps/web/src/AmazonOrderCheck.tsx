import { useState } from "react";
import { AMAZON_ORDER_ID } from "../../../packages/core/amazon-refund.ts";
import type { AmazonOrderStatusResult } from "../../../packages/services/amazon-orders.ts";
import { api, fmtDate } from "./api.ts";

/** No request until clicked. Result stays in this view only. */
export function AmazonOrderCheck({ base, orderId }: { base: string; orderId?: string }) {
  const [accounts, setAccounts] = useState<Array<{ id: string; name: string }> | null>(null);
  const [accountId, setAccountId] = useState("");
  const [result, setResult] = useState<AmazonOrderStatusResult | null>(null);
  const [accountName, setAccountName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!orderId || !AMAZON_ORDER_ID.test(orderId.trim())) return null;
  const check = async () => {
    setBusy(true); setError(null); setResult(null);
    try {
      const available = accounts ?? await api<Array<{ id: string; name: string }>>("GET", `${base}/amazon-orders/accounts`);
      setAccounts(available);
      if (!available.length) { setError("Kein Amazon-Zugang hinterlegt. Bitte in den Einstellungen unter „Amazon-Konten“ eintragen."); return; }
      if (available.length > 1 && !accountId) { setError("Bitte das Amazon-Konto wählen und erneut prüfen."); return; }
      const response = await api<{ account: { name: string }; results: AmazonOrderStatusResult[] }>("POST", `${base}/sendx/amazon-status`, { accountId: accountId || available[0]!.id, orderIds: [orderId.trim()] });
      setResult(response.results[0] ?? null); setAccountName(response.account.name);
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  };
  return <div className="stack small">
    {!!accounts && accounts.length > 1 && <label>Amazon-Konto <select value={accountId} disabled={busy} onChange={(e) => { setAccountId(e.target.value); setResult(null); setError(null); }}>
      <option value="">Bitte Konto wählen</option>
      {accounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
    </select></label>}
    <button type="button" disabled={busy} onClick={() => void check()}>{busy ? "Fragt Amazon …" : "Bei Amazon prüfen"}</button>
    {error && <p className="notice bad small" role="alert">{error}</p>}
    {result && (result.ok ? <p>Amazon: {result.order.shipped === "storniert" ? "storniert" : `versendet ${result.order.shipped}`} · Versandfrist: {fmtDate(result.order.earliestShipDate)} – {fmtDate(result.order.latestShipDate)}<br /><span className="muted">{accountName} · {orderId} · nur lesend</span></p> : <p className="notice bad small" role="alert">{result.message}</p>)}
  </div>;
}
