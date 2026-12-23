import { PLAN_REFUSAL_HEADER } from "../../billing/entitlements.server";
import {
  requirePlanFor,
  type PlanStep,
} from "../../services/inventory-writes/plan-access.server";
import type { AdminGraphQLClient } from "../../services/shopify-gql.server";
import type { TenantDb } from "../../tenant/tenant-db.server";
import { PosApiError } from "./pos-api.server";

export const POS_NO_PLAN_MESSAGE =
  "ProPo needs an active plan before it can be used here. Ask the store owner to check Billing in the ProPo app.";

/** The shop has a plan but is over its location or variant limit (R228-2). */
export const POS_OVER_LIMIT_MESSAGE =
  "This store is over its ProPo plan's limits, so new work is paused. Ask the store owner to check Billing in the ProPo app.";

/**
 * POS counterpart of the admin plan gate `requirePlanFor`: `start` needs an
 * active plan within its limits, `finish` lets staff complete a document
 * already in progress without one (owner decision 2026-12-11, decision 5).
 * The shared gate throws a plain-text 403 Response meant for the admin error
 * boundary, which a POS screen cannot show, so it becomes a POS API error
 * here, and a shop over its plan's limits is told so, not that it has no
 * plan (R228-2).
 *
 * Staff at the till cannot open Billing, so a plan whose recorded end has
 * passed is read from Shopify again here (R180-5), with an offline Admin API
 * client made only for that read.
 */
export async function requirePosPlanFor(
  step: PlanStep,
  db: TenantDb,
  adminFor: (shopDomain: string) => Promise<AdminGraphQLClient> = offlineAdmin,
  { document }: { document?: string } = {},
): Promise<void> {
  try {
    await requirePlanFor(
      step,
      db,
      () => adminFor(db.authority.myshopifyDomain),
      { document },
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

async function offlineAdmin(shopDomain: string): Promise<AdminGraphQLClient> {
  const { unauthenticated } = await import("../../shopify.server");
  return (await unauthenticated.admin(shopDomain, { whileRequestWaits: true })).admin;
}
