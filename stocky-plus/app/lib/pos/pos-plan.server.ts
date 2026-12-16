import {
  PLAN_REFUSAL_HEADER,
  requireActivePlanSnapshot,
} from "../../billing/entitlements.server";
import type { AdminGraphQLClient } from "../../services/shopify-gql.server";
import type { TenantDb } from "../../tenant/tenant-db.server";
import { PosApiError } from "./pos-api.server";

export const POS_NO_PLAN_MESSAGE =
  "ProPo needs an active plan before it can be used here. Ask the store owner to check Billing in the ProPo app.";

/** The shop has a plan but is over its location or variant limit (R228-2). */
export const POS_OVER_LIMIT_MESSAGE =
  "This store is over its ProPo plan's limits, so new work is paused. Ask the store owner to check Billing in the ProPo app.";

/**
 * POS counterpart of the admin plan gate: receiving and counting run only
 * while the shop's last billing snapshot shows an active plan. The shared
 * gate throws a plain-text 403 Response meant for the admin error boundary,
 * which a POS screen cannot show, so it becomes a POS API error here.
 *
 * Staff at the till cannot open Billing, so a plan whose recorded end has
 * passed is read from Shopify again here (R180-5), with an offline Admin API
 * client made only for that read.
 *
 * A shop over its plan's limits is told so, not that it has no plan
 * (R228-2). `limits: false` skips that check, for the lists and sheets that
 * only read.
 */
export async function requirePosPlan(
  db: TenantDb,
  adminFor: (shopDomain: string) => Promise<AdminGraphQLClient> = offlineAdmin,
  { limits = true }: { limits?: boolean } = {},
): Promise<void> {
  try {
    await requireActivePlanSnapshot(
      db,
      () => adminFor(db.authority.myshopifyDomain),
      { limits },
    );
  } catch (error) {
    if (error instanceof Response && error.status === 403) {
      throw new PosApiError(
        403,
        "forbidden",
        error.headers.get(PLAN_REFUSAL_HEADER) === "over_limit"
          ? POS_OVER_LIMIT_MESSAGE
          : POS_NO_PLAN_MESSAGE,
      );
    }
    throw error;
  }
}

/** The POS plan gate for a list or sheet that only reads (R228-2). */
export function requirePosPlanToRead(db: TenantDb): Promise<void> {
  return requirePosPlan(db, offlineAdmin, { limits: false });
}

async function offlineAdmin(shopDomain: string): Promise<AdminGraphQLClient> {
  const { unauthenticated } = await import("../../shopify.server");
  return (await unauthenticated.admin(shopDomain)).admin;
}
