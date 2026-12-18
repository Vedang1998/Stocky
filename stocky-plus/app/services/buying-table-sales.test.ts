/**
 * Buying Table sales and incoming (issue 100). Sales per day comes from the
 * stored Shopify orders across the whole store, as worksheets count it, so a
 * real location no longer reads zero; incoming counts only open purchase
 * orders for the chosen location.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { LoaderFunctionArgs } from "react-router";
import type { UnitEvent } from "../lib/analytics/net-units";

const LOCATION = "gid://shopify/Location/1";
const VARIANT = "gid://shopify/ProductVariant/11";
const OTHER_VARIANT = "gid://shopify/ProductVariant/22";

const { db, loadSalesHistory, getIncomingQuantities, readShopReportingProfile } =
  vi.hoisted(() => ({
    db: {
      authority: { shopId: "shop-sales", myshopifyDomain: "sales.myshopify.com" },
      shopSettings: { findUnique: vi.fn() },
      supplier: { findMany: vi.fn() },
      supplierSkuMapping: { findMany: vi.fn(), findFirst: vi.fn() },
      forecastOverride: { findMany: vi.fn() },
      shopifyVariantCache: { findMany: vi.fn() },
      variantAbcClass: { findMany: vi.fn() },
      inventorySnapshot: { findMany: vi.fn(), findFirst: vi.fn() },
    },
    loadSalesHistory: vi.fn(),
    getIncomingQuantities: vi.fn(),
    readShopReportingProfile: vi.fn(),
  }));

vi.mock("../tenant/require-admin-tenant.server", () => ({
  requireAdminTenant: vi.fn(async () => ({
    admin: {},
    tenant: { myshopifyDomain: "sales.myshopify.com" },
    db,
  })),
}));
vi.mock("../tenant/bootstrap.server", () => ({ readShopReportingProfile }));
vi.mock("../lib/analytics/sales-history.server", () => ({ loadSalesHistory }));
vi.mock("./purchasing/planning.server", () => ({ getIncomingQuantities }));
vi.mock("./landed-cost.server", () => ({ resolveTieredUnitCost: vi.fn() }));
vi.mock("./shopify-gql.server", () => ({
  fetchInventoryLevels: vi.fn(),
  fetchLocations: vi.fn(async () => [{ id: LOCATION, name: "Warehouse" }]),
}));

function sale(variantGid: string, localDate: string, units: number): UnitEvent {
  return {
    variantGid,
    productGid: "gid://shopify/Product/1",
    orderGid: `gid://shopify/Order/${localDate}-${units}`,
    lineGid: "gid://shopify/LineItem/1",
    saleGid: "sale",
    localDate,
    kind: units > 0 ? "ORDERED" : "REFUNDED",
    units,
    revenue: null,
  };
}

async function load(query = `?supplierId=supplier-1&locationId=${encodeURIComponent(LOCATION)}`) {
  const { loader } = await import("../routes/app.buying-table");
  return loader({
    request: new Request(`https://app.example/app/buying-table${query}`),
    params: {},
    context: {},
  } as unknown as LoaderFunctionArgs);
}

describe("Buying Table sales per day and incoming", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers({ toFake: ["Date"] });
    // 18:00 UTC on 31 Dec is already 1 Jan in Auckland.
    vi.setSystemTime(new Date("2026-12-31T18:00:00Z"));
    db.shopSettings.findUnique.mockResolvedValue({
      subscriptionActive: true,
      defaultLookbackDays: 10,
    });
    db.supplier.findMany.mockResolvedValue([
      { id: "supplier-1", name: "Acme", leadTimeDays: 5 },
    ]);
    db.supplierSkuMapping.findMany.mockResolvedValue([
      { id: "map-1", shopifyVariantId: VARIANT, vendorSku: "A-1", moq: 1, packSize: 1 },
    ]);
    db.forecastOverride.findMany.mockResolvedValue([]);
    db.shopifyVariantCache.findMany.mockResolvedValue([]);
    db.variantAbcClass.findMany.mockResolvedValue([]);
    db.inventorySnapshot.findMany.mockResolvedValue([]);
    db.inventorySnapshot.findFirst.mockResolvedValue(null);
    readShopReportingProfile.mockResolvedValue({
      ianaTimezone: "Pacific/Auckland",
      currencyCode: "NZD",
      installedAt: new Date("2026-01-01T00:00:00Z"),
    });
    getIncomingQuantities.mockResolvedValue(new Map([[VARIANT, 7]]));
    loadSalesHistory.mockResolvedValue({
      events: [
        // Inside the last 10 full shop days (22 to 31 Dec).
        sale(VARIANT, "2026-12-22", 12),
        sale(VARIANT, "2026-12-31", 10),
        sale(VARIANT, "2026-12-31", -2),
        // Today and the day before the window are left out.
        sale(VARIANT, "2027-01-01", 50),
        sale(VARIANT, "2026-12-21", 50),
        sale(OTHER_VARIANT, "2026-12-25", 40),
      ],
    });
  });

  it("counts net store-wide sales over the last full shop days for a real location", async () => {
    const data = await load();

    expect(loadSalesHistory).toHaveBeenCalledWith(db, {
      startLocalDate: "2026-12-22",
      endLocalDate: "2026-12-31",
      timeZone: "Pacific/Auckland",
      reportCurrency: null,
      variantGids: [VARIANT],
      onlyOrdersWithVariants: true,
      installedAt: new Date("2026-01-01T00:00:00Z"),
    });
    expect(data.salesUnavailable).toBe(false);
    expect(data.rows).toHaveLength(1);
    // (12 + 10 - 2) units over 10 days.
    expect(data.rows[0].velocity).toBe(2);
    // ceil(2 per day x 5 days lead time).
    expect(data.rows[0].reorderPoint).toBe(10);
  });

  it("counts incoming only from purchase orders for the chosen location", async () => {
    const data = await load();

    expect(getIncomingQuantities).toHaveBeenCalledWith(db, {
      variantGids: [VARIANT],
      locationGid: LOCATION,
    });
    expect(data.rows[0].incoming).toBe(7);
  });

  it("counts incoming at every location when the store has no locations to choose", async () => {
    await load("?supplierId=supplier-1&locationId=all");

    expect(getIncomingQuantities).toHaveBeenCalledWith(db, { variantGids: [VARIANT] });
  });

  it("uses the merchant's own sales period for a product, both days included", async () => {
    db.forecastOverride.findMany.mockResolvedValue([
      {
        variantId: VARIANT,
        lookbackStart: new Date("2026-12-21T00:00:00.000Z"),
        lookbackEnd: new Date("2026-12-22T00:00:00.000Z"),
      },
    ]);

    const data = await load();

    expect(loadSalesHistory).toHaveBeenCalledWith(
      db,
      expect.objectContaining({ startLocalDate: "2026-12-21", endLocalDate: "2026-12-22" }),
    );
    expect(db.forecastOverride.findMany).toHaveBeenCalledWith({
      where: { variantId: { in: [VARIANT] }, locationId: LOCATION },
    });
    // (50 + 12) units over 2 days.
    expect(data.rows[0].velocity).toBe(31);
    expect(data.rows[0].hasOverride).toBe(true);
  });

  it("reads product names and shop-wide ABC classes once for the page", async () => {
    db.shopifyVariantCache.findMany.mockResolvedValue([
      { shopifyVariantId: VARIANT, title: "Blue mug", imageUrl: null, inventoryItemId: null },
    ]);
    db.variantAbcClass.findMany.mockResolvedValue([{ shopifyVariantId: VARIANT, abcClass: "A" }]);

    const data = await load();

    expect(db.variantAbcClass.findMany).toHaveBeenCalledWith({
      where: { shopifyVariantId: { in: [VARIANT] }, locationId: "all", metric: "REVENUE" },
    });
    expect(data.rows[0]).toMatchObject({ title: "Blue mug", abcClass: "A" });
  });

  it("shows no sales speed for a product that has not sold", async () => {
    loadSalesHistory.mockResolvedValue({ events: [sale(OTHER_VARIANT, "2026-12-25", 40)] });

    const data = await load();

    expect(data.rows[0].velocity).toBe(0);
  });

  it("says sales are not ready while the store's time zone has not synced", async () => {
    readShopReportingProfile.mockResolvedValue({
      ianaTimezone: null,
      currencyCode: null,
      installedAt: new Date("2026-01-01T00:00:00Z"),
    });

    const data = await load();

    expect(data.salesUnavailable).toBe(true);
    expect(data.rows).toEqual([]);
    expect(loadSalesHistory).not.toHaveBeenCalled();
  });

  it("reads no sales when the supplier has no linked products", async () => {
    db.supplierSkuMapping.findMany.mockResolvedValue([]);

    const data = await load();

    expect(data.rows).toEqual([]);
    expect(loadSalesHistory).not.toHaveBeenCalled();
    expect(getIncomingQuantities).not.toHaveBeenCalled();
  });
});
