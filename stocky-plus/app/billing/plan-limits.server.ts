/**
 * Plan limits that are enforced (owner decision 4, 2026-12-11 and
 * 2026-12-16): active locations and active variants. A shop over either
 * limit cannot start new work until it is back within its plan; its records
 * stay readable and exportable. Users and reporting history are not enforced
 * and are not shown on Billing.
 */
import type { TenantDb } from "../tenant/tenant-db.server";
import type { PlanLimitBreach } from "./entitlements";
import type { SelfServePlan } from "./plans";
import { countActiveLocations, countActiveVariants } from "./usage.server";

const COUNTERS = {
  locations: countActiveLocations,
  activeVariants: countActiveVariants,
} as const;

/**
 * The enforced limits this shop is over on `plan`, or an empty list. Each
 * count first stops just past the limit, so a shop within its plan never
 * counts its whole catalog; only a limit that is exceeded is counted in
 * full, for the message.
 */
export async function findPlanLimitBreaches(
  db: TenantDb,
  plan: SelfServePlan,
): Promise<PlanLimitBreach[]> {
  const checks = await Promise.all(
    (Object.keys(COUNTERS) as (keyof typeof COUNTERS)[]).map(
      async (limit): Promise<PlanLimitBreach | null> => {
        const allowed = plan.limits[limit];
        if (allowed === null) return null;
        const count = COUNTERS[limit];
        if ((await count(db, allowed + 1)) <= allowed) return null;
        return { limit, used: await count(db), allowed };
      },
    ),
  );
  return checks.filter((check) => check !== null);
}
