import {
  readPlanSnapshot,
  snapshotAllowsChanges,
  snapshotHasEnded,
} from "../../billing/entitlements.server";
import type { TenantDb } from "../../tenant/tenant-db.server";

export interface PlanAccess {
  /** The shop may create or change records. */
  planActive: boolean;
  /** Changes are refused because the stored plan's end has passed (R172-1). */
  planEnded: boolean;
}

/**
 * What a page that stays readable without a plan shows: whether its forms
 * are open, and which banner explains why not. It reads the same stored plan
 * and applies the same rule as `requireActivePlanSnapshot`, which actions
 * call to refuse the request.
 */
export async function readPlanAccess(db: TenantDb): Promise<PlanAccess> {
  const settings = await readPlanSnapshot(db);
  const now = new Date();
  return {
    planActive: snapshotAllowsChanges(settings, now),
    planEnded: snapshotHasEnded(settings, now),
  };
}
