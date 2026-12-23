import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TenantDb } from "../../tenant/tenant-db.server";

const findUnique = vi.fn();
const updateMany = vi.fn(async () => ({ count: 1 }));
const locationCount = vi.fn();
const variantCount = vi.fn();
const db = {
  authority: { shopId: "shop-a", myshopifyDomain: "shop-a.myshopify.com" },
  shopSettings: { findUnique, updateMany },
  shopifyLocationFact: { count: locationCount },
  shopifyVariantFact: { count: variantCount },
} as unknown as TenantDb;

import {
  PLAN_REFUSAL_HEADER,
  requireActivePlanSnapshot,
} from "../../billing/entitlements.server";
import {
  PLAN_STEPS,
  type PlanStep,
  readPlanAccess,
  requirePlanFor,
} from "./plan-access.server";
import { forgetPlanLimitCountsForTests } from "../../billing/plan-limits.server";

const past = () => new Date(Date.now() - 1_000);
const later = () => new Date(Date.now() + 86_400_000);

// Each test counts afresh: the answer is reused per shop for a minute.
beforeEach(() => {
  forgetPlanLimitCountsForTests();
});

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
        canFinish: true,
        overLimit: null,
      });
      expect(findUnique).toHaveBeenCalledWith({
        where: { shop: "shop-a.myshopify.com" },
        select: {
          subscriptionActive: true,
          subscriptionPlan: true,
          subscriptionEndsAt: true,
          trialEndsAt: true,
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

  it("with an Admin API client, reads an ended plan from Shopify again and opens the forms for a renewal (R180-5)", async () => {
    findUnique.mockResolvedValue({
      subscriptionActive: true,
      subscriptionPlan: "growth",
      subscriptionEndsAt: past(),
    });
    locationCount.mockResolvedValue(1);
    variantCount.mockResolvedValue(10);
    const admin = {
      graphql: vi.fn(async () => ({
        json: async () => ({
          data: {
            currentAppInstallation: {
              activeSubscriptions: [
                {
                  id: "gid://shopify/AppSubscription/1001",
                  name: "Growth",
                  status: "ACTIVE",
                  trialDays: 0,
                  currentPeriodEnd: later().toISOString(),
                  createdAt: past().toISOString(),
                  lineItems: [
                    {
                      plan: {
                        pricingDetails: {
                          __typename: "AppRecurringPricing",
                          interval: "EVERY_30_DAYS",
                          planHandle: "growth",
                          price: { amount: "79.0", currencyCode: "USD" },
                          discount: null,
                        },
                      },
                    },
                  ],
                },
              ],
            },
          },
        }),
      })),
    };

    expect(
      await readPlanAccess(
        db,
        admin as unknown as Parameters<typeof readPlanAccess>[1],
      ),
    ).toEqual({
      planActive: true,
      planEnded: false,
      canFinish: true,
      overLimit: null,
    });
    expect(admin.graphql).toHaveBeenCalledTimes(1);
  });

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
      canFinish: true,
      overLimit:
        "Over the Essentials plan: 2 active locations (1 included). To start new work, change the plan in Billing, or deactivate a location in Shopify.",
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
      canFinish: true,
      overLimit: null,
    });
    expect(locationCount).not.toHaveBeenCalled();
  });
});

