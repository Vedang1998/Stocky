import {
  requirePlanFor,
  type PlanStep,
} from "../../services/inventory-writes/plan-access.server";
import type { AdminGraphQLClient } from "../../services/shopify-gql.server";
import type { TenantDb } from "../../tenant/tenant-db.server";
import { PosApiError } from "./pos-api.server";

export const POS_NO_PLAN_MESSAGE =
  "ProPo needs an active plan before it can be used here. Ask the store owner to check Billing in the ProPo app.";

/**
 * POS counterpart of the admin plan gate: receiving and counting run only
 * while the shop's last billing snapshot shows an active plan. The shared
 * gate throws a plain-text 403 Response meant for the admin error boundary,
 * which a POS screen cannot show, so it becomes a POS API error here.
 *
 * Staff at the till cannot open Billing, so a plan whose recorded end has
 * passed is read from Shopify again here (R180-5), with an offline Admin API
 * client made only for that read.
 */
export async function requirePosPlan(
  db: TenantDb,
  adminFor: (shopDomain: string) => Promise<AdminGraphQLClient> = offlineAdmin,
): Promise<void> {
  await requirePosPlanFor("start", db, adminFor);
}

/**
 * `requirePosPlan` for one kind of change: `finish` lets staff complete a
 * document already in progress without an active plan (owner decision
 * 2026-12-11, see `requirePlanFor`).
 */
export async function requirePosPlanFor(
  step: PlanStep,
  db: TenantDb,
  adminFor: (shopDomain: string) => Promise<AdminGraphQLClient> = offlineAdmin,
): Promise<void> {
  try {
    await requirePlanFor(step, db, () =>
      adminFor(db.authority.myshopifyDomain),
    );
  } catch (error) {
    if (error instanceof Response && error.status === 403) {
      throw new PosApiError(403, "forbidden", POS_NO_PLAN_MESSAGE);
    }
    throw error;
  }
}

async function offlineAdmin(shopDomain: string): Promise<AdminGraphQLClient> {
  const { unauthenticated } = await import("../../shopify.server");
  return (await unauthenticated.admin(shopDomain)).admin;
}
