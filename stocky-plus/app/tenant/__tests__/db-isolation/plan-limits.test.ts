/**
 * Plan limits (owner decision 4) on the real database under full
 * enforcement: active locations and active variants are counted for the
 * shop's own catalog only, the bounded count stops where asked, and a shop
 * over its plan cannot start new work while one within it can.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { issueTenantAuthority } from "../../authority.server";
import { createTenantDb } from "../../tenant-db.server";
import {
  PLAN_REFUSAL_HEADER,
  requireActivePlanSnapshot,
} from "../../../billing/entitlements.server";
import {
  findPlanLimitBreaches,
  forgetPlanLimitCountsForTests,
} from "../../../billing/plan-limits.server";
import { findSelfServePlan } from "../../../billing/plans";
import {
  countActiveLocations,
  countActiveVariants,
} from "../../../billing/usage.server";
import { readPlanAccess } from "../../../services/inventory-writes/plan-access.server";
import {
  requireRuntimeUrl,
  resetAndEnforce,
  seedTwoShops,
  SHOP_A_DOMAIN,
  SHOP_B_DOMAIN,
} from "./helpers";

const observed = {
  existenceKind: "LIVE_FULL_SYNC_PRESENT" as const,
  existenceObservedAt: new Date("2026-11-01T00:00:00Z"),
  sourceKind: "FULL_SYNC" as const,
};

// Each test counts afresh: the answer is reused per shop for a minute.
beforeEach(() => {
  forgetPlanLimitCountsForTests();
});

describe("plan limits on locations and active variants", () => {
  let migrationPrisma: PrismaClient;
  let shopAId: string;
  let shopBId: string;

  function tenantDb(shopId: string, myshopifyDomain: string) {
    requireRuntimeUrl();
    return createTenantDb(
      issueTenantAuthority({
        shopId,
        myshopifyDomain,
        source: "verified_admin_request",
      }),
    );
  }
  const dbA = () => tenantDb(shopAId, SHOP_A_DOMAIN);
  const dbB = () => tenantDb(shopBId, SHOP_B_DOMAIN);

  async function product(
    shopId: string,
    n: number,
    status: "ACTIVE" | "DRAFT" | "ARCHIVED",
    variants: Array<"LIVE" | "ABSENT">,
    productState: "LIVE" | "ABSENT" = "LIVE",
  ) {
    const productGid = `gid://shopify/Product/${n}`;
    await migrationPrisma.shopifyProductFact.create({
      data: {
        shopId,
        shopifyGid: productGid,
        title: `Product ${n}`,
        handle: `product-${n}`,
        tags: [],
        status,
        ...observed,
        ...existence(productState),
      },
    });
    for (const [i, existenceState] of variants.entries()) {
      await migrationPrisma.shopifyVariantFact.create({
        data: {
          shopId,
          shopifyGid: `gid://shopify/ProductVariant/${n}${i}`,
          shopifyProductGid: productGid,
          title: `Variant ${i}`,
          selectedOptions: [],
          priceAmount: "10.00",
          currencyCode: "USD",
          ...observed,
          ...existence(existenceState),
        },
      });
    }
  }

  // An absent row needs the confirmed-query evidence the catalog check
  // constraint requires.
  function existence(state: "LIVE" | "ABSENT") {
    return state === "LIVE"
      ? { existenceState: "LIVE" as const }
      : {
          existenceState: "ABSENT" as const,
          existenceKind: "ABSENT_CONFIRMED_QUERY" as const,
          existenceRequestGen: 10n,
          existenceResponseGen: 11n,
          deletedAt: new Date("2026-11-02T00:00:00Z"),
          deletionSource: "CONFIRMED_QUERY" as const,
        };
  }

  async function location(
    shopId: string,
    n: number,
    isActive: boolean,
    isFulfillmentService = false,
  ) {
    await migrationPrisma.shopifyLocationFact.create({
      data: {
        shopId,
        shopifyGid: `gid://shopify/Location/${n}`,
        name: `Location ${n}`,
        isActive,
        fulfillsOnlineOrders: true,
        shipsInventory: true,
        isFulfillmentService,
        hasActiveInventory: true,
        existenceState: "LIVE",
        ...observed,
      },
    });
  }

  async function gate(db: ReturnType<typeof dbA>) {
    try {
      await requireActivePlanSnapshot(db);
      return { status: 200, text: "", refusal: null };
    } catch (thrown) {
      if (!(thrown instanceof Response)) throw thrown;
      return {
        status: thrown.status,
        text: await thrown.text(),
        refusal: thrown.headers.get(PLAN_REFUSAL_HEADER),
      };
    }
  }

  beforeAll(async () => {
    const ctx = await resetAndEnforce();
    migrationPrisma = ctx.migrationPrisma;
    await ctx.runtimePrisma.$disconnect();
    const { shopA, shopB } = await seedTwoShops(migrationPrisma);
    shopAId = shopA.id;
    shopBId = shopB.id;

    // Shop A: two active variants, plus variants that do not count.
    await product(shopAId, 101, "ACTIVE", ["LIVE", "LIVE", "ABSENT"]);
    await product(shopAId, 102, "DRAFT", ["LIVE"]);
    await product(shopAId, 103, "ARCHIVED", ["LIVE"]);
    await product(shopAId, 104, "ACTIVE", ["LIVE"], "ABSENT");
    await location(shopAId, 1, true);
    await location(shopAId, 2, true);
    await location(shopAId, 3, false);
    // Owned by a fulfillment service app: not counted (R228-3).
    await location(shopAId, 4, true, true);

    // Shop B syncs the same Shopify ids and has more of everything.
    await product(shopBId, 101, "ACTIVE", ["LIVE", "LIVE", "LIVE"]);
    await product(shopBId, 102, "ACTIVE", ["LIVE", "LIVE"]);
    await location(shopBId, 1, true);

    await migrationPrisma.shopSettings.createMany({
      data: [
        {
          shop: SHOP_A_DOMAIN,
          shopId: shopAId,
          subscriptionActive: true,
          subscriptionPlan: "essentials",
        },
        {
          shop: SHOP_B_DOMAIN,
          shopId: shopBId,
          subscriptionActive: true,
          subscriptionPlan: "essentials",
        },
      ],
    });
  }, 180_000);

  afterAll(async () => {
    await migrationPrisma?.$disconnect();
  });

  it("counts variants of Active products that exist in Shopify, for the shop's own catalog only", async () => {
    expect(await countActiveVariants(dbA())).toBe(2);
    expect(await countActiveVariants(dbB())).toBe(5);
  });

  it("counts active locations for the shop's own catalog only", async () => {
    expect(await countActiveLocations(dbA())).toBe(2);
    expect(await countActiveLocations(dbB())).toBe(1);
  });

  it("stops a bounded count where asked", async () => {
    expect(await countActiveVariants(dbB(), 3)).toBe(3);
    expect(await countActiveLocations(dbA(), 1)).toBe(1);
  });

  it("finds the limit a shop is over, with the full count", async () => {
    const essentials = findSelfServePlan("essentials")!;
    expect(await findPlanLimitBreaches(dbA(), essentials)).toEqual([
      { limit: "locations", used: 2, allowed: 1 },
    ]);
    expect(await findPlanLimitBreaches(dbB(), essentials)).toEqual([]);
  });

  it("refuses new work for the shop over its plan and lets the shop within it work", async () => {
    const refused = await gate(dbA());
    expect(refused.status).toBe(403);
    // POS tells staff "over its plan's limits" by this header (R228-9).
    expect(refused.refusal).toBe("over_limit");
    expect(refused.text).toBe(
      "Over the Essentials plan: 2 active locations (1 included). To start new work, change the plan in Billing, or deactivate a location in Shopify.",
    );
    expect(await gate(dbB())).toEqual({ status: 200, text: "", refusal: null });

    const access = await readPlanAccess(dbA());
    expect(access).toEqual({
      planActive: false,
      planEnded: false,
      canFinish: true,
      overLimit: refused.text,
    });
    expect((await readPlanAccess(dbB())).planActive).toBe(true);
  });
});
