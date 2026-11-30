/**
 * Is the customer's question still open at the marketplace? Pure; used by the case view.
 *
 * Amazon has no interface to mark a buyer message as resolved or "no response
 * needed": the SP-API Messaging API only sends certain message types and has no
 * read or resolve call (checked again 2026-11-30). What exists: a reply through the
 * buyer-seller relay counts as the answer at Amazon. So "Erledigt" closes the case
 * only in SupportX; while the buyer's last message is unanswered, SupportX offers a
 * friendly closing reply (summary and thanks) as a draft, and the case is closed
 * when it is sent. Nothing here claims the case is closed at Amazon.
 */

export type MarketplaceResolve =
  | { platform: "amazon"; state: "answered" }
  | { platform: "amazon"; state: "open" };

type Msg = { direction: string; kind: string; received_at: string | Date };

/**
 * What is still open at the marketplace for this case. `messages` are the case's own
 * messages plus our copies (kind "own_copy"). Null when the platform has no such step.
 */
export function marketplaceResolve(platform: string, messages: Msg[]): MarketplaceResolve | null {
  if (platform !== "amazon") return null;
  const time = (m: Msg) => new Date(m.received_at).getTime();
  const inbound = messages.filter((m) => m.direction === "inbound" && m.kind === "customer");
  if (!inbound.length) return null;
  const last = Math.max(...inbound.map(time));
  const answered = messages.some((m) => m.direction === "outbound" && time(m) > last);
  return { platform: "amazon", state: answered ? "answered" : "open" };
}
