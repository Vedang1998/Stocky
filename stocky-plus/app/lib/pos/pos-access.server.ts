import { storedPlanLacks } from "../../billing/entitlements";
import { readPlanSnapshot } from "../../billing/entitlements.server";
import { planNamesWith } from "../../billing/plans";
import type { AdminGraphQLClient } from "../../services/shopify-gql.server";
import type { TenantDb } from "../../tenant/tenant-db.server";

export const POS_NOT_IN_PLAN_MESSAGE = `ProPo in POS comes with the ${planNamesWith("pos.receiving")} plans. This store's orders, counts and transfers are in ProPo in the Shopify admin, on a computer or a phone. The store owner can change plan there, in Billing.`;

/** An Admin API client for a request whose staff have no admin session. */
export async function offlineAdmin(
  shopDomain: string,
): Promise<AdminGraphQLClient> {
  const { unauthenticated } = await import("../../shopify.server");
  return (await unauthenticated.admin(shopDomain, { whileRequestWaits: true }))
    .admin;
}

/**
 * Whether the shop's plan leaves ProPo in POS out (`pos.receiving`, on Growth
 * and Pro). Every POS request asks, reading or writing.
 *
 * A shop without an active plan is not refused here: staff may still finish a
 * document in progress (owner decision 2026-12-11, decision 5), and
 * `requirePosPlanFor` refuses the rest. A plan whose recorded end has passed
 * is read from Shopify again first, as staff at the till cannot open Billing
 * (R180-5).
 */
export async function planLeavesOutPos(
  db: TenantDb,
  adminFor: (shopDomain: string) => Promise<AdminGraphQLClient> = offlineAdmin,
): Promise<boolean> {
  const settings = await readPlanSnapshot(db, () =>
    adminFor(db.authority.myshopifyDomain),
  );
  return storedPlanLacks(settings, "pos.receiving");
}
