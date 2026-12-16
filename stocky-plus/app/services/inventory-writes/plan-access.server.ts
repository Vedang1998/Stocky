import {
  planLimitRefusal,
  readPlanSnapshot,
  snapshotAllowsChanges,
  snapshotHasEnded,
  type PlanReadAdmin,
} from "../../billing/entitlements.server";
import type { TenantDb } from "../../tenant/tenant-db.server";

export interface PlanAccess {
  /** The shop may create or change records. */
  planActive: boolean;
  /** Changes are refused because the stored plan's end has passed (R172-1). */
  planEnded: boolean;
  /**
   * Why new work is refused although the plan is active: the shop is over its
   * plan's location or active variant limit (owner decision 4), or null.
   */
  overLimit: string | null;
}

/**
 * What a page that stays readable without a plan shows: whether its forms
 * are open, and which banner explains why not. It reads the same stored plan
 * and applies the same rule as `requireActivePlanSnapshot`, which actions
 * call to refuse the request. With `admin`, a plan whose recorded end has
 * passed is read from Shopify again first (R180-5), so a renewed plan opens
 * the forms without a visit to Billing.
 */
export async function readPlanAccess(
  db: TenantDb,
  admin?: PlanReadAdmin,
): Promise<PlanAccess> {
  const settings = await readPlanSnapshot(db, admin);
  const now = new Date();
  const allowed = snapshotAllowsChanges(settings, now);
  const overLimit = allowed ? await planLimitRefusal(db, settings) : null;
  return {
    planActive: allowed && overLimit === null,
    planEnded: snapshotHasEnded(settings, now),
    overLimit,
  };
}
