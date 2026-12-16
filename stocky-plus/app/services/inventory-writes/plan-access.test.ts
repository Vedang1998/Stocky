import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TenantDb } from "../../tenant/tenant-db.server";

const findUnique = vi.fn();
const db = {
  authority: { shopId: "shop-a", myshopifyDomain: "shop-a.myshopify.com" },
  shopSettings: { findUnique },
} as unknown as TenantDb;

import { requireActivePlanSnapshot } from "../../billing/entitlements.server";
import { readPlanAccess } from "./plan-access.server";

const past = () => new Date(Date.now() - 1_000);
const later = () => new Date(Date.now() + 86_400_000);

describe("readPlanAccess", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each([
    ["no settings row", null, false, false],
    [
      "no plan",
      { subscriptionActive: false, subscriptionEndsAt: null },
      false,
      false,
    ],
    [
      "a plan that renews",
      { subscriptionActive: true, subscriptionEndsAt: null },
      true,
      false,
    ],
    [
      "a plan set to end later",
      { subscriptionActive: true, subscriptionEndsAt: later() },
      true,
      false,
    ],
    [
      "a plan whose end has passed",
      { subscriptionActive: true, subscriptionEndsAt: past() },
      false,
      true,
    ],
  ])(
    "reads %s from the shop's stored plan",
    async (_label, settings, planActive, planEnded) => {
      findUnique.mockResolvedValue(settings);

      expect(await readPlanAccess(db)).toEqual({ planActive, planEnded });
      expect(findUnique).toHaveBeenCalledWith({
        where: { shop: "shop-a.myshopify.com" },
        select: { subscriptionActive: true, subscriptionEndsAt: true },
      });
    },
  );

  it.each([
    [{ subscriptionActive: true, subscriptionEndsAt: null }],
    [{ subscriptionActive: true, subscriptionEndsAt: later() }],
    [{ subscriptionActive: true, subscriptionEndsAt: past() }],
    [{ subscriptionActive: false, subscriptionEndsAt: null }],
    [null],
  ])(
    "opens the forms exactly when the action gate lets changes through (%o)",
    async (settings) => {
      findUnique.mockResolvedValue(settings);
      const { planActive } = await readPlanAccess(db);
      const gate = await requireActivePlanSnapshot(db).then(
        () => true,
        (thrown: unknown) => {
          if (thrown instanceof Response && thrown.status === 403) return false;
          throw thrown;
        },
      );

      expect(planActive).toBe(gate);
    },
  );

  it("passes on a failure to read the plan", async () => {
    findUnique.mockRejectedValue(new Error("connection lost"));

    await expect(readPlanAccess(db)).rejects.toThrow("connection lost");
  });
});
