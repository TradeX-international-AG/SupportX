import { AMAZON_ORDER_ID } from "../core/amazon-refund.ts";
import { AmazonOrdersClient, AmazonOrdersError, type AmazonOrderItem, type AmazonOrderStatus, type AmazonOrdersErrorCode } from "../connectors/amazon/orders.ts";
import { accountName, amazonClientConfig, caseAmazonListingAccess, pickConnection } from "./amazon-listings.ts";
import { audit } from "./audit.ts";
import { requireRole, ServiceError, type Actor, type AppContext } from "./context.ts";

export type AmazonOrderStatusResult =
  | { orderId: string; ok: true; order: AmazonOrderStatus; items?: AmazonOrderItem[] }
  | { orderId: string; ok: false; code: AmazonOrdersErrorCode; message: string };

/** Read on a person's request, using the repository's authenticated actor boundary. */
export async function amazonOrderStatus(ctx: AppContext, actor: Actor, input: { accountId?: string; orderIds: string[]; includeItems?: boolean }): Promise<{ account: { id: string; name: string }; results: AmazonOrderStatusResult[] }> {
  requireRole(actor, ["owner", "agent", "viewer"]);
  if (actor.type !== "user") throw new ServiceError(403, "FORBIDDEN", "Nur auf Anfrage einer Person.");
  if (!Array.isArray(input.orderIds) || !input.orderIds.length || input.orderIds.length > 50 || input.orderIds.some((id) => typeof id !== "string" || !AMAZON_ORDER_ID.test(id.trim()))) {
    throw new ServiceError(400, "INVALID", "Bitte 1 bis 50 Amazon-Bestellnummern im Format 123-1234567-1234567 angeben.");
  }
  const ids = [...new Set(input.orderIds.map((id) => id.trim()))];
  const row = await pickConnection(ctx.db, actor.workspaceId, input.accountId);
  let client: AmazonOrdersClient;
  try {
    client = new AmazonOrdersClient(await amazonClientConfig(ctx, ctx.db, row));
  } catch (error) {
    throw new ServiceError(409, "NOT_CONNECTED", (error as Error).message);
  }
  const results: AmazonOrderStatusResult[] = [];
  let rateLimited = false;
  for (const orderId of ids) {
    try {
      // Share the exhausted retry budget across the entire batch.
      if (rateLimited) throw new AmazonOrdersError("RATE_LIMIT");
      const order = await client.getOrder(orderId);
      if (!order) throw new AmazonOrdersError("NOT_FOUND");
      if (!row.marketplace_ids.includes(order.marketplaceId)) throw new AmazonOrdersError("WRONG_ACCOUNT");
      const items = input.includeItems ? await client.getOrderItems(orderId) : undefined;
      results.push({ orderId, ok: true, order, ...(items ? { items } : {}) });
    } catch (error) {
      const safe = error instanceof AmazonOrdersError ? error : new AmazonOrdersError("AMAZON_ERROR");
      if (safe.code === "RATE_LIMIT") rateLimited = true;
      results.push({ orderId, ok: false, code: safe.code, message: safe.message });
    }
  }
  await audit(ctx.db, actor, "amazon.order_status_read", "amazon_account", row.id, {
    results: results.map((r) => ({ orderId: r.orderId, outcome: r.ok ? "ok" : r.code })),
  });
  return { account: { id: row.id, name: accountName(row) }, results };
}

/** Local account metadata only; never contacts Amazon. */
export async function amazonOrderAccounts(ctx: AppContext, actor: Actor): Promise<Array<{ id: string; name: string }>> {
  requireRole(actor, ["owner", "agent", "viewer"]);
  if (actor.type !== "user") throw new ServiceError(403, "FORBIDDEN", "Nur auf Anfrage einer Person.");
  return (await caseAmazonListingAccess(ctx.db, actor.workspaceId))?.accounts.map(({ id, name }) => ({ id, name })) ?? [];
}
