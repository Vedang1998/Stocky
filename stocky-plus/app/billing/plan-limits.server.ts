/**
 * Plan limits that are enforced (owner decision 4, 2026-12-11 and
 * 2026-12-16): active locations and active variants. A shop over either
 * limit cannot start new work until it is back within its plan; its records
 * stay readable and exportable. Users and reporting history are not enforced
 * and are not shown on Billing.
 */
import type { TenantDb } from "../tenant/tenant-db.server";
import { isNearingLimit, type PlanLimitBreach } from "./entitlements";
import type { SelfServePlan } from "./plans";
import { countActiveLocations, countActiveVariants } from "./usage.server";

const COUNTERS = {
  locations: countActiveLocations,
  activeVariants: countActiveVariants,
} as const;

/**
 * How long one shop's answer is reused. Counting a large catalog takes a few
 * hundred milliseconds (R228-4), and every gated page and action asks; a
 * change in Shopify already waits for the catalog sync, so a minute more is
 * no real delay. Per server process; the key carries the plan, so a plan
 * change is counted again at once.
 */
export const PLAN_LIMIT_CACHE_MS = 60_000;
/** Limits exceeded, and limits within the plan but close to it (80% or more). */
export type PlanLimitStatus = {
  breaches: readonly PlanLimitBreach[];
  nearing: readonly PlanLimitBreach[];
};

const answers = new Map<string, { at: number; status: PlanLimitStatus }>();

/** Tests only: forget every cached answer. */
export function forgetPlanLimitCountsForTests(): void {
  answers.clear();
}

/**
 * The enforced limits this shop is over on `plan`, or an empty list, reused
 * for `PLAN_LIMIT_CACHE_MS`. Each count first stops just past the limit, so a
 * shop within its plan never counts its whole catalog; only a limit that is
 * exceeded is counted in full, for the message.
 */
export async function findPlanLimitBreaches(
  db: TenantDb,
  plan: SelfServePlan,
  now: number = Date.now(),
): Promise<readonly PlanLimitBreach[]> {
  return (await findPlanLimitStatus(db, plan, now)).breaches;
}

/**
 * The limits this shop is over, and those it is close to, from one count per
 * limit, reused for `PLAN_LIMIT_CACHE_MS` like `findPlanLimitBreaches`.
 */
export async function findPlanLimitStatus(
  db: TenantDb,
  plan: SelfServePlan,
  now: number = Date.now(),
): Promise<PlanLimitStatus> {
  const key = `${db.authority.shopId}:${plan.handle}`;
  const cached = answers.get(key);
  if (cached && now - cached.at < PLAN_LIMIT_CACHE_MS) return cached.status;
  const status = await countPlanLimits(db, plan);
  if (answers.size >= 1_000) {
    for (const [stale, answer] of answers) {
      if (now - answer.at >= PLAN_LIMIT_CACHE_MS) answers.delete(stale);
    }
  }
  answers.set(key, { at: now, status });
  return status;
}

async function countPlanLimits(
  db: TenantDb,
  plan: SelfServePlan,
): Promise<PlanLimitStatus> {
  const usages = await Promise.all(
    (Object.keys(COUNTERS) as (keyof typeof COUNTERS)[]).map(
      async (limit): Promise<PlanLimitBreach | null> => {
        const allowed = plan.limits[limit];
        if (allowed === null) return null;
        const count = COUNTERS[limit];
        const upToLimit = await count(db, allowed + 1);
        if (upToLimit <= allowed) return { limit, used: upToLimit, allowed };
        return { limit, used: await count(db), allowed };
      },
    ),
  );
  const counted = usages.filter((usage) => usage !== null);
  return {
    breaches: counted.filter((usage) => usage.used > usage.allowed),
    nearing: counted.filter(isNearingLimit),
  };
}
