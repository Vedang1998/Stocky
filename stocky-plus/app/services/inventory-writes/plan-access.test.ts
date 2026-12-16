import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TenantDb } from "../../tenant/tenant-db.server";

const findUnique = vi.fn();
const locationCount = vi.fn();
const variantCount = vi.fn();
const db = {
  authority: { shopId: "shop-a", myshopifyDomain: "shop-a.myshopify.com" },
  shopSettings: { findUnique },
  shopifyLocationFact: { count: locationCount },
  shopifyVariantFact: { count: variantCount },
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

      expect(await readPlanAccess(db)).toEqual({
        planActive,
        planEnded,
        overLimit: null,
      });
      expect(findUnique).toHaveBeenCalledWith({
        where: { shop: "shop-a.myshopify.com" },
        select: {
          subscriptionActive: true,
          subscriptionPlan: true,
          subscriptionEndsAt: true,
        },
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

describe("readPlanAccess over the plan's limits (owner decision 4)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("closes the forms with the reason while the plan itself is active", async () => {
    findUnique.mockResolvedValue({
      subscriptionActive: true,
      subscriptionPlan: "essentials",
      subscriptionEndsAt: null,
    });
    locationCount.mockResolvedValue(2);
    variantCount.mockResolvedValue(10);

    expect(await readPlanAccess(db)).toEqual({
      planActive: false,
      planEnded: false,
      overLimit:
        "This store has 2 active locations, and the Essentials plan includes 1. Starting new work is paused until the store is within its plan: change the plan in Billing, or deactivate a location in Shopify.",
    });
  });

  it("counts nothing when the plan already refuses changes", async () => {
    findUnique.mockResolvedValue({
      subscriptionActive: true,
      subscriptionPlan: "essentials",
      subscriptionEndsAt: past(),
    });

    expect(await readPlanAccess(db)).toEqual({
      planActive: false,
      planEnded: true,
      overLimit: null,
    });
    expect(locationCount).not.toHaveBeenCalled();
  });
});

describe("pages and actions that check the stored plan", () => {
  const routesDir = join(__dirname, "..", "..", "routes");
  const calls = readdirSync(routesDir)
    .filter((file) => file.endsWith(".tsx") || file.endsWith(".ts"))
    .flatMap((file) =>
      (
        readFileSync(join(routesDir, file), "utf8").match(
          /\b(?:requireActivePlanSnapshot|readPlanAccess)\([^)]*\)/g,
        ) ?? []
      ).map((call) => [file, call]),
    );

  it("are found", () => {
    expect(calls.length).toBeGreaterThan(20);
  });

  it.each(calls)(
    "%s passes its Admin API client, so an ended plan is read again (R180-5): %s",
    (_file, call) => {
      expect(call).toMatch(/,\s*[\w.]*admin(?:,\s*\{[^}]*\})?\)$/);
    },
  );
});
