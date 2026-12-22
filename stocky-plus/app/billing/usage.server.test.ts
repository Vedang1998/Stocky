import { describe, expect, it, vi } from "vitest";
import type { TenantDb } from "../tenant/tenant-db.server";
import type { SubscriptionRecord } from "./entitlements";
import {
  countActiveLocations,
  countActiveVariants,
  getPlanUsage,
} from "./usage.server";

const NOW = new Date("2026-11-10T00:00:00Z");

function subscription(
  overrides: Partial<SubscriptionRecord> = {},
): SubscriptionRecord {
  return {
    id: "gid://shopify/AppSubscription/1001",
    name: "Essentials",
    status: "ACTIVE",
    planHandle: "essentials",
    createdAt: "2026-10-02T00:00:00Z",
    currentPeriodEnd: "2026-12-01T00:00:00Z",
    trialEndsAt: null,
    endsAtPeriodEnd: false,
    billingInterval: "EVERY_30_DAYS",
    price: { amount: "29.0", currencyCode: "USD" },
    ...overrides,
  };
}

function fakeDb(counts: {
  locations: number;
  variants?: number;
  purchaseOrders: number;
}) {
  const locationCount = vi.fn(async () => counts.locations);
  const variantCount = vi.fn(async () => counts.variants ?? 0);
  const purchaseOrderCount = vi.fn(async () => counts.purchaseOrders);
  const db = {
    shopifyLocationFact: { count: locationCount },
    shopifyVariantFact: { count: variantCount },
    purchaseOrder: { count: purchaseOrderCount },
  } as unknown as TenantDb;
  return { db, locationCount, variantCount, purchaseOrderCount };
}

const ACTIVE_VARIANTS = {
  existenceState: "LIVE",
  product: { existenceState: "LIVE", status: "ACTIVE" },
};

describe("getPlanUsage", () => {
  it("counts live active locations, variants of Active products and POs created in the billing period", async () => {
    const { db, locationCount, variantCount, purchaseOrderCount } = fakeDb({
      locations: 2,
      variants: 340,
      purchaseOrders: 7,
    });

    await expect(getPlanUsage(db, subscription(), NOW)).resolves.toEqual({
      locations: 2,
      activeVariants: 340,
      monthlyPurchaseOrders: 7,
    });
    expect(locationCount).toHaveBeenCalledWith({
      where: {
        existenceState: "LIVE",
        isActive: true,
        isFulfillmentService: false,
      },
    });
    expect(variantCount).toHaveBeenCalledWith({ where: ACTIVE_VARIANTS });
    expect(purchaseOrderCount).toHaveBeenCalledWith({
      where: {
        createdAt: {
          gte: new Date("2026-11-01T00:00:00Z"),
          lt: new Date("2026-12-01T00:00:00Z"),
        },
        OR: [{ creationKey: null }, { creationKey: { not: { startsWith: "stocky-po:" } } }],
      },
    });
  });

  it("reports locations as unknown before the catalog has synced", async () => {
    const { db } = fakeDb({ locations: 0, purchaseOrders: 0 });
    const usage = await getPlanUsage(db, subscription(), NOW);

    expect(usage.locations).toBeNull();
    expect(usage.activeVariants).toBeNull();
    expect(usage.monthlyPurchaseOrders).toBe(0);
  });

  it("does not count purchase orders without a 30-day billing period", async () => {
    const { db, purchaseOrderCount } = fakeDb({
      locations: 1,
      purchaseOrders: 99,
    });
    const usage = await getPlanUsage(
      db,
      subscription({ billingInterval: "ANNUAL" }),
      NOW,
    );

    expect(usage).toEqual({
      locations: 1,
      activeVariants: null,
      monthlyPurchaseOrders: null,
    });
    expect(purchaseOrderCount).not.toHaveBeenCalled();
  });
});

describe("bounded counts", () => {
  it("stop after the given number of rows, so a limit check never counts the whole catalog", async () => {
    const { db, locationCount, variantCount } = fakeDb({
      locations: 1,
      purchaseOrders: 0,
    });
    await countActiveLocations(db, 6);
    await countActiveVariants(db, 15_001);

    expect(locationCount).toHaveBeenCalledWith({
      where: {
        existenceState: "LIVE",
        isActive: true,
        isFulfillmentService: false,
      },
      take: 6,
    });
    expect(variantCount).toHaveBeenCalledWith({
      where: ACTIVE_VARIANTS,
      take: 15_001,
    });
  });
});
