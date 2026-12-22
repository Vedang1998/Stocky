import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TenantDb } from "../tenant/tenant-db.server";
import {
  findPlanLimitBreaches,
  findPlanLimitStatus,
  forgetPlanLimitCountsForTests,
  PLAN_LIMIT_CACHE_MS,
} from "./plan-limits.server";
import { SELF_SERVE_PLANS, type SelfServePlan } from "./plans";

function db(locations: number, variants: number, shopId = "shop-a") {
  const bounded = (total: number) =>
    vi.fn(async (args: { take?: number }) =>
      Math.min(total, args.take ?? Infinity),
    );
  return {
    authority: { shopId },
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
  beforeEach(() => {
    forgetPlanLimitCountsForTests();
  });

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

  it("reports limits within the plan but at 80% or more as nearing, from the same counts", async () => {
    const shop = db(4, 15_000);
    expect(await findPlanLimitStatus(shop, growth)).toEqual({
      breaches: [],
      nearing: [
        { limit: "locations", used: 4, allowed: 5 },
        { limit: "activeVariants", used: 15_000, allowed: 15_000 },
      ],
    });
    expect(shop.shopifyLocationFact.count).toHaveBeenCalledTimes(1);
    expect(shop.shopifyVariantFact.count).toHaveBeenCalledTimes(1);
  });

  it("does not call a limit nearing once it is exceeded, or below 80%", async () => {
    const shop = db(6, 11_999);
    expect(await findPlanLimitStatus(shop, growth)).toEqual({
      breaches: [{ limit: "locations", used: 6, allowed: 5 }],
      nearing: [],
    });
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

  it("reuses a shop's answer for a minute, per shop and plan (R228-4)", async () => {
    const shop = db(7, 1);
    const pro = SELF_SERVE_PLANS.find(
      (plan) => plan.handle === "pro",
    ) as SelfServePlan;
    const at = 1_000_000;

    await findPlanLimitBreaches(shop, growth, at);
    expect(
      await findPlanLimitBreaches(shop, growth, at + PLAN_LIMIT_CACHE_MS - 1),
    ).toEqual([{ limit: "locations", used: 7, allowed: 5 }]);
    expect(shop.shopifyLocationFact.count).toHaveBeenCalledTimes(2);

    // Another plan is counted at once.
    expect(await findPlanLimitBreaches(shop, pro, at + 1)).toEqual([]);
    expect(shop.shopifyLocationFact.count).toHaveBeenCalledTimes(3);

    // Another shop never sees this shop's answer.
    const other = db(1, 1, "shop-b");
    expect(await findPlanLimitBreaches(other, growth, at + 1)).toEqual([]);

    // After a minute the shop is counted again.
    await findPlanLimitBreaches(shop, growth, at + PLAN_LIMIT_CACHE_MS);
    expect(shop.shopifyLocationFact.count).toHaveBeenCalledTimes(5);
  });
});
