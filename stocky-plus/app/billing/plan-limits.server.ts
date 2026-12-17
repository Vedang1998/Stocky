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
 * How long one shop's answer is reused. Counting a large catalog takes a few
 * hundred milliseconds (R228-4), and every gated page and action asks; a
 * change in Shopify already waits for the catalog sync, so a minute more is
 * no real delay. Per server process; the key carries the plan, so a plan
 * change is counted again at once.
 */
export const PLAN_LIMIT_CACHE_MS = 60_000;
const answers = new Map<
  string,
  { at: number; breaches: readonly PlanLimitBreach[] }
>();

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
  const key = `${db.authority.shopId}:${plan.handle}`;
  const cached = answers.get(key);
  if (cached && now - cached.at < PLAN_LIMIT_CACHE_MS) return cached.breaches;
  const breaches = await countPlanLimitBreaches(db, plan);
  if (answers.size >= 1_000) {
    for (const [stale, answer] of answers) {
      if (now - answer.at >= PLAN_LIMIT_CACHE_MS) answers.delete(stale);
    }
  }
  answers.set(key, { at: now, breaches });
  return breaches;
}

async function countPlanLimitBreaches(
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
