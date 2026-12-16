import { describe, expect, it, vi } from "vitest";
import type { TenantDb } from "../tenant/tenant-db.server";
import { findPlanLimitBreaches } from "./plan-limits.server";
import { SELF_SERVE_PLANS, type SelfServePlan } from "./plans";

function db(locations: number, variants: number) {
  const bounded = (total: number) =>
    vi.fn(async (args: { take?: number }) =>
      Math.min(total, args.take ?? Infinity),
    );
  return {
    shopifyLocationFact: { count: bounded(locations) },
    shopifyVariantFact: { count: bounded(variants) },
  } as unknown as TenantDb & {
    shopifyLocationFact: { count: ReturnType<typeof vi.fn> };
    shopifyVariantFact: { count: ReturnType<typeof vi.fn> };
  };
}

const growth = SELF_SERVE_PLANS.find(
  (plan) => plan.handle === "growth",
) as SelfServePlan;

describe("findPlanLimitBreaches", () => {
  it("finds nothing at the limits and never counts past one over", async () => {
    const shop = db(5, 15_000);
    expect(await findPlanLimitBreaches(shop, growth)).toEqual([]);
    expect(shop.shopifyLocationFact.count).toHaveBeenCalledTimes(1);
    expect(shop.shopifyLocationFact.count.mock.calls[0][0].take).toBe(6);
    expect(shop.shopifyVariantFact.count).toHaveBeenCalledTimes(1);
    expect(shop.shopifyVariantFact.count.mock.calls[0][0].take).toBe(15_001);
  });

  it("reports each limit that is exceeded with its full count", async () => {
    const shop = db(7, 40_000);
    expect(await findPlanLimitBreaches(shop, growth)).toEqual([
      { limit: "locations", used: 7, allowed: 5 },
      { limit: "activeVariants", used: 40_000, allowed: 15_000 },
    ]);
  });

  it("skips a limit the plan leaves open", async () => {
    const shop = db(500, 1);
    const open = {
      ...growth,
      limits: { ...growth.limits, locations: null },
    } as SelfServePlan;
    expect(await findPlanLimitBreaches(shop, open)).toEqual([]);
    expect(shop.shopifyLocationFact.count).not.toHaveBeenCalled();
  });
});