describe("requirePlanFor (owner decision 2026-12-11, 5)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  async function outcome(step: PlanStep) {
    return requirePlanFor(step, db).then(
      () => "allowed",
      (thrown: unknown) => {
        if (thrown instanceof Response && thrown.status === 403) {
          return "refused";
        }
        throw thrown;
      },
    );
  }

  it("knows exactly two steps", () => {
    expect(PLAN_STEPS).toEqual(["start", "finish"]);
  });

  it.each([
    ["no settings row", null, "refused"],
    [
      "no plan",
      { subscriptionActive: false, subscriptionEndsAt: null },
      "refused",
    ],
    [
      "a plan whose end has passed",
      { subscriptionActive: true, subscriptionEndsAt: past() },
      "refused",
    ],
    [
      "a plan that renews",
      { subscriptionActive: true, subscriptionEndsAt: null },
      "allowed",
    ],
  ])(
    "start with %s: %s, the same as the action gate",
    async (_label, settings, expected) => {
      findUnique.mockResolvedValue(settings);
      expect(await outcome("start")).toBe(expected);
    },
  );

  it.each([
    ["no settings row", null],
    ["no plan", { subscriptionActive: false, subscriptionEndsAt: null }],
    [
      "a plan whose end has passed",
      { subscriptionActive: true, subscriptionEndsAt: past() },
    ],
  ])("finish with %s is allowed and logged", async (_label, settings) => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    findUnique.mockResolvedValue(settings);
    expect(await outcome("finish")).toBe("allowed");
    expect(info).toHaveBeenCalledWith(
      "[billing] finishing a document without an active plan",
      { shopId: "shop-a" },
    );
    info.mockRestore();
  });

  it("finish with an active plan is allowed and not logged", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    findUnique.mockResolvedValue({
      subscriptionActive: true,
      subscriptionEndsAt: null,
    });
    expect(await outcome("finish")).toBe("allowed");
    expect(info).not.toHaveBeenCalled();
    info.mockRestore();
  });

  it.each([undefined, null, "", "Start", "Finish", "ship"])(
    "an unknown step (%j) is treated as start and refused without a plan (R222-1)",
    async (step) => {
      findUnique.mockResolvedValue({
        subscriptionActive: false,
        subscriptionEndsAt: null,
      });
      expect(await outcome(step as unknown as PlanStep)).toBe("refused");
    },
  );

  it("start without options refuses a shop over its plan's limits, and finish lets it through (R228-14)", async () => {
    vi.spyOn(console, "info").mockImplementation(() => {});
    findUnique.mockResolvedValue({
      subscriptionActive: true,
      subscriptionPlan: "essentials",
      subscriptionEndsAt: null,
    });
    locationCount.mockResolvedValue(2);
    variantCount.mockResolvedValue(10);

    const refusal = await requirePlanFor("start", db).catch(
      (thrown: unknown) => thrown,
    );
    expect(refusal).toBeInstanceOf(Response);
    expect((refusal as Response).status).toBe(403);
    expect((refusal as Response).headers.get(PLAN_REFUSAL_HEADER)).toBe(
      "over_limit",
    );
    expect(await outcome("finish")).toBe("allowed");
  });

  it("names the document being finished in the log line", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    findUnique.mockResolvedValue(null);
    await requirePlanFor("finish", db, undefined, {
      document: "purchase order receipt",
    });
    expect(info).toHaveBeenCalledWith(
      "[billing] finishing a document without an active plan",
      { shopId: "shop-a", document: "purchase order receipt" },
    );
    info.mockRestore();
  });

  it("finish never reads Shopify, even for an ended plan", async () => {
    const admin = vi.fn();
    findUnique.mockResolvedValue({
      subscriptionActive: true,
      subscriptionEndsAt: past(),
    });
    vi.spyOn(console, "info").mockImplementation(() => {});
    await requirePlanFor("finish", db, admin);
    expect(admin).not.toHaveBeenCalled();
  });
});

describe("pages and actions that check the stored plan", () => {
  const routesDir = join(__dirname, "..", "..", "routes");
  const calls = readdirSync(routesDir)
    .filter((file) => file.endsWith(".tsx") || file.endsWith(".ts"))
    .flatMap((file) =>
      (
        readFileSync(join(routesDir, file), "utf8").match(
          /\b(?:requireActivePlanSnapshot|readPlanAccess|readPlanSnapshot|requirePlanFor)\((?!\s*"finish")[^)]*\)/g,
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

describe("actions gated by a capability also check the plan's limits (R228-1)", () => {
  const routesDir = join(__dirname, "..", "..", "routes");
  // Each action's source, from its export to the next top-level export.
  const actions = readdirSync(routesDir)
    .filter((file) => file.endsWith(".tsx") || file.endsWith(".ts"))
    .flatMap((file) => {
      const source = readFileSync(join(routesDir, file), "utf8");
      const start = source.search(/^export (?:const|async function) action\b/m);
      if (start < 0) return [];
      const rest = source.slice(start + 1);
      const end = rest.search(/^export /m);
      return [[file, end < 0 ? rest : rest.slice(0, end)] as const];
    })
    .filter(([, body]) => /requireCapability/.test(body));

  it("are found", () => {
    expect(actions.map(([file]) => file).sort()).toEqual([
      "app.purchase-orders_.settings.tsx",
      "app.replenishment.tsx",
      "app.replenishment_.$worksheetId.tsx",
      "app.replenishment_.levels.tsx",
      "app.replenishment_.live.$forecastId.tsx",
      "app.replenishment_.live._index.tsx",
      "app.replenishment_.settings.tsx",
    ]);
  });

  it.each(actions)("%s uses requireCapabilityToStart", (_file, body) => {
    expect(body).toContain("requireCapabilityToStart(");
    expect(body).not.toMatch(/\brequireCapability\(/);
  });
});
