/**
 * Reports analytics over canonical facts, through TenantDb on the restricted
 * runtime role with FORCE RLS enforced. Facts are seeded by the migration owner.
 */
import { loadLastOrderedWithBundles } from "../../../lib/analytics/sales-with-bundle-parts.server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { saveOrderHistoryState } from "../../../lib/order-facts/sync/history-state";
import { loadActivitySummary } from "../../../lib/analytics/activity-summary.server";
import { loadAbcParityRun } from "../../../lib/analytics/abc-parity.server";
import { loadCatalogVariants } from "../../../lib/analytics/catalog.server";
import { AnalyticsPrerequisiteError } from "../../../lib/analytics/errors";
import { aggregateVariantWindow } from "../../../lib/analytics/net-units";
import {
  loadLowStock,
  loadLowStockPreview,
} from "../../../lib/analytics/low-stock.server";
import { loadReceivedOrderTimes } from "../../../lib/analytics/lead-times.server";
import { loadOverdueOrdersPreview } from "../../../lib/analytics/overdue-orders.server";
import { loadPurchaseOrders } from "../../../lib/analytics/purchase-orders.server";
import {
  loadBackInStock,
  forgetBackInStockForTests,
  loadReceivedOrders,
  loadSmallWins,
} from "../../../lib/analytics/small-wins.server";
import { isOverdue } from "../../../lib/reports/purchase-order-reports";
import { loadRecentVariantSales } from "../../../lib/analytics/recent-sales.server";
import {
  loadSalesHistory,
  SalesHistoryTooLargeError,
} from "../../../lib/analytics/sales-history.server";
import {
  loadDemandHistories,
  loadDemandHistory,
} from "../../../lib/smart-forecast/history.server";
import { localRangeToUtc } from "../../../lib/analytics/shop-calendar";
import {
  loadAppliedInventoryChanges,
  loadCompletedStocktakeLines,
  loadReceiptLines,
  loadTransferLines,
} from "../../../lib/analytics/stock-documents.server";
import {
  loadFirstStockSnapshotDate,
  loadOutOfStockDays,
  loadTrackedDayCounts,
  loadStockDayTotals,
  loadStockSnapshotDays,
} from "../../../lib/analytics/stock-history.server";
import { loadLastOrderedAt } from "../../../lib/analytics/stock-levels.server";
import { toCsv } from "../../../lib/csv.server";
import { findReport, loadReportContext } from "../../../lib/reports/registry.server";
import { issueTenantAuthority } from "../../authority.server";
import { readShopReportingProfile } from "../../bootstrap.server";
import { createTenantDb, type TenantDb } from "../../tenant-db.server";
import { resetAndEnforce, seedTwoShops, SHOP_A_DOMAIN, SHOP_B_DOMAIN } from "./helpers";

const TZ = "America/New_York";
const OBSERVED = new Date("2026-11-09T12:00:00Z");
const PRODUCT = "gid://shopify/Product/9001";
const VARIANT_OLD = "gid://shopify/ProductVariant/9101";
const VARIANT_MID = "gid://shopify/ProductVariant/9102";
const VARIANT_NEW = "gid://shopify/ProductVariant/9103";
const VARIANT_GONE = "gid://shopify/ProductVariant/9199";

const live = {
  existenceState: "LIVE",
  existenceKind: "LIVE_FULL_SYNC_PRESENT",
  existenceObservedAt: OBSERVED,
  sourceKind: "FULL_SYNC",
} as const;

type Seed = { prisma: PrismaClient; shopId: string };

async function seedCatalog({ prisma, shopId }: Seed) {
  await prisma.shopifyProductFact.create({
    data: {
      shopId,
      shopifyGid: PRODUCT,
      title: "Trail Shoe",
      handle: "trail-shoe",
      tags: [],
      status: "ACTIVE",
      vendor: "Northwind",
      ...live,
    },
  });
  const variants: Array<[string, string, string, string]> = [
    [VARIANT_OLD, "Size 9", "2025-01-10T12:00:00Z", "TS-9"],
    [VARIANT_MID, "Size 10", "2025-01-10T12:00:00Z", "TS-10"],
    [VARIANT_NEW, "Size 11", "2026-10-20T12:00:00Z", "TS-11"],
  ];
  for (const [gid, title, createdAt, sku] of variants) {
    await prisma.shopifyVariantFact.create({
      data: {
        shopId,
        shopifyGid: gid,
        shopifyProductGid: PRODUCT,
        title,
        sku,
        selectedOptions: [],
        priceAmount: "120.00",
        currencyCode: "USD",
        shopifyCreatedAt: new Date(createdAt),
        ...live,
      },
    });
    await prisma.shopifyInventoryItemFact.create({
      data: {
        shopId,
        shopifyGid: gid.replace("ProductVariant", "InventoryItem"),
        shopifyVariantGid: gid,
        sku,
        tracked: true,
        requiresShipping: true,
        unitCostAmount: "48.50",
        unitCostCurrencyCode: "USD",
        unitCostAccess: "PRESENT",
        ...live,
      },
    });
  }
}

const LOCATION_MAIN = "gid://shopify/Location/71";
const LOCATION_STORE = "gid://shopify/Location/72";

/** On-hand units per variant and location; `null` is a quantity Shopify has not reported. */
async function seedStock(
  { prisma, shopId }: Seed,
  levels: Array<[variant: string, location: string, onHand: number | null]>,
) {
  for (const [gid, name] of [
    [LOCATION_MAIN, "Main warehouse"],
    [LOCATION_STORE, "Downtown store"],
  ]) {
    await prisma.shopifyLocationFact.create({
      data: {
        shopId,
        shopifyGid: gid,
        name,
        isActive: true,
        fulfillsOnlineOrders: true,
        shipsInventory: true,
        isFulfillmentService: false,
        hasActiveInventory: true,
        ...live,
      },
    });
  }
  for (const [variant, location, onHand] of levels) {
    await prisma.shopifyInventoryLevelFact.create({
      data: {
        shopId,
        inventoryItemGid: variant.replace("ProductVariant", "InventoryItem"),
        locationGid: location,
        isActive: true,
        availableQuantity: onHand,
        onHandQuantity: onHand,
        committedQuantity: 0,
        incomingQuantity: 0,
        shopifyUpdatedAt: new Date("2026-11-08T15:00:00Z"),
        ...live,
      },
    });
  }
}

type SaleSpec = {
  agreement: string;
  reason: string;
  happenedAt: string;
  line: string;
  action: string;
  quantity: number;
  absent?: boolean;
};

type OrderSpec = {
  gid: string;
  processedAt: string;
  test?: boolean;
  cancelledAt?: string;
  absent?: boolean;
  lines: Array<{ gid: string; variant: string; quantity: number; price: string }>;
  sales: SaleSpec[];
};

const absent = {
  existenceState: "ABSENT",
  existenceKind: "ABSENT_CONFIRMED_QUERY",
  existenceObservedAt: OBSERVED,
  existenceRequestGen: 1n,
  existenceResponseGen: 2n,
  deletedAt: OBSERVED,
  deletionSource: "CONFIRMED_QUERY",
  sourceKind: "RECONCILE",
} as const;

async function seedOrder({ prisma, shopId }: Seed, order: OrderSpec) {
  const existence = order.absent ? absent : live;
  await prisma.shopifyOrderFact.create({
    data: {
      shopId,
      shopifyGid: order.gid,
      name: `#${order.gid.split("/").pop()}`,
      processedAt: new Date(order.processedAt),
      processedAtShopify: order.processedAt,
      shopifyUpdatedAt: new Date(order.processedAt),
      cancelledAt: order.cancelledAt ? new Date(order.cancelledAt) : null,
      closed: false,
      edited: false,
      test: order.test ?? false,
      confirmed: true,
      shopCurrencyCode: "USD",
      taxesIncluded: false,
      accessScopeSnapshot: ["read_orders"],
      ...existence,
    },
  });
  for (const line of order.lines) {
    await prisma.shopifyOrderLineFact.create({
      data: {
        shopId,
        shopifyGid: line.gid,
        shopifyOrderGid: order.gid,
        quantity: line.quantity,
        currentQuantity: line.quantity,
        refundableQuantity: line.quantity,
        isGiftCard: false,
        title: "Trail Shoe",
        variantGidAtSale: line.variant,
        productGidAtSale: PRODUCT,
        orderProcessedAt: new Date(order.processedAt),
        orderCancelledAt: order.cancelledAt ? new Date(order.cancelledAt) : null,
        orderTest: order.test ?? false,
        orderShopCurrencyCode: "USD",
        discountedUnitPriceAfterAllDiscountsShopAmount: line.price,
        discountedUnitPriceAfterAllDiscountsShopCurrencyCode: "USD",
        accessScopeSnapshot: ["read_orders"],
        ...live,
      },
    });
  }
  const agreements = new Map<string, SaleSpec>();
  for (const sale of order.sales) agreements.set(sale.agreement, sale);
  for (const [gid, sale] of agreements) {
    await prisma.shopifyOrderAgreementFact.create({
      data: {
        shopId,
        shopifyGid: gid,
        shopifyOrderGid: order.gid,
        happenedAt: new Date(sale.happenedAt),
        agreementTypename: `${sale.reason}Agreement`,
        reason: sale.reason,
        accessScopeSnapshot: ["read_orders"],
        ...live,
      },
    });
  }
  let n = 0;
  for (const sale of order.sales) {
    n += 1;
    await prisma.shopifyOrderAgreementSaleFact.create({
      data: {
        shopId,
        shopifyGid: `${sale.agreement}/sale/${n}`,
        shopifyAgreementGid: sale.agreement,
        shopifyOrderGid: order.gid,
        shopifyLineItemGid: sale.line,
        lineType: "PRODUCT",
        actionType: sale.action,
        saleTypename: "ProductSale",
        quantity: sale.quantity,
        happenedAt: new Date(sale.happenedAt),
        accessScopeSnapshot: ["read_orders"],
        ...(sale.absent ? absent : live),
      },
    });
  }
}

function simple(
  id: number,
  processedAt: string,
  variant: string,
  quantity: number,
  price: string,
  extra: Partial<OrderSpec> = {},
): OrderSpec {
  const gid = `gid://shopify/Order/${id}`;
  const line = `gid://shopify/LineItem/${id}01`;
  return {
    gid,
    processedAt,
    lines: [{ gid: line, variant, quantity, price }],
    sales: [
      {
        agreement: `gid://shopify/OrderAgreement/${id}`,
        reason: "ORDER",
        happenedAt: processedAt,
        line,
        action: "ORDER",
        quantity,
      },
    ],
    ...extra,
  };
}

describe("reports analytics over canonical facts (RLS enforced)", () => {
  let migrationPrisma: PrismaClient;
  let runtimePrisma: PrismaClient;
  let shopAId: string;
  let shopBId: string;
  let dbA: TenantDb;
  let dbB: TenantDb;

  beforeAll(async () => {
    const ctx = await resetAndEnforce();
    migrationPrisma = ctx.migrationPrisma;
    runtimePrisma = ctx.runtimePrisma;
    const { shopA, shopB } = await seedTwoShops(migrationPrisma);
    shopAId = shopA.id;
    shopBId = shopB.id;
    await migrationPrisma.shop.update({
      where: { id: shopA.id },
      data: {
        ianaTimezone: TZ,
        currencyCode: "USD",
        createdAt: new Date("2026-08-01T00:00:00Z"),
      },
    });
    const a = { prisma: migrationPrisma, shopId: shopA.id };
    const b = { prisma: migrationPrisma, shopId: shopB.id };
    await seedCatalog(a);
    await seedCatalog(b);
    await seedStock(a, [
      [VARIANT_OLD, LOCATION_MAIN, 10],
      [VARIANT_OLD, LOCATION_STORE, 2],
      [VARIANT_MID, LOCATION_MAIN, 0],
      [VARIANT_NEW, LOCATION_STORE, 3],
    ]);
    await seedStock(b, [[VARIANT_OLD, LOCATION_MAIN, 999]]);

    // 2026-09-20 04:30Z is 2026-09-20 00:30 EDT; 03:30Z is still 09-19 locally.
    const first = simple(1, "2026-09-20T04:30:00Z", VARIANT_OLD, 4, "100.00");
    // A sale Shopify no longer reports must not count.
    first.sales.push({ ...first.sales[0], quantity: 7, absent: true });
    await seedOrder(a, first);
    await seedOrder(a, simple(2, "2026-09-20T03:30:00Z", VARIANT_OLD, 1, "100.00"));
    // Partial refund after the window: restated to the order date (T47).
    const refunded = simple(3, "2026-10-01T15:00:00Z", VARIANT_MID, 3, "50.00");
    refunded.sales.push({
      agreement: "gid://shopify/RefundAgreement/3",
      reason: "REFUND",
      happenedAt: "2026-11-15T15:00:00Z",
      line: "gid://shopify/LineItem/301",
      action: "RETURN",
      quantity: -1,
    });
    await seedOrder(a, refunded);
    // Ordered before the window; an edit inside it adds a unit.
    const edited = simple(4, "2026-09-01T15:00:00Z", VARIANT_MID, 1, "50.00");
    edited.sales.push({
      agreement: "gid://shopify/OrderEditAgreement/4",
      reason: "ORDER_EDIT",
      happenedAt: "2026-10-02T15:00:00Z",
      line: "gid://shopify/LineItem/401",
      action: "ORDER",
      quantity: 2,
    });
    await seedOrder(a, edited);
    await seedOrder(a, simple(5, "2026-10-03T15:00:00Z", VARIANT_NEW, 2, "60.00"));
    await seedOrder(a, simple(6, "2026-10-04T15:00:00Z", VARIANT_GONE, 1, "9.00"));
    await seedOrder(a, simple(7, "2026-10-05T15:00:00Z", VARIANT_OLD, 9, "100.00", { test: true }));
    await seedOrder(
      a,
      simple(8, "2026-10-05T15:00:00Z", VARIANT_OLD, 9, "100.00", {
        cancelledAt: "2026-10-06T15:00:00Z",
      }),
    );
    await seedOrder(a, simple(9, "2026-10-05T15:00:00Z", VARIANT_OLD, 9, "100.00", { absent: true }));
    // Shop B sells the same GIDs; none of it may reach shop A.
    await seedOrder(b, simple(1, "2026-09-25T15:00:00Z", VARIANT_OLD, 500, "100.00"));

    const authority = (shopId: string, domain: string) =>
      issueTenantAuthority({ shopId, myshopifyDomain: domain, source: "verified_admin_request" });
    dbA = createTenantDb(authority(shopA.id, SHOP_A_DOMAIN));
    dbB = createTenantDb(authority(shopB.id, SHOP_B_DOMAIN));
  });

  afterAll(async () => {
    await runtimePrisma?.$disconnect();
    await migrationPrisma?.$disconnect();
  });

  it("reads the shop reporting profile for the verified tenant only", async () => {
    const profile = await readShopReportingProfile(
      issueTenantAuthority({
        shopId: shopAId,
        myshopifyDomain: SHOP_A_DOMAIN,
        source: "verified_admin_request",
      }),
    );
    expect(profile).toEqual({
      ianaTimezone: TZ,
      currencyCode: "USD",
      installedAt: new Date("2026-08-01T00:00:00Z"),
    });
    await expect(
      readShopReportingProfile({
        shopId: shopAId,
        myshopifyDomain: SHOP_A_DOMAIN,
      } as never),
    ).rejects.toThrow();
  });

  it("derives dated net units and revenue with policy exclusions", async () => {
    const history = await loadSalesHistory(dbA, {
      startLocalDate: "2026-09-15",
      endLocalDate: "2026-11-09",
      timeZone: TZ,
      reportCurrency: "USD",
      installedAt: new Date("2026-08-01T00:00:00Z"),
      orderBatchSize: 2,
    });

    const windows = new Map(
      aggregateVariantWindow(history.events).map((row) => [row.variantGid, row]),
    );
    // Order 2 falls on 09-19 locally, order 1 on 09-20.
    expect(windows.get(VARIANT_OLD)).toMatchObject({
      netUnits: 5,
      distinctOrders: 2,
      firstSaleDate: "2026-09-19",
      lastSaleDate: "2026-09-20",
    });
    expect(windows.get(VARIANT_OLD)?.revenue.toFixed(2)).toBe("500.00");
    // 3 ordered - 1 refunded (restated) + 2 added by an in-window edit.
    expect(windows.get(VARIANT_MID)).toMatchObject({
      netUnits: 4,
      orderedUnits: 3,
      refundedUnits: 1,
      addedUnits: 2,
    });
    expect(windows.get(VARIANT_MID)?.revenue.toFixed(2)).toBe("200.00");
    expect(windows.get(VARIANT_GONE)?.netUnits).toBe(1);

    expect(history.diagnostics).toMatchObject({
      ordersEvaluated: 7,
      ordersExcludedTest: 1,
      ordersExcludedCancelled: 1,
      ordersExcludedSignInconsistent: 0,
      ordersWithoutLedger: 0,
    });
    expect(history.coverage).toMatchObject({
      earliestOrderLocalDate: "2026-09-01",
      historyStartLocalDate: "2026-06-01",
      startsBeforeCoverage: false,
      latestOrderChangeAt: new Date("2026-10-05T15:00:00Z"),
    });
    expect(history.daily.find((d) => d.localDate === "2026-10-02")).toMatchObject({
      variantGid: VARIANT_MID,
      addedUnits: 2,
    });
  });

  it("returns the same events whatever the page size", async () => {
    const load = (orderBatchSize: number) =>
      loadSalesHistory(dbA, {
        startLocalDate: "2026-09-15",
        endLocalDate: "2026-11-09",
        timeZone: TZ,
        reportCurrency: "USD",
        orderBatchSize,
      });
    const [single, paired, whole] = await Promise.all([load(1), load(2), load(500)]);
    expect(single.events).toEqual(whole.events);
    expect(paired.events).toEqual(whole.events);
    // Orders 7 and 8 share a processedAt; neither may be skipped or repeated.
    expect(single.diagnostics).toEqual(whole.diagnostics);
    expect(paired.diagnostics).toEqual(whole.diagnostics);
  });

  it("reads only orders holding the requested variants, with the same events", async () => {
    const base = {
      startLocalDate: "2026-09-15" as const,
      endLocalDate: "2026-11-09" as const,
      timeZone: TZ,
      reportCurrency: "USD",
      orderBatchSize: 2,
    };
    for (const variantGids of [[VARIANT_OLD], [VARIANT_MID], [VARIANT_NEW, VARIANT_GONE]]) {
      const [scanAll, holding] = await Promise.all([
        loadSalesHistory(dbA, { ...base, variantGids }),
        loadSalesHistory(dbA, { ...base, variantGids, onlyOrdersWithVariants: true }),
      ]);
      expect(holding.events).toEqual(scanAll.events);
      expect(holding.daily).toEqual(scanAll.daily);
      // Fewer orders are read: only those holding the variants.
      expect(holding.diagnostics.ordersEvaluated).toBeLessThan(
        scanAll.diagnostics.ordersEvaluated,
      );
    }
  });

  it("excludes the original units of an order processed before the range", async () => {
    const history = await loadSalesHistory(dbA, {
      startLocalDate: "2026-10-02",
      endLocalDate: "2026-10-02",
      timeZone: TZ,
      reportCurrency: "USD",
    });
    expect(history.events.map((e) => [e.variantGid, e.kind, e.units])).toEqual([
      [VARIANT_MID, "ADDED", 2],
    ]);
  });

  it("finds later additions from the variants' side, without paging the shop's sales", async () => {
    const day = {
      startLocalDate: "2026-10-02" as const,
      endLocalDate: "2026-10-02" as const,
      timeZone: TZ,
      reportCurrency: "USD",
      onlyOrdersWithVariants: true,
    };
    // Every raw read of the history opens one of these.
    const rawReads = vi.spyOn(dbA, "$transaction");
    try {
      const mid = await loadSalesHistory(dbA, { ...day, variantGids: [VARIANT_MID] });
      expect(mid.events.map((e) => [e.variantGid, e.kind, e.units])).toEqual([
        [VARIANT_MID, "ADDED", 2],
      ]);
      // An order that does not hold the variant is never a candidate.
      const old = await loadSalesHistory(dbA, { ...day, variantGids: [VARIANT_OLD] });
      expect(old.events).toEqual([]);
      // The lines, agreements and sales of the one order found, and nothing
      // else: the shop's sales in the range are never read.
      expect(rawReads).toHaveBeenCalledTimes(3);
    } finally {
      rawReads.mockRestore();
    }
  });

  it("refuses a variant-limited read with no variants", async () => {
    await expect(
      loadSalesHistory(dbA, {
        startLocalDate: "2026-10-02",
        endLocalDate: "2026-10-02",
        timeZone: TZ,
        reportCurrency: "USD",
        onlyOrdersWithVariants: true,
      }),
    ).rejects.toBeInstanceOf(RangeError);
  });

  it("never returns another shop's facts", async () => {
    const historyA = await loadSalesHistory(dbA, {
      startLocalDate: "2026-09-25",
      endLocalDate: "2026-09-25",
      timeZone: TZ,
      reportCurrency: "USD",
    });
    expect(historyA.events).toEqual([]);

    const historyB = await loadSalesHistory(dbB, {
      startLocalDate: "2026-09-15",
      endLocalDate: "2026-11-09",
      timeZone: TZ,
      reportCurrency: "USD",
    });
    expect(historyB.events.map((e) => [e.orderGid, e.units])).toEqual([
      ["gid://shopify/Order/1", 500],
    ]);
  });

  it("counts only the days the history import has read through", async () => {
    const load = async () =>
      (
        await loadSalesHistory(dbA, {
          startLocalDate: "2026-07-01",
          endLocalDate: "2026-10-19",
          timeZone: TZ,
          reportCurrency: "USD",
          installedAt: new Date("2026-08-01T00:00:00Z"),
        })
      ).coverage;
    const state = {
      installedAt: "2026-08-01T00:00:00.000Z",
      timeZone: TZ,
      progress: "filling" as const,
      // Orders from 09-01 on are stored, but the days before 09-15 are not
      // all in yet.
      from: "2026-09-15",
      target: "2024-08-01",
      after: null,
      tries: 0,
    };
    try {
      await saveOrderHistoryState(shopAId, state);
      expect(await load()).toMatchObject({
        earliestOrderLocalDate: "2026-09-01",
        historyStartLocalDate: "2026-09-15",
        startsBeforeCoverage: true,
      });
      await saveOrderHistoryState(shopAId, { ...state, from: "2024-08-01", progress: "complete" });
      expect(await load()).toMatchObject({
        historyStartLocalDate: "2024-08-01",
        startsBeforeCoverage: false,
      });
      // One from before the shop's last install says nothing.
      await saveOrderHistoryState(shopAId, { ...state, installedAt: "2025-01-01T00:00:00.000Z" });
      expect((await load()).historyStartLocalDate).toBe("2026-06-01");
    } finally {
      await migrationPrisma.syncCursor.deleteMany({ where: { shopId: shopAId } });
    }
  });

  it("counts units sold in the last 30, 60 and 90 days for this shop only", async () => {
    // 10-20 locally: windows end 10-19 and start 09-20, 08-21 and 07-22.
    const now = new Date("2026-10-20T16:00:00Z");
    const variantGids = [VARIANT_OLD, VARIANT_MID, VARIANT_NEW];
    const salesA = await loadRecentVariantSales(dbA, {
      variantGids,
      timeZone: TZ,
      installedAt: new Date("2026-08-01T00:00:00Z"),
      now,
    });
    expect(salesA.endLocalDate).toBe("2026-10-19");
    // Order 2 (09-19) is outside the 30-day window; order 1 (09-20) is inside.
    expect(salesA.byVariant.get(VARIANT_OLD)).toEqual({ 30: 4, 60: 5, 90: 5 });
    // 3 ordered less 1 refunded, plus 2 added by an edit; order 4 (09-01) only from 60 days.
    expect(salesA.byVariant.get(VARIANT_MID)).toEqual({ 30: 4, 60: 5, 90: 5 });
    expect(salesA.byVariant.get(VARIANT_NEW)).toEqual({ 30: 2, 60: 2, 90: 2 });
    expect(salesA.byVariant.has(VARIANT_GONE)).toBe(false);
    expect(salesA.windows[90].coveredDays).toBe(90);

    // Shop B's history starts with its only order, on 09-25.
    const salesB = await loadRecentVariantSales(dbB, {
      variantGids,
      timeZone: TZ,
      installedAt: null,
      now,
    });
    expect(salesB.byVariant.get(VARIANT_OLD)).toEqual({ 30: 500, 60: 500, 90: 500 });
    expect(salesB.byVariant.get(VARIANT_MID)).toEqual({ 30: 0, 60: 0, 90: 0 });
    expect(salesB.windows[30].coveredDays).toBe(25);
    expect(salesA.leftOut).toEqual({ inconsistentOrders: 0, stillSyncing: 0 });
    expect(salesA.latestOrderChangeAt).toBeInstanceOf(Date);

    // A page is told when there is too much to read (R322-6).
    const tooMany = loadRecentVariantSales(dbA, {
      variantGids,
      timeZone: TZ,
      installedAt: null,
      now,
      maxOrders: 1,
    });
    await expect(tooMany).rejects.toBeInstanceOf(SalesHistoryTooLargeError);
  });

  it("scopes order child facts to the canonical shop", async () => {
    const foreignAgreement = await migrationPrisma.shopifyOrderAgreementFact.findFirstOrThrow({
      where: { shopId: shopBId },
      select: { id: true },
    });
    const foreignSale = await migrationPrisma.shopifyOrderAgreementSaleFact.findFirstOrThrow({
      where: { shopId: shopBId },
      select: { id: true },
    });

    const agreements: Array<{ shopId: string }> = await dbA.shopifyOrderAgreementFact.findMany({
      select: { shopId: true },
    });
    expect(agreements.length).toBe(11);
    expect(agreements.every((row) => row.shopId === shopAId)).toBe(true);
    // Shop A's own two sale facts on this GID (one absent); shop B's is unseen.
    expect(
      await dbA.shopifyOrderAgreementSaleFact.count({
        where: { shopifyOrderGid: "gid://shopify/Order/1" },
      }),
    ).toBe(2);
    expect(
      await dbA.shopifyOrderAgreementFact.findUnique({ where: { id: foreignAgreement.id } }),
    ).toBeNull();
    expect(
      await dbA.shopifyOrderAgreementSaleFact.findFirst({ where: { id: foreignSale.id } }),
    ).toBeNull();
    expect(await dbB.shopifyOrderAgreementSaleFact.count()).toBe(1);
    expect(await dbA.shopifyOrderRefundLineFact.count()).toBe(0);
  });

  it("fails closed without a shop time zone", async () => {
    await expect(
      loadSalesHistory(dbA, {
        startLocalDate: "2026-09-15",
        endLocalDate: "2026-11-09",
        timeZone: null,
        reportCurrency: "USD",
      }),
    ).rejects.toBeInstanceOf(AnalyticsPrerequisiteError);
  });

  it("loads current catalog variants with product and cost attributes", async () => {
    const variants = await loadCatalogVariants(dbA, { timeZone: TZ });
    expect(variants.map((v) => v.variantGid)).toEqual([VARIANT_OLD, VARIANT_MID, VARIANT_NEW]);
    expect(variants[0]).toMatchObject({
      productTitle: "Trail Shoe",
      variantTitle: "Size 9",
      vendor: "Northwind",
      sku: "TS-9",
      createdLocalDate: "2025-01-10",
      tracked: true,
      unitCostAccess: "PRESENT",
      shopifyUpdatedAt: null,
    });
    expect(variants[0].unitCost?.toFixed(2)).toBe("48.50");
    const subset = await loadCatalogVariants(dbA, {
      timeZone: TZ,
      variantGids: [VARIANT_NEW, VARIANT_GONE],
    });
    expect(subset.map((v) => v.variantGid)).toEqual([VARIANT_NEW]);
  });

  it("classifies the catalog with Stocky-parity ABC/U", async () => {
    const run = await loadAbcParityRun(dbA, {
      timeZone: TZ,
      currencyCode: "USD",
      installedAt: new Date("2026-08-01T00:00:00Z"),
      asOfLocalDate: "2026-11-09",
    });
    expect(run.windowStartLocalDate).toBe("2026-09-15");
    const byVariant = new Map(run.rows.map((row) => [row.variantGid, row]));
    expect(byVariant.get(VARIANT_OLD)).toMatchObject({ abcClass: "A", rank: 1 });
    // 500 of 700 precedes it (71%), so the variant crossing 80% stays in A.
    expect(byVariant.get(VARIANT_MID)).toMatchObject({ abcClass: "A", rank: 2 });
    expect(byVariant.get(VARIANT_NEW)).toMatchObject({
      abcClass: "U",
      unclassifiedReason: "variant_too_new",
    });
    expect(byVariant.has(VARIANT_GONE)).toBe(false);
    expect(run.revenueOutsideCatalog.toFixed(2)).toBe("9.00");
    expect(run.classifiedRevenue.toFixed(2)).toBe("700.00");
  });

  it("requires a shop currency for ABC", async () => {
    await expect(
      loadAbcParityRun(dbA, {
        timeZone: TZ,
        currencyCode: null,
        installedAt: null,
        asOfLocalDate: "2026-11-09",
      }),
    ).rejects.toBeInstanceOf(AnalyticsPrerequisiteError);
  });

  describe("reports", () => {
    const NOW = new Date("2026-11-10T17:00:00Z");
    const RANGE = "range=custom&start=2026-09-15&end=2026-11-09";

    // Created directly in its final state: job states only move forward.
    async function seedOrderSync(state: "RUNNING" | "SUCCEEDED") {
      const at = new Date("2026-08-01T01:00:00Z");
      await migrationPrisma.durableJob.create({
        data: {
          shopId: shopAId,
          jobType: "order-facts-sync",
          source: "order_facts_sync",
          queueName: "cron",
          payloadSchemaVersion: "order-facts-sync-v1",
          sanitizedPayload: {},
          payloadDigest: "test-digest",
          idempotencyKey: `order-facts-sync:${shopAId}:${state}`,
          correlationId: `corr-${shopAId}-${state}`,
          authorityVersion: "v1",
          state,
          createdAt: at,
          startedAt: at,
          completedAt: state === "SUCCEEDED" ? at : null,
        },
      });
    }

    beforeAll(async () => {
      await seedOrderSync("SUCCEEDED");
    });

    const contextFor = (shopId: string, domain: string, db: TenantDb) =>
      loadReportContext({
        tenant: issueTenantAuthority({
          shopId,
          myshopifyDomain: domain,
          source: "verified_admin_request",
        }),
        db,
        now: NOW,
      });

    async function page(id: string, query = "") {
      const report = findReport(id);
      if (!report) throw new Error(`No report ${id}`);
      return report.page(await contextFor(shopAId, SHOP_A_DOMAIN, dbA), new URLSearchParams(query));
    }

    function table(result: Awaited<ReturnType<typeof page>>) {
      const keys = result.columns.map((column) => column.key);
      return result.table.rows.map((row) =>
        Object.fromEntries(row.cells.map((cell, index) => [keys[index], cell])),
      );
    }

    const tiles = (result: Awaited<ReturnType<typeof page>>) =>
      Object.fromEntries(result.table.tiles.map((tile) => [tile.label, tile.value]));

    it("warns on sales reports, and only on those, until the order history is in", async () => {
      const heading = (result: Awaited<ReturnType<typeof page>>) =>
        result.notices.map((notice) => notice.heading);
      try {
        await migrationPrisma.durableJob.deleteMany({ where: { shopId: shopAId } });
        expect(heading(await page("best-sellers", RANGE))).toContain(
          "Your order history has not been imported",
        );
        expect(heading(await page("stock-on-hand"))).not.toContain(
          "Your order history has not been imported",
        );

        await seedOrderSync("RUNNING");
        expect(heading(await page("best-sellers", RANGE))).toContain(
          "Your order history is still being imported",
        );
      } finally {
        await migrationPrisma.durableJob.deleteMany({ where: { shopId: shopAId } });
        await seedOrderSync("SUCCEEDED");
      }
      expect(heading(await page("best-sellers", RANGE))).toEqual([]);
    });

    it("still shows a sales report when the order history status cannot be read", async () => {
      const report = findReport("best-sellers");
      const context = await contextFor(shopAId, SHOP_A_DOMAIN, dbA);
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      try {
        const result = await report?.page(
          {
            ...context,
            orderHistory: async () => {
              throw new Error("control plane unavailable");
            },
          },
          new URLSearchParams(RANGE),
        );
        expect(result?.table.rows.length).toBeGreaterThan(0);
        expect(result?.notices.map((notice) => notice.heading)).toEqual([]);
        expect(warn).toHaveBeenCalled();
      } finally {
        warn.mockRestore();
      }
    });

    it("resolves the shop's calendar and currency, and refuses to guess them", async () => {
      expect(await contextFor(shopAId, SHOP_A_DOMAIN, dbA)).toMatchObject({
        timeZone: TZ,
        currencyCode: "USD",
        today: "2026-11-10",
      });
      // Shop B has no time zone or currency recorded yet.
      await expect(contextFor(shopBId, SHOP_B_DOMAIN, dbB)).rejects.toBeInstanceOf(
        AnalyticsPrerequisiteError,
      );
    });

    it("reports sales by variant, naming a deleted variant from its order line", async () => {
      const result = await page("sales-by-variant", `${RANGE}&sort=revenue&dir=desc`);
      const rows = table(result);

      expect(rows.map((row) => [row.variant, row.netUnits, row.revenue])).toEqual([
        ["Size 9", "5", "$500.00"],
        ["Size 10", "4", "$200.00"],
        ["Size 11", "2", "$120.00"],
        ["—", "1", "$9.00"],
      ]);
      expect(rows[1]).toMatchObject({ orderedUnits: "3", addedUnits: "2", returnedUnits: "1" });
      expect(rows[3]).toMatchObject({ product: "Trail Shoe", sku: "—" });
      expect(tiles(result)).toMatchObject({ "Net revenue": "$829.00", "Net units": "12" });
      expect(result.freshness).toBe(
        "Includes Shopify changes up to Oct 5, 2026, 11:00 AM EDT.",
      );
      expect(result.notices).toEqual([]);
    });

    it("totals a day and an order the same way as the variant report", async () => {
      const statistics = await page("sales-statistics", RANGE);
      expect(tiles(statistics)).toMatchObject({
        "Net revenue": "$829.00",
        Orders: "5",
        "Net units": "12",
      });
      const orders = await page("orders", RANGE);
      expect(tiles(orders)).toMatchObject({ Orders: "6", "Net product revenue": "$829.00" });
      const items = await page("sale-items", `${RANGE}&type=Refunded`);
      expect(table(items).map((row) => [row.order, row.units, row.revenue])).toEqual([
        ["#3", "-1", "-$50.00"],
      ]);
    });

    it("grades the catalog in the ABC report", async () => {
      const result = await page("abc-analysis");
      expect(table(result).map((row) => [row.variant, row.grade, row.rank])).toEqual([
        ["Size 9", "A", "1"],
        ["Size 10", "A", "2"],
        ["Size 11", "U", "—"],
      ]);
      expect(tiles(result)["Grade A"]).toBe("2 variants");
      expect(result.notices.map((notice) => notice.heading)).toEqual([
        "Some revenue came from variants that no longer exist",
      ]);
    });

    it("values stock on hand from this shop's levels only", async () => {
      const result = await page("stock-on-hand", "sort=onHand&dir=desc");
      expect(
        table(result).map((row) => [row.variant, row.location, row.onHand, row.costValue]),
      ).toEqual([
        ["Size 9", "Main warehouse", "10", "$485.00"],
        ["Size 11", "Downtown store", "3", "$145.50"],
        ["Size 9", "Downtown store", "2", "$97.00"],
      ]);
      expect(tiles(result)).toEqual({
        "Units on hand": "15",
        "Cost value": "$727.50",
        "Retail value": "$1,800.00",
        Variants: "2",
      });
      expect((await page("stock-on-hand", "stock=all")).table.totalRows).toBe(4);
    });

    it("ignores test, cancelled and deleted orders when dating the last order", async () => {
      const lastOrdered = await loadLastOrderedAt(dbA, [VARIANT_OLD, VARIANT_MID, VARIANT_NEW]);
      // Orders 7, 8 and 9 put Size 9 on an order on 10-05; none of them counts.
      expect(lastOrdered.get(VARIANT_OLD)).toEqual(new Date("2026-09-20T04:30:00Z"));
      expect(lastOrdered.get(VARIANT_MID)).toEqual(new Date("2026-10-01T15:00:00Z"));
      expect((await loadLastOrderedAt(dbB, [VARIANT_OLD])).get(VARIANT_OLD)).toEqual(
        new Date("2026-09-25T15:00:00Z"),
      );
    });

    it("lists dead stock by the chosen period", async () => {
      const result = await page("dead-stock", "days=30");
      // Size 11 was created on 10-20, inside the 30 days, and is left out.
      expect(
        table(result).map((row) => [row.variant, row.onHand, row.lastOrderedDate, row.costValue]),
      ).toEqual([["Size 9", "12", "2026-09-20", "$582.00"]]);
      expect((await page("dead-stock", "days=60")).table.totalRows).toBe(0);
    });

    it("lists overstock by days of cover at the pace of the range", async () => {
      // Size 9: 5 net units in the 56 days to 9 Nov is 5/56 a day; 12 on hand is 134.4 days.
      const result = await page("overstock", `${RANGE}&cover=120`);
      expect(
        table(result).map((row) => [row.variant, row.onHand, row.daysOfCover, row.excessUnits, row.excessAtCost]),
      ).toEqual([["Size 9", "12", "134.4", "1", "$48.50"]]);
      expect((await page("overstock", `${RANGE}&cover=365`)).table.totalRows).toBe(0);
    });

    describe("with Size 10 listed as a bundle of two Size 9", () => {
      beforeAll(async () => {
        await migrationPrisma.bomComponent.create({
          data: {
            shop: SHOP_A_DOMAIN,
            shopId: shopAId,
            bundleVariantId: VARIANT_MID,
            componentVariantId: VARIANT_OLD,
            quantity: 2,
          },
        });
      });
      afterAll(async () => {
        await migrationPrisma.bomComponent.deleteMany({ where: { shopId: shopAId } });
      });

      it("dates the part by the bundle's order, in the shop that lists it only", async () => {
        expect(await loadLastOrderedWithBundles(dbA, [VARIANT_OLD])).toEqual(
          new Map([[VARIANT_OLD, new Date("2026-10-01T15:00:00Z")]]),
        );
        expect((await loadLastOrderedWithBundles(dbB, [VARIANT_OLD])).get(VARIANT_OLD)).toEqual(
          new Date("2026-09-25T15:00:00Z"),
        );
        expect(table(await page("dead-stock", "days=30")).map((row) => row.lastOrderedDate)).toEqual([
          "2026-10-01",
        ]);
      });

      it("adds the bundle's units to the part, and to no total", async () => {
        const sold = async () => {
          const result = await page("sell-through", RANGE);
          return {
            rows: Object.fromEntries(table(result).map((row) => [row.variant, row.netUnits])),
            total: tiles(result)["Net units sold"],
          };
        };
        const listed = await sold();
        const bundles = Number(listed.rows["Size 10"]);
        expect(bundles).toBeGreaterThan(0);
        expect(listed.rows["Size 9"]).toBe(String(5 + 2 * bundles));
        const units = Object.entries(listed.rows).map(([, value]) => Number(value));
        expect(Number(listed.total)).toBe(units.reduce((a, b) => a + b, 0) - 2 * bundles);
        // At the faster pace 12 units are no longer more than 120 days of cover.
        expect((await page("overstock", `${RANGE}&cover=120`)).table.totalRows).toBe(0);
      });
    });

    it("rolls sales up by vendor", async () => {
      const result = await page("sales-by-vendor", `${RANGE}&sort=revenue&dir=desc`);
      // The same $829.00 and 12 units as the Sales by variant report for this range.
      expect(table(result).map((row) => [row.vendor, row.netUnits, row.revenue])).toEqual([
        ["Northwind", "11", "$820.00"],
        ["No vendor", "1", "$9.00"],
      ]);
      expect(tiles(result)).toMatchObject({ "Net revenue": "$829.00", "Net units": "12", Vendors: "2" });
    });

    it("exports the same rows as CSV", async () => {
      const report = findReport("sales-by-variant");
      const result = await report?.export(
        await contextFor(shopAId, SHOP_A_DOMAIN, dbA),
        new URLSearchParams(`${RANGE}&sort=revenue&dir=desc&q=size 9`),
      );
      expect(toCsv(result?.headers ?? [], result?.rows ?? [])).toBe(
        "Product,Variant,SKU,Vendor,Ordered,Added,Returned,Net units,Net revenue (USD)," +
          "Average price (USD),Orders,First sold,Last sold\r\n" +
          "Trail Shoe,Size 9,TS-9,Northwind,5,0,0,5,500.00,100.00,2,2026-09-19,2026-09-20\r\n",
      );
    });

    it("estimates gross profit from today's Shopify cost", async () => {
      const result = await page("gross-profit", `${RANGE}&q=size 9`);

      // 5 units at $100.00 against a $48.50 cost per item.
      expect(table(result)[0]).toMatchObject({
        netUnits: "5",
        revenue: "$500.00",
        unitCost: "$48.50",
        cost: "$242.50",
        profit: "$257.50",
        margin: "51.50%",
      });
    });

    describe("stock documents", () => {
      const documentRange = localRangeToUtc("2026-09-15", "2026-11-09", TZ);

      async function seedDocuments(
        shopId: string,
        domain: string,
        units: { transfer: number; counted: number; adjusted: number },
      ) {
        await migrationPrisma.transferOrder.create({
          data: {
            shop: domain,
            shopId,
            sourceLocationId: LOCATION_MAIN,
            destinationLocationId: LOCATION_STORE,
            status: "RECEIVED",
            createdAt: new Date("2026-10-10T15:00:00Z"),
            shippedAt: new Date("2026-10-11T15:00:00Z"),
            receivedAt: new Date("2026-10-12T15:00:00Z"),
            lineItems: {
              create: {
                shopId,
                shopifyVariantId: VARIANT_OLD,
                quantity: units.transfer + 1,
                pickedQty: units.transfer,
                receivedQty: units.transfer,
              },
            },
          },
        });
        await migrationPrisma.stocktake.create({
          data: {
            shop: domain,
            shopId,
            locationId: LOCATION_MAIN,
            status: "COMPLETED",
            name: "October count",
            completedAt: new Date("2026-10-20T15:00:00Z"),
            lineItems: {
              create: [
                { shopId, shopifyVariantId: VARIANT_OLD, expectedQty: 10, countedQty: units.counted },
                { shopId, shopifyVariantId: VARIANT_MID, expectedQty: 0, countedQty: 0 },
                { shopId, shopifyVariantId: VARIANT_NEW, expectedQty: 3, countedQty: null },
              ],
            },
          },
        });
        const operation = await migrationPrisma.inventoryOperation.create({
          data: {
            shopId,
            idempotencyKey: "adjustment-1",
            payloadDigest: "0".repeat(64),
            kind: "ADJUSTMENT",
            writeCapability: "adjustmentWrites",
            sourceType: "Adjustment",
            sourceId: "adjustment-1",
            reason: "shrinkage",
            quantityName: "available",
            actorDisplayName: "Dana Rivera",
            actorChannel: "ADMIN",
            status: "PARTIALLY_APPLIED",
            lineCount: 2,
            appliedLineCount: 1,
            failedLineCount: 1,
            completedAt: new Date("2026-10-21T15:00:05Z"),
            createdAt: new Date("2026-10-21T15:00:00Z"),
          },
        });
        const line = {
          shopId,
          operationId: operation.id,
          locationGid: LOCATION_MAIN,
        };
        await migrationPrisma.inventoryOperationLine.createMany({
          data: [
            {
              ...line,
              lineNumber: 1,
              inventoryItemGid: "gid://shopify/InventoryItem/9101",
              variantGid: VARIANT_OLD,
              delta: -units.adjusted,
              status: "APPLIED",
              appliedAt: new Date("2026-10-21T15:00:05Z"),
              quantityAfterChange: 8,
            },
            // Shopify refused this line, so it never changed any stock.
            {
              ...line,
              lineNumber: 2,
              inventoryItemGid: "gid://shopify/InventoryItem/9102",
              variantGid: VARIANT_MID,
              delta: -50,
              status: "FAILED",
              errorCode: "INVALID_QUANTITY",
            },
          ],
        });
      }

      beforeAll(async () => {
        await seedDocuments(shopAId, SHOP_A_DOMAIN, { transfer: 4, counted: 8, adjusted: 2 });
        await seedDocuments(shopBId, SHOP_B_DOMAIN, { transfer: 700, counted: 800, adjusted: 900 });
        // Outside the range, and a count that is still open.
        await migrationPrisma.transferOrder.create({
          data: {
            shop: SHOP_A_DOMAIN,
            shopId: shopAId,
            sourceLocationId: LOCATION_MAIN,
            destinationLocationId: LOCATION_STORE,
            status: "IN_TRANSIT",
            createdAt: new Date("2026-08-01T15:00:00Z"),
            lineItems: {
              create: { shopId: shopAId, shopifyVariantId: VARIANT_OLD, quantity: 60 },
            },
          },
        });
        await migrationPrisma.stocktake.create({
          data: {
            shop: SHOP_A_DOMAIN,
            shopId: shopAId,
            locationId: LOCATION_STORE,
            status: "IN_PROGRESS",
            name: "Open count",
            lineItems: {
              create: {
                shopId: shopAId,
                shopifyVariantId: VARIANT_OLD,
                expectedQty: 2,
                countedQty: 70,
              },
            },
          },
        });
        // Stock sold during this count: Shopify showed 8 when the movement was found.
        await migrationPrisma.stocktake.create({
          data: {
            shop: SHOP_A_DOMAIN,
            shopId: shopAId,
            locationId: LOCATION_MAIN,
            status: "COMPLETED",
            name: "Busy count",
            completedAt: new Date("2026-06-10T15:00:00Z"),
            lineItems: {
              create: [
                { shopId: shopAId, shopifyVariantId: VARIANT_OLD, expectedQty: 10, movementBaselineQty: 8, movementReviewedAt: new Date("2026-06-10T14:00:00Z"), countedQty: 8 },
                {
                  shopId: shopAId,
                  shopifyVariantId: VARIANT_MID,
                  expectedQty: 10,
                  movementBaselineQty: 8,
                  movementReviewedAt: new Date("2026-06-10T14:00:00Z"),
                  countedQty: 7,
                  unitCostAmount: "3.00",
                  unitCostCurrencyCode: "USD",
                },
              ],
            },
          },
        });
      });

      it("lists the transfers created in the range", async () => {
        const result = await page("transfers", RANGE);

        expect(table(result)).toEqual([
          expect.objectContaining({
            created: "2026-10-10",
            from: "Main warehouse",
            to: "Downtown store",
            status: "Received",
            variant: "Size 9",
            requested: "5",
            shipped: "4",
            received: "4",
            inTransit: "0",
            receivedDate: "2026-10-12",
          }),
        ]);
        expect(tiles(result)).toMatchObject({ Transfers: "1", "Units received": "4" });
      });

      it("reports completed stocktakes and leaves uncounted lines out", async () => {
        const result = await page("stocktake-variances", RANGE);

        expect(table(result)).toEqual([
          expect.objectContaining({
            completed: "2026-10-20",
            stocktake: "October count",
            location: "Main warehouse",
            variant: "Size 9",
            expected: "10",
            counted: "8",
            variance: "-2",
            varianceValue: "-$97.00",
          }),
        ]);
        expect(result.notices.map((notice) => notice.heading)).toEqual([
          "1 line was never counted",
        ]);
        expect((await page("stocktake-variances", `${RANGE}&view=all`)).table.totalRows).toBe(2);
      });

      it("summarises each completed stocktake's count accuracy from the same lines", async () => {
        const result = await page("count-accuracy", RANGE);

        expect(table(result)).toEqual([
          expect.objectContaining({
            completed: "2026-10-20",
            stocktake: "October count",
            location: "Main warehouse",
            counted: "2",
            exact: "1",
            accuracy: "50.00%",
            unitsShort: "2",
            valueShort: "$97.00",
          }),
        ]);
        expect(result.notices.map((notice) => notice.heading)).toEqual([
          "1 line was never counted",
        ]);
      });

      it("measures a count taken after stock moved from the quantity Shopify showed", async () => {
        const june = "range=custom&start=2026-06-01&end=2026-06-30";

        const variances = await page("stocktake-variances", june);
        expect(table(variances)).toEqual([
          expect.objectContaining({ stocktake: "Busy count", expected: "8", counted: "7", variance: "-1" }),
        ]);

        const accuracy = await page("count-accuracy", june);
        expect(table(accuracy)).toEqual([
          expect.objectContaining({
            stocktake: "Busy count",
            counted: "2",
            exact: "1",
            accuracy: "50.00%",
            unitsShort: "1",
            // The cost saved when the count was completed.
            valueShort: "$3.00",
          }),
        ]);
      });

      it("lists only the inventory changes Shopify accepted", async () => {
        const result = await page("inventory-adjustments", RANGE);

        expect(table(result)).toEqual([
          expect.objectContaining({
            date: "2026-10-21",
            type: "Adjustment",
            reason: "Theft or loss",
            location: "Main warehouse",
            variant: "Size 9",
            quantity: "Available",
            change: "-2",
            after: "8",
            value: "-$97.00",
            madeBy: "Dana Rivera",
          }),
        ]);
      });

      it("keeps each shop's documents to itself", async () => {
        const transfers = await loadTransferLines(dbB, documentRange);
        const stocktakes = await loadCompletedStocktakeLines(dbB, documentRange);
        const changes = await loadAppliedInventoryChanges(dbB, documentRange);

        expect(transfers.map((line) => line.pickedQty)).toEqual([700]);
        expect(stocktakes.map((line) => line.countedQty).sort()).toEqual([0, 800, null]);
        expect(changes.map((change) => change.delta)).toEqual([-900]);
      });
    });

    describe("purchase orders", () => {
      const poRange = localRangeToUtc("2026-09-15", "2026-11-09", TZ);

      async function seedOrder(
        shopId: string,
        domain: string,
        input: { poNumber: string; createdAt: string; qty: number },
      ) {
        const supplier = await migrationPrisma.supplier.create({
          data: { shop: domain, shopId, name: `Supplier ${input.poNumber}` },
        });
        await migrationPrisma.purchaseOrder.create({
          data: {
            shop: domain,
            shopId,
            supplierId: supplier.id,
            locationId: LOCATION_MAIN,
            poNumber: input.poNumber,
            status: "ORDERED",
            createdAt: new Date(input.createdAt),
            lineItems: {
              create: {
                shopId,
                shopifyVariantId: VARIANT_OLD,
                orderedQty: input.qty,
                receivedQty: 1,
                unitCost: "5.00",
              },
            },
          },
        });
      }

      beforeAll(async () => {
        await seedOrder(shopAId, SHOP_A_DOMAIN, {
          poNumber: "PO-A-IN",
          createdAt: "2026-10-05T15:00:00Z",
          qty: 10,
        });
        await seedOrder(shopAId, SHOP_A_DOMAIN, {
          poNumber: "PO-A-OUT",
          createdAt: "2026-08-01T15:00:00Z",
          qty: 10,
        });
        await seedOrder(shopBId, SHOP_B_DOMAIN, {
          poNumber: "PO-B-IN",
          createdAt: "2026-10-06T15:00:00Z",
          qty: 77,
        });
      });

      it("lists the orders created in the range with the app's own totals", async () => {
        const orders = await loadPurchaseOrders(dbA, poRange);

        expect(orders.map((order) => order.poNumber)).toEqual(["PO-A-IN"]);
        expect(orders[0]).toMatchObject({
          orderedUnits: 10,
          receivedUnits: 1,
          remainingUnits: 9,
        });
        expect(orders[0]!.merchandiseAmount.toFixed(2)).toBe("50.00");
      });

      it("keeps each shop's purchase orders to itself", async () => {
        const orders = await loadPurchaseOrders(dbB, poRange);

        expect(orders.map((order) => order.poNumber)).toEqual(["PO-B-IN"]);
        expect(orders[0]!.orderedUnits).toBe(77);
      });
    });

    describe("delivery lead times", () => {
      // Before every other fixture's receipt dates (the small-wins test counts all receipts after its window start).
      const leadRange = localRangeToUtc("2026-06-01", "2026-06-30", TZ);

      async function seedReceived(
        shopId: string,
        domain: string,
        input: {
          poNumber: string;
          status?: "RECEIVED" | "CLOSED" | "CANCELLED" | "PARTIAL";
          fullyReceivedAt: string | null;
          sentAt?: string | null;
          orderedAt?: string | null;
          expectedOn?: string | null;
          archived?: boolean;
        },
      ) {
        const supplier = await migrationPrisma.supplier.create({
          data: { shop: domain, shopId, name: `Supplier ${input.poNumber}` },
        });
        await migrationPrisma.purchaseOrder.create({
          data: {
            shop: domain,
            shopId,
            supplierId: supplier.id,
            locationId: LOCATION_MAIN,
            poNumber: input.poNumber,
            status: input.status ?? "RECEIVED",
            createdAt: new Date("2025-06-01T15:00:00Z"),
            sentAt: input.sentAt ? new Date(input.sentAt) : null,
            orderedAt: input.orderedAt ? new Date(input.orderedAt) : null,
            expectedOn: input.expectedOn ? new Date(`${input.expectedOn}T00:00:00Z`) : null,
            fullyReceivedAt: input.fullyReceivedAt ? new Date(input.fullyReceivedAt) : null,
            archivedAt: input.archived ? new Date("2026-06-20T00:00:00Z") : null,
          },
        });
      }

      beforeAll(async () => {
        const a = [shopAId, SHOP_A_DOMAIN] as const;
        await seedReceived(...a, {
          poNumber: "LT-SENT-FIRST",
          fullyReceivedAt: "2026-06-10T15:00:00Z",
          sentAt: "2026-06-02T15:00:00Z",
          orderedAt: "2026-06-04T15:00:00Z",
          expectedOn: "2026-06-09",
        });
        await seedReceived(...a, {
          poNumber: "LT-ORDERED-FIRST",
          fullyReceivedAt: "2026-06-11T15:00:00Z",
          sentAt: "2026-06-06T15:00:00Z",
          orderedAt: "2026-06-03T15:00:00Z",
        });
        await seedReceived(...a, {
          poNumber: "LT-UNPLACED",
          status: "CLOSED",
          fullyReceivedAt: "2026-06-12T15:00:00Z",
        });
        await seedReceived(...a, {
          poNumber: "LT-ARCHIVED",
          fullyReceivedAt: "2026-06-13T15:00:00Z",
          sentAt: "2026-06-12T15:00:00Z",
          archived: true,
        });
        await seedReceived(...a, {
          poNumber: "LT-CANCELLED",
          status: "CANCELLED",
          fullyReceivedAt: "2026-06-14T15:00:00Z",
          sentAt: "2026-06-12T15:00:00Z",
        });
        await seedReceived(...a, {
          poNumber: "LT-NOT-RECEIVED",
          status: "PARTIAL",
          fullyReceivedAt: null,
          sentAt: "2026-06-12T15:00:00Z",
        });
        await seedReceived(...a, {
          poNumber: "LT-BEFORE",
          fullyReceivedAt: "2026-05-31T12:00:00Z",
          sentAt: "2026-05-20T15:00:00Z",
        });
        await seedReceived(...a, {
          poNumber: "LT-AFTER",
          fullyReceivedAt: "2026-07-01T12:00:00Z",
          sentAt: "2026-06-20T15:00:00Z",
        });
        await seedReceived(shopBId, SHOP_B_DOMAIN, {
          poNumber: "LT-B",
          fullyReceivedAt: "2026-06-10T15:00:00Z",
          sentAt: "2026-06-01T15:00:00Z",
        });
      });

      it("lists orders fully received in the range, using the earlier of sent and ordered", async () => {
        const orders = await loadReceivedOrderTimes(dbA, leadRange);
        const byNumber = new Map(orders.map((order) => [order.poNumber, order]));

        expect([...byNumber.keys()].sort()).toEqual([
          "LT-ARCHIVED",
          "LT-ORDERED-FIRST",
          "LT-SENT-FIRST",
          "LT-UNPLACED",
        ]);
        expect(byNumber.get("LT-SENT-FIRST")?.placedAt?.toISOString()).toBe("2026-06-02T15:00:00.000Z");
        expect(byNumber.get("LT-ORDERED-FIRST")?.placedAt?.toISOString()).toBe("2026-06-03T15:00:00.000Z");
        expect(byNumber.get("LT-UNPLACED")?.placedAt).toBeNull();
        expect(byNumber.get("LT-SENT-FIRST")?.expectedOn?.toISOString()).toBe("2026-06-09T00:00:00.000Z");
        expect(byNumber.get("LT-SENT-FIRST")?.supplierName).toBe("Supplier LT-SENT-FIRST");
      });

      it("keeps each shop's orders to itself", async () => {
        const orders = await loadReceivedOrderTimes(dbB, leadRange);

        expect(orders.map((order) => order.poNumber)).toEqual(["LT-B"]);
      });
    });

    describe("overdue orders on Home", () => {
      const TODAY = "2026-11-09";

      async function seedDue(
        shopId: string,
        domain: string,
        input: {
          poNumber: string;
          status: "DRAFT" | "SENT" | "ORDERED" | "PARTIAL" | "RECEIVED" | "CANCELLED" | "CLOSED";
          expectedOn: string | null;
          archived?: boolean;
        },
      ) {
        const supplier = await migrationPrisma.supplier.create({
          data: { shop: domain, shopId, name: `Supplier ${input.poNumber}` },
        });
        await migrationPrisma.purchaseOrder.create({
          data: {
            shop: domain,
            shopId,
            supplierId: supplier.id,
            locationId: LOCATION_MAIN,
            poNumber: input.poNumber,
            status: input.status,
            expectedOn: input.expectedOn ? new Date(`${input.expectedOn}T00:00:00Z`) : null,
            archivedAt: input.archived ? new Date("2026-10-20T00:00:00Z") : null,
            createdAt: new Date("2026-10-01T15:00:00Z"),
          },
        });
      }

      beforeAll(async () => {
        const a = [shopAId, SHOP_A_DOMAIN] as const;
        await seedDue(...a, { poNumber: "OD-OLD", status: "ORDERED", expectedOn: "2026-11-01" });
        await seedDue(...a, { poNumber: "OD-MID", status: "PARTIAL", expectedOn: "2026-11-05" });
        await seedDue(...a, { poNumber: "OD-SENT", status: "SENT", expectedOn: "2026-11-08" });
        await seedDue(...a, { poNumber: "OD-TODAY", status: "ORDERED", expectedOn: TODAY });
        await seedDue(...a, { poNumber: "OD-LATER", status: "ORDERED", expectedOn: "2026-11-20" });
        await seedDue(...a, { poNumber: "OD-DRAFT", status: "DRAFT", expectedOn: "2026-10-01" });
        await seedDue(...a, { poNumber: "OD-RECEIVED", status: "RECEIVED", expectedOn: "2026-10-01" });
        await seedDue(...a, { poNumber: "OD-CANCELLED", status: "CANCELLED", expectedOn: "2026-10-01" });
        await seedDue(...a, { poNumber: "OD-CLOSED", status: "CLOSED", expectedOn: "2026-10-01" });
        await seedDue(...a, { poNumber: "OD-ARCHIVED", status: "ORDERED", expectedOn: "2026-10-01", archived: true });
        await seedDue(shopBId, SHOP_B_DOMAIN, { poNumber: "OD-B", status: "ORDERED", expectedOn: "2026-10-01" });
      });

      it("lists orders past their expected date, longest overdue first, with days late", async () => {
        const preview = await loadOverdueOrdersPreview(dbA, TODAY, 5);

        expect(preview.count).toBe(3);
        expect(preview.lines.map((line) => line.poNumber)).toEqual(["OD-OLD", "OD-MID", "OD-SENT"]);
        expect(preview.lines.map((line) => line.daysLate)).toEqual([8, 4, 1]);
        expect(preview.lines[0]).toMatchObject({
          supplierName: "Supplier OD-OLD",
          expectedOn: "2026-11-01",
        });
      });

      it("counts every overdue order but lists only as many as asked for", async () => {
        const preview = await loadOverdueOrdersPreview(dbA, TODAY, 2);

        expect(preview.count).toBe(3);
        expect(preview.lines.map((line) => line.poNumber)).toEqual(["OD-OLD", "OD-MID"]);
      });

      it("does not call an order expected today overdue, and does the day after", async () => {
        expect((await loadOverdueOrdersPreview(dbA, "2026-11-08", 5)).count).toBe(2);
        expect((await loadOverdueOrdersPreview(dbA, "2026-11-10", 5)).count).toBe(4);
      });

      it("agrees with the Overdue column of the purchase order reports", async () => {
        const orders = await loadPurchaseOrders(
          dbA,
          localRangeToUtc("2026-01-01", "2026-12-31", TZ),
        );
        const reportOverdue = orders
          .filter((order) => isOverdue(order, TODAY))
          .map((order) => order.poNumber)
          .sort();

        const preview = await loadOverdueOrdersPreview(dbA, TODAY, 50);

        expect(preview.lines.map((line) => line.poNumber).sort()).toEqual(reportOverdue);
        expect(preview.count).toBe(reportOverdue.length);
      });

      it("keeps each shop's overdue orders to itself", async () => {
        const preview = await loadOverdueOrdersPreview(dbB, TODAY, 5);

        expect(preview.lines.map((line) => line.poNumber)).toEqual(["OD-B"]);
        expect(preview.count).toBe(1);
      });
    });

    describe("small wins on Home", () => {
      const NOW = new Date("2027-01-15T12:00:00Z");
      const TODAY = "2027-01-15";
      const SINCE = new Date("2027-01-08T12:00:00Z");
      const V = (n: number) => `gid://shopify/ProductVariant/98${n}`;
      const LOC2 = "gid://shopify/Location/72";

      async function seedReceived(
        shopId: string,
        domain: string,
        input: {
          poNumber: string;
          status: "RECEIVED" | "PARTIAL";
          fullyReceivedAt: string | null;
          received: number[];
          archived?: boolean;
        },
      ) {
        const supplier = await migrationPrisma.supplier.create({
          data: { shop: domain, shopId, name: `Supplier ${input.poNumber}` },
        });
        await migrationPrisma.purchaseOrder.create({
          data: {
            shop: domain,
            shopId,
            supplierId: supplier.id,
            locationId: LOCATION_MAIN,
            poNumber: input.poNumber,
            status: input.status,
            fullyReceivedAt: input.fullyReceivedAt ? new Date(input.fullyReceivedAt) : null,
            archivedAt: input.archived ? new Date("2027-01-12T00:00:00Z") : null,
            createdAt: new Date("2025-06-01T15:00:00Z"),
            lineItems: {
              create: input.received.map((qty, index) => ({
                shopId,
                shopifyVariantId: V(index),
                orderedQty: qty,
                receivedQty: qty,
                unitCost: "1.00",
              })),
            },
          },
        });
      }

      async function seedStockDay(
        shopId: string,
        localDate: string,
        levels: Array<{ variant: string; location: string; available: number | null }>,
      ) {
        await migrationPrisma.dailyStockSnapshot.create({
          data: {
            shopId,
            localDate,
            timeZone: TZ,
            dayEndedAt: new Date(`${localDate}T12:00:00Z`),
            capturedAt: new Date(`${localDate}T14:00:00Z`),
            levelCount: levels.length,
          },
        });
        for (const level of levels) {
          await migrationPrisma.dailyStockLevel.create({
            data: {
              shopId,
              localDate,
              variantGid: level.variant,
              locationGid: level.location,
              availableQuantity: level.available,
              onHandQuantity: level.available,
              priceAmount: "10.00",
              priceCurrencyCode: "USD",
            },
          });
        }
      }

      beforeAll(async () => {
        const a = [shopAId, SHOP_A_DOMAIN] as const;
        await seedReceived(...a, { poNumber: "RC-NEW", status: "RECEIVED", fullyReceivedAt: "2027-01-14T10:00:00Z", received: [10, 5] });
        await seedReceived(...a, { poNumber: "RC-MID", status: "RECEIVED", fullyReceivedAt: "2027-01-10T10:00:00Z", received: [4] });
        await seedReceived(...a, { poNumber: "RC-EDGE", status: "RECEIVED", fullyReceivedAt: "2027-01-08T12:00:00Z", received: [2] });
        await seedReceived(...a, { poNumber: "RC-OLD", status: "RECEIVED", fullyReceivedAt: "2027-01-08T11:59:59Z", received: [2] });
        await seedReceived(...a, { poNumber: "RC-PARTIAL", status: "PARTIAL", fullyReceivedAt: null, received: [2] });
        await seedReceived(...a, { poNumber: "RC-ARCHIVED", status: "RECEIVED", fullyReceivedAt: "2027-01-13T10:00:00Z", received: [2], archived: true });
        await seedReceived(shopBId, SHOP_B_DOMAIN, { poNumber: "RC-B", status: "RECEIVED", fullyReceivedAt: "2027-01-13T10:00:00Z", received: [2] });

        // 15 Jan is not captured; 14 Jan is the latest day.
        await seedStockDay(shopAId, "2027-01-08", [
          { variant: V(1), location: LOCATION_MAIN, available: 0 },
          { variant: V(1), location: LOC2, available: 0 },
          { variant: V(2), location: LOCATION_MAIN, available: 0 },
          { variant: V(2), location: LOC2, available: 5 },
          { variant: V(3), location: LOCATION_MAIN, available: 0 },
          { variant: V(3), location: LOC2, available: null },
          { variant: V(4), location: LOCATION_MAIN, available: 0 },
          { variant: V(5), location: LOCATION_MAIN, available: 0 },
          { variant: V(5), location: LOC2, available: 0 },
          // Negative stock at one location does not offset positive at another.
          { variant: V(6), location: LOCATION_MAIN, available: -3 },
          { variant: V(6), location: LOC2, available: 3 },
          // Negative stock only: out of stock.
          { variant: V(7), location: LOCATION_MAIN, available: -2 },
          { variant: V(7), location: LOC2, available: 0 },
        ]);
        await seedStockDay(shopAId, "2027-01-12", [{ variant: V(4), location: LOCATION_MAIN, available: 7 }]);
        await seedStockDay(shopAId, "2027-01-14", [
          { variant: V(1), location: LOCATION_MAIN, available: 4 },
          { variant: V(2), location: LOCATION_MAIN, available: 0 },
          { variant: V(2), location: LOC2, available: 5 },
          { variant: V(3), location: LOCATION_MAIN, available: 9 },
          { variant: V(4), location: LOCATION_MAIN, available: 0 },
          { variant: V(5), location: LOC2, available: 3 },
          { variant: V(6), location: LOCATION_MAIN, available: 5 },
          { variant: V(7), location: LOC2, available: 6 },
        ]);
        await seedStockDay(shopAId, "2027-03-01", [{ variant: V(1), location: LOCATION_MAIN, available: 0 }]);
        await seedStockDay(shopBId, "2027-01-08", [{ variant: V(1), location: LOCATION_MAIN, available: 0 }]);
        await seedStockDay(shopBId, "2027-01-14", [{ variant: V(1), location: LOCATION_MAIN, available: 0 }]);
      });

      it("names orders received in full this week, newest first, with units", async () => {
        const wins = await loadReceivedOrders(dbA, SINCE, 5);

        expect(wins.count).toBe(3);
        expect(wins.lines.map((line) => line.poNumber)).toEqual(["RC-NEW", "RC-MID", "RC-EDGE"]);
        expect(wins.lines.map((line) => line.unitsReceived)).toEqual([15, 4, 2]);
        expect(wins.lines[0]?.supplierName).toBe("Supplier RC-NEW");
      });

      it("counts every received order but names only as many as asked for", async () => {
        const wins = await loadReceivedOrders(dbA, SINCE, 2);

        expect(wins.count).toBe(3);
        expect(wins.lines.map((line) => line.poNumber)).toEqual(["RC-NEW", "RC-MID"]);
      });

      it("keeps each shop's received orders to itself", async () => {
        const wins = await loadReceivedOrders(dbB, SINCE, 5);

        expect(wins.lines.map((line) => line.poNumber)).toEqual(["RC-B"]);
      });

      it("counts items at 0 a week ago and above 0 on the latest captured day", async () => {
        const back = await loadBackInStock(dbA, TODAY);

        // V1 (both locations 0, then 4), V5 (0 and 0, then 3) and V7 (negative
        // and 0, then 6). V2 had stock in one location, V3 had an unreported
        // location, V4 is still 0, V6 had +3 at one location against -3.
        expect(back).toEqual({ count: 3, from: "2027-01-08", to: "2027-01-14" });
      });

      it("says nothing when the day a week ago was not captured", async () => {
        expect(await loadBackInStock(dbA, "2027-02-01")).toBeNull();
      });

      it("says nothing when no day after it was captured", async () => {
        expect(await loadBackInStock(dbA, "2027-03-08")).toBeNull();
      });

      it("keeps each shop's stock to itself", async () => {
        expect(await loadBackInStock(dbB, TODAY)).toEqual({
          count: 0,
          from: "2027-01-08",
          to: "2027-01-14",
        });
      });

      it("scans the stock days once per pair of days, then remembers the count", async () => {
        // Stock levels are read in pages, each in a transaction of its own.
        let scans = 0;
        const counting = new Proxy(dbA, {
          get(target, property, receiver) {
            const value = Reflect.get(target, property, receiver) as unknown;
            if (property !== "$transaction" || typeof value !== "function") return value;
            return (...args: unknown[]) => {
              scans += 1;
              return (value as (...a: unknown[]) => unknown).apply(target, args);
            };
          },
        });
        forgetBackInStockForTests();

        const first = await loadBackInStock(counting, TODAY);
        const scansForFirst = scans;
        const second = await loadBackInStock(counting, TODAY);

        expect(first?.count).toBe(3);
        expect(scansForFirst).toBeGreaterThanOrEqual(2);
        expect(second).toEqual(first);
        expect(scans).toBe(scansForFirst);
        // Another shop with the same days is counted on its own.
        expect(await loadBackInStock(dbB, TODAY)).toMatchObject({ count: 0 });
        forgetBackInStockForTests();
      });

      it("loads both from one clock", async () => {
        const wins = await loadSmallWins(dbA, NOW, TODAY, 1);

        expect(wins.receivedOrders.count).toBe(3);
        expect(wins.receivedOrders.lines).toHaveLength(1);
        expect(wins.backInStock?.count).toBe(3);
      });
    });

    describe("activity summary on Home", () => {
      const SINCE = new Date("2027-01-01T00:00:00Z");
      const UNTIL = new Date("2027-01-31T00:00:00Z");
      let key = 0;

      async function seedActivityOrder(
        shopId: string,
        domain: string,
        input: {
          poNumber: string;
          status?: "DRAFT" | "SENT" | "ORDERED" | "CANCELLED" | "RECEIVED";
          sentAt: string | null;
          orderedAt?: string;
          receipts?: Array<{
            status: "POSTED" | "PARTIALLY_POSTED" | "PENDING";
            postedAt: string | null;
            reversedAt?: string;
          }>;
        },
      ) {
        const supplier = await migrationPrisma.supplier.create({
          data: { shop: domain, shopId, name: `Supplier ${input.poNumber}` },
        });
        const order = await migrationPrisma.purchaseOrder.create({
          data: {
            shop: domain,
            shopId,
            supplierId: supplier.id,
            locationId: LOCATION_MAIN,
            poNumber: input.poNumber,
            status: input.status ?? "SENT",
            sentAt: input.sentAt ? new Date(input.sentAt) : null,
            orderedAt: input.orderedAt ? new Date(input.orderedAt) : null,
            createdAt: new Date("2025-06-01T15:00:00Z"),
          },
        });
        let number = 0;
        for (const receipt of input.receipts ?? []) {
          number += 1;
          key += 1;
          await migrationPrisma.purchaseOrderReceipt.create({
            data: {
              shopId,
              purchaseOrderId: order.id,
              receiptNumber: number,
              idempotencyKey: `activity-${key}`,
              payloadDigest: "0".repeat(64),
              status: receipt.status,
              locationGid: LOCATION_MAIN,
              actorChannel: "WEB",
              postedAt: receipt.postedAt ? new Date(receipt.postedAt) : null,
              reversedAt: receipt.reversedAt ? new Date(receipt.reversedAt) : null,
            },
          });
        }
      }

      async function seedActivityCount(
        shopId: string,
        domain: string,
        input: { name: string; status: "COMPLETED" | "CANCELLED" | "IN_PROGRESS"; completedAt: string | null },
      ) {
        await migrationPrisma.stocktake.create({
          data: {
            shop: domain,
            shopId,
            locationId: LOCATION_MAIN,
            status: input.status,
            name: input.name,
            completedAt: input.completedAt ? new Date(input.completedAt) : null,
          },
        });
      }

      beforeAll(async () => {
        const a = [shopAId, SHOP_A_DOMAIN] as const;
        await seedActivityOrder(...a, { poNumber: "AC-SENT", sentAt: "2027-01-05T10:00:00Z" });
        await seedActivityOrder(...a, { poNumber: "AC-CANCELLED", status: "CANCELLED", sentAt: "2027-01-10T10:00:00Z" });
        await seedActivityOrder(...a, { poNumber: "AC-EDGE-START", sentAt: "2027-01-01T00:00:00Z" });
        await seedActivityOrder(...a, { poNumber: "AC-EDGE-END", sentAt: "2027-01-31T00:00:00Z" });
        await seedActivityOrder(...a, { poNumber: "AC-BEFORE", sentAt: "2026-12-31T23:59:59Z" });
        await seedActivityOrder(...a, { poNumber: "AC-AFTER", sentAt: "2027-01-31T00:00:01Z" });
        await seedActivityOrder(...a, {
          poNumber: "AC-RECEIPTS",
          status: "RECEIVED",
          sentAt: "2026-11-01T10:00:00Z",
          receipts: [
            { status: "POSTED", postedAt: "2027-01-06T10:00:00Z" },
            { status: "PARTIALLY_POSTED", postedAt: "2027-01-20T10:00:00Z" },
            { status: "POSTED", postedAt: "2027-01-07T10:00:00Z", reversedAt: "2027-01-08T10:00:00Z" },
            { status: "PENDING", postedAt: null },
            { status: "POSTED", postedAt: "2026-12-30T10:00:00Z" },
          ],
        });
        // Placed straight from Draft with "Mark as ordered": no sent time.
        await seedActivityOrder(...a, { poNumber: "AC-ORDERED", status: "ORDERED", sentAt: null, orderedAt: "2027-01-09T10:00:00Z" });
        // Sent before the window, then marked as ordered inside it: not placed again.
        await seedActivityOrder(...a, { poNumber: "AC-SENT-THEN-ORDERED", status: "ORDERED", sentAt: "2026-12-20T10:00:00Z", orderedAt: "2027-01-09T11:00:00Z" });
        // Sent and marked as ordered inside the window: once.
        await seedActivityOrder(...a, { poNumber: "AC-BOTH", status: "ORDERED", sentAt: "2027-01-11T10:00:00Z", orderedAt: "2027-01-12T10:00:00Z" });
        await seedActivityOrder(...a, { poNumber: "AC-DRAFT", status: "DRAFT", sentAt: null });
        await seedActivityCount(...a, { name: "Jan count", status: "COMPLETED", completedAt: "2027-01-12T10:00:00Z" });
        await seedActivityCount(...a, { name: "Late Jan count", status: "COMPLETED", completedAt: "2027-01-30T10:00:00Z" });
        await seedActivityCount(...a, { name: "Dec count", status: "COMPLETED", completedAt: "2026-12-30T10:00:00Z" });
        await seedActivityCount(...a, { name: "Cancelled count", status: "CANCELLED", completedAt: null });
        await seedActivityCount(...a, { name: "Open count", status: "IN_PROGRESS", completedAt: null });
        await seedActivityOrder(shopBId, SHOP_B_DOMAIN, { poNumber: "AC-B", sentAt: "2027-01-15T10:00:00Z" });
      });

      it("counts orders placed in the window, whatever became of them, edges included, each once", async () => {
        // AC-SENT, AC-CANCELLED, the two sent exactly at the window's ends,
        // AC-ORDERED (no sent time) and AC-BOTH (sent and ordered, once).
        expect((await loadActivitySummary(dbA, SINCE, UNTIL)).ordersPlaced).toBe(6);
      });

      it("counts receipts recorded in the window and not taken back", async () => {
        // The posted and the partly posted one; not the reversed, pending or old one.
        expect((await loadActivitySummary(dbA, SINCE, UNTIL)).receiptsPosted).toBe(2);
      });

      it("counts completed stock counts in the window only", async () => {
        expect((await loadActivitySummary(dbA, SINCE, UNTIL)).countsCompleted).toBe(2);
      });

      it("keeps each shop's activity to itself", async () => {
        expect(await loadActivitySummary(dbB, SINCE, UNTIL)).toEqual({
          ordersPlaced: 1,
          receiptsPosted: 0,
          countsCompleted: 0,
        });
      });

      it("is all zero for a window with nothing in it", async () => {
        expect(
          await loadActivitySummary(dbA, new Date("2030-01-01T00:00:00Z"), new Date("2030-01-31T00:00:00Z")),
        ).toEqual({ ordersPlaced: 0, receiptsPosted: 0, countsCompleted: 0 });
      });
    });

    describe("receipts", () => {
      const receiptRange = localRangeToUtc("2026-10-01", "2026-10-31", TZ);

      async function seedReceipt(
        shopId: string,
        domain: string,
        input: {
          poNumber: string;
          createdAt: string;
          ordered: number;
          accepted: number;
          rejected: number;
          rejectReason: string | null;
          status?: "POSTED" | "PENDING";
        },
      ) {
        const supplier = await migrationPrisma.supplier.create({
          data: { shop: domain, shopId, name: `Supplier ${input.poNumber}` },
        });
        const order = await migrationPrisma.purchaseOrder.create({
          data: {
            shop: domain,
            shopId,
            supplierId: supplier.id,
            locationId: LOCATION_MAIN,
            poNumber: input.poNumber,
            status: "PARTIAL",
            lineItems: {
              create: {
                shopId,
                shopifyVariantId: VARIANT_OLD,
                productTitle: "Saved title",
                orderedQty: input.ordered,
                cancelledQty: 2,
                receivedQty: input.accepted,
                unitCost: "5.00",
              },
            },
          },
          include: { lineItems: true },
        });
        const receipt = await migrationPrisma.purchaseOrderReceipt.create({
          data: {
            shopId,
            purchaseOrderId: order.id,
            receiptNumber: 1,
            idempotencyKey: `key-${input.poNumber}`,
            payloadDigest: "0".repeat(64),
            status: input.status ?? "POSTED",
            locationGid: LOCATION_MAIN,
            actorChannel: "POS",
            supplierReference: `SLIP-${input.poNumber}`,
            createdAt: new Date(input.createdAt),
            lines: {
              create: {
                shopId,
                lineItemId: order.lineItems[0]!.id,
                shopifyVariantId: VARIANT_OLD,
                inventoryItemGid: VARIANT_OLD.replace(
                  "ProductVariant",
                  "InventoryItem",
                ),
                acceptedQty: input.accepted,
                rejectedQty: input.rejected,
                rejectReason: input.rejectReason,
                postedQty: input.status === "PENDING" ? 0 : input.accepted,
                reversedQty: input.status === "PENDING" ? 0 : 1,
              },
            },
          },
        });
        return receipt;
      }

      beforeAll(async () => {
        await seedReceipt(shopAId, SHOP_A_DOMAIN, {
          poNumber: "PO-R-A",
          createdAt: "2026-10-05T15:00:00Z",
          ordered: 12,
          accepted: 6,
          rejected: 2,
          rejectReason: "Damaged",
        });
        await seedReceipt(shopAId, SHOP_A_DOMAIN, {
          poNumber: "PO-R-A-PENDING",
          createdAt: "2026-10-06T15:00:00Z",
          ordered: 5,
          accepted: 3,
          rejected: 0,
          rejectReason: null,
          status: "PENDING",
        });
        await seedReceipt(shopAId, SHOP_A_DOMAIN, {
          poNumber: "PO-R-A-OLD",
          createdAt: "2026-08-01T15:00:00Z",
          ordered: 5,
          accepted: 5,
          rejected: 0,
          rejectReason: null,
        });
        await seedReceipt(shopBId, SHOP_B_DOMAIN, {
          poNumber: "PO-R-B",
          createdAt: "2026-10-07T15:00:00Z",
          ordered: 99,
          accepted: 90,
          rejected: 9,
          rejectReason: "Wrong item",
        });
      });

      it("reads the receipt lines recorded in the range with their order, supplier and quantities", async () => {
        const lines = await loadReceiptLines(dbA, receiptRange);

        expect(lines.map((line) => line.poNumber).sort()).toEqual([
          "PO-R-A",
          "PO-R-A-PENDING",
        ]);
        const first = lines.find((line) => line.poNumber === "PO-R-A")!;
        expect(first).toMatchObject({
          receiptNumber: 1,
          status: "POSTED",
          supplierName: "Supplier PO-R-A",
          supplierReference: "SLIP-PO-R-A",
          actorChannel: "POS",
          productTitle: "Saved title",
          // 12 ordered, 2 cancelled.
          orderedQty: 10,
          acceptedQty: 6,
          rejectedQty: 2,
          rejectReason: "Damaged",
          // 6 confirmed, 1 taken back.
          countedQty: 5,
        });
        const pending = lines.find((line) => line.poNumber === "PO-R-A-PENDING")!;
        expect(pending).toMatchObject({ status: "PENDING", countedQty: 0 });
      });

      it("keeps each shop's receipts to itself", async () => {
        const lines = await loadReceiptLines(dbB, receiptRange);

        expect(lines.map((line) => line.poNumber)).toEqual(["PO-R-B"]);
        expect(lines[0]).toMatchObject({ acceptedQty: 90, rejectedQty: 9 });
      });

      it("shows the report with totals, the rejection and the unsettled-receipt warning", async () => {
        const result = await page(
          "receiving",
          "range=custom&start=2026-10-01&end=2026-10-31",
        );

        expect(tiles(result)).toMatchObject({
          Receipts: "2",
          "Units accepted": "9",
          "Units rejected": "2",
          "Lines with rejections": "1",
          // 2 refused out of 11 delivered.
          "Rejection rate": "18.18%",
        });
        expect(result.notices.map((notice) => notice.heading)).toEqual([
          "Some receipts are not settled in Shopify",
        ]);
        expect(
          table(result)
            .map((row) => row.po)
            .sort(),
        ).toEqual(["PO-R-A", "PO-R-A-PENDING"]);
      });

      it("shows nothing for a range with no receipts", async () => {
        const none = localRangeToUtc("2026-01-01", "2026-01-31", TZ);

        expect(await loadReceiptLines(dbA, none)).toEqual([]);
      });
    });

    describe("stock history", () => {
      const HIST = "range=custom&start=2026-11-04&end=2026-11-08";

      async function seedDay(
        shopId: string,
        localDate: string,
        levels: Array<{ onHand: number | null; location: string }>,
        variantGid = VARIANT_OLD,
      ) {
        // A full-copy day as the capture stores it, with the day's totals.
        const reported = levels.flatMap((level) =>
          level.onHand === null ? [] : [level.onHand],
        );
        await migrationPrisma.dailyStockSnapshot.create({
          data: {
            shopId,
            localDate,
            timeZone: TZ,
            dayEndedAt: new Date(`${localDate}T12:00:00Z`),
            capturedAt: new Date(`${localDate}T14:00:00Z`),
            levelCount: levels.length,
            rowCount: levels.length,
            onHandTotal:
              reported.length === 0
                ? null
                : BigInt(reported.reduce((sum, onHand) => sum + onHand, 0)),
            unreportedLevelCount: levels.length - reported.length,
          },
        });
        for (const level of levels) {
          await migrationPrisma.dailyStockLevel.create({
            data: {
              shopId,
              localDate,
              variantGid,
              locationGid: level.location,
              availableQuantity: level.onHand,
              onHandQuantity: level.onHand,
              unitCostAmount: "4.00",
              unitCostCurrencyCode: "USD",
              priceAmount: "10.00",
              priceCurrencyCode: "USD",
            },
          });
        }
      }

      beforeAll(async () => {
        // 5 Nov and 8 Nov are not captured for shop A.
        await seedDay(shopAId, "2026-11-04", [
          { onHand: 10, location: LOCATION_MAIN },
          { onHand: null, location: "gid://shopify/Location/72" },
        ]);
        await seedDay(shopAId, "2026-11-06", [
          { onHand: 7, location: LOCATION_MAIN },
        ]);
        await seedDay(shopAId, "2026-11-07", []);
        await seedDay(shopBId, "2026-11-06", [
          { onHand: 999, location: LOCATION_MAIN },
        ]);
        // Sales for the turns report: the opening day (already out of its closing
        // stock), a day inside the window, and a day after the last saved day.
        const a = { prisma: migrationPrisma, shopId: shopAId };
        await seedOrder(a, simple(7001, "2026-11-04T15:00:00Z", VARIANT_OLD, 3, "100.00"));
        await seedOrder(a, simple(7002, "2026-11-06T15:00:00Z", VARIANT_OLD, 2, "100.00"));
        await seedOrder(a, simple(7003, "2026-11-08T15:00:00Z", VARIANT_OLD, 4, "100.00"));
      });

      it("marks the days the app did not capture instead of showing zeros", async () => {
        const result = await page("stock-history", HIST);
        const byDate = Object.fromEntries(
          table(result).map((row) => [row.date, row]),
        );

        expect(Object.keys(byDate).sort()).toEqual([
          "2026-11-04",
          "2026-11-05",
          "2026-11-06",
          "2026-11-07",
          "2026-11-08",
        ]);
        expect(byDate["2026-11-04"]).toMatchObject({
          status: "Captured",
          onHand: "10",
          levelCount: "2",
          unreported: "1",
        });
        expect(byDate["2026-11-05"]).toMatchObject({
          status: "Not captured",
          onHand: "—",
        });
        expect(byDate["2026-11-06"]).toMatchObject({ onHand: "7" });
        // Saved with no tracked stock: really zero.
        expect(byDate["2026-11-07"]).toMatchObject({
          status: "Captured",
          onHand: "0",
        });
        expect(byDate["2026-11-08"]?.status).toBe("Not captured");
      });

      it("lists one past day with the cost and price saved that day", async () => {
        const result = await page("stock-on-date", "range=custom&start=2026-11-04&end=2026-11-06");

        expect(table(result)).toHaveLength(1);
        expect(table(result)[0]).toMatchObject({
          product: "Trail Shoe",
          variant: "Size 9",
          onHand: "7",
          unitCost: "$4.00",
          costValue: "$28.00",
          retailValue: "$70.00",
        });
        expect(tiles(result)["Units on hand"]).toBe("7");
      });

      it("shows no rows for a day that was not captured", async () => {
        const result = await page("stock-on-date", "range=custom&start=2026-11-04&end=2026-11-05");

        expect(table(result)).toEqual([]);
        expect(result.notices.map((n) => n.heading)).toContain(
          "Stock was not captured on 2026-11-05",
        );
      });

      it("keeps each shop's history to itself", async () => {
        const [snapshotsA, snapshotsB, totalsB] = await Promise.all([
          loadStockSnapshotDays(dbA, "2026-11-01", "2026-11-30"),
          loadStockSnapshotDays(dbB, "2026-11-01", "2026-11-30"),
          loadStockDayTotals(dbB, "2026-11-01", "2026-11-30"),
        ]);

        expect(snapshotsA.map((day) => day.localDate)).toEqual([
          "2026-11-04",
          "2026-11-06",
          "2026-11-07",
        ]);
        expect(snapshotsB.map((day) => day.localDate)).toEqual(["2026-11-06"]);
        expect(totalsB).toEqual([
          { localDate: "2026-11-06", onHand: 999, unreportedLevels: 0 },
        ]);
        expect(await loadFirstStockSnapshotDate(dbA)).toBe("2026-11-04");
      });

      it("measures inventory turns between the first and last saved day in the range", async () => {
        const result = await page("inventory-turns", HIST);

        const row = table(result).find((r) => r.product === "Trail Shoe");
        // 4 Nov closed with 10 units (one location reported nothing); 7 Nov was saved with no stock.
        expect(row).toMatchObject({ opening: "10", closing: "0", average: "5.0" });
        // Only the 6 Nov order: 4 Nov is the opening day and 8 Nov is after the last saved day.
        expect(row).toMatchObject({ sold: "2" });
        expect(result.notices.map((n) => n.heading)).toContain(
          "Measured over the saved days only",
        );
      });

      it("finds the days a variant had no stock at any location, per shop", async () => {
        const v = (n: number) => `gid://shopify/ProductVariant/${9100 + n}`;
        const loc = (n: number) => `gid://shopify/Location/${n}`;
        const days: Array<[string, Array<[number, number, number | null]>]> = [
          // [variant, location, available]
          ["2026-12-01", [[1, 71, 0], [1, 72, 5], [2, 71, 0], [2, 72, -1], [3, 71, 0], [3, 72, null]]],
          ["2026-12-02", [[1, 71, 0], [1, 72, 0], [2, 71, 0], [2, 72, 0]]],
        ];
        for (const [localDate, levels] of days) {
          await migrationPrisma.dailyStockSnapshot.create({
            data: {
              shopId: shopBId,
              localDate,
              timeZone: TZ,
              dayEndedAt: new Date(`${localDate}T12:00:00Z`),
              capturedAt: new Date(`${localDate}T14:00:00Z`),
              levelCount: levels.length,
            },
          });
          for (const [variant, location, available] of levels) {
            await migrationPrisma.dailyStockLevel.create({
              data: {
                shopId: shopBId,
                localDate,
                variantGid: v(variant),
                locationGid: loc(location),
                availableQuantity: available,
                onHandQuantity: available,
                unitCostAmount: "4.00",
                unitCostCurrencyCode: "USD",
                priceAmount: "10.00",
                priceCurrencyCode: "USD",
              },
            });
          }
        }

        const out = await loadOutOfStockDays(dbB, "2026-12-01", "2026-12-05");
        // v1: only 2 Dec (5 at one location on 1 Dec). v2: both days (a negative
        // does not offset). v3: an unreported location is unknown, not out.
        expect(out).toEqual([
          { variantGid: v(1), localDate: "2026-12-02" },
          { variantGid: v(2), localDate: "2026-12-01" },
          { variantGid: v(2), localDate: "2026-12-02" },
        ]);
        expect(await loadOutOfStockDays(dbA, "2026-12-01", "2026-12-05")).toEqual([]);
        // v3 had a row on 1 Dec only; v1 and v2 on both days. Shop A has none.
        const tracked = await loadTrackedDayCounts(dbB, "2026-12-01", "2026-12-05", [v(1), v(2), v(3)]);
        expect([...tracked]).toEqual(
          expect.arrayContaining([[v(1), 2], [v(2), 2], [v(3), 1]]),
        );
        expect((await loadTrackedDayCounts(dbA, "2026-12-01", "2026-12-05", [v(1)])).size).toBe(0);
      });

      it("runs the stockout days report: unknown and unreported days are not stockouts", async () => {
        // 4 Nov had an unreported location, 6 Nov had 7 units, 7 Nov tracked nothing.
        const result = await page("stockout-days", HIST);
        expect(table(result)).toEqual([]);
        expect(result.notices.map((n) => n.heading)).toContain(
          "Some days in the saved span were not captured",
        );
      });

      it("needs two saved days in the range for inventory turns", async () => {
        const result = await page("inventory-turns", "range=custom&start=2026-11-05&end=2026-11-06");

        expect(table(result)).toEqual([]);
        expect(result.notices.map((n) => n.heading)).toContain("Two saved days are needed");
      });
    });

    describe("low stock", () => {
      const SETTINGS = {
        params: { method: "LAST_X_DAYS", sampleDays: 30, suggestDays: 14 },
        scopeKey: "SHOP",
        incomingSource: "SHOPIFY_INCOMING",
        rounding: {
          applyMinimumOrderQuantity: false,
          roundUpToPackSize: false,
        },
        selection: { vendor: null, productType: null, supplierId: null },
      };

      async function seedWorksheet(
        shopId: string,
        generatedAt: string,
        lines: Array<{
          variantGid: string;
          title: string;
          status: "OUT_OF_STOCK" | "LOW" | "OK" | "UNKNOWN";
          unitsPerDay?: string | null;
          daysOfStock?: string | null;
        }>,
      ) {
        const worksheet = await migrationPrisma.replenishmentWorksheet.create({
          data: {
            shopId,
            method: "LAST_X_DAYS",
            scopeKey: "SHOP",
            settings: SETTINGS,
            asOfLocalDate: generatedAt.slice(0, 10),
            timeZone: TZ,
            generatedAt: new Date(generatedAt),
            lineCount: lines.length,
          },
        });
        await migrationPrisma.replenishmentWorksheetLine.createMany({
          data: lines.map((line) => ({
            shopId,
            worksheetId: worksheet.id,
            variantGid: line.variantGid,
            productGid: `gid://shopify/Product/${line.variantGid.split("/").pop()}`,
            productTitle: line.title,
            variantTitle: "Default Title",
            tracked: true,
            stockStatus: line.status,
            availableQuantity: line.status === "OUT_OF_STOCK" ? 0 : 3,
            unitsPerDay: "unitsPerDay" in line ? line.unitsPerDay : "2",
            daysOfStock: "daysOfStock" in line ? line.daysOfStock : null,
            priceAmount: "10",
            priceCurrencyCode: "USD",
            suggestedQuantity: 12,
            orderQuantity: 12,
            detail: {},
          })),
        });
      }

      beforeAll(async () => {
        await seedWorksheet(shopAId, "2026-11-01T15:00:00Z", [
          {
            variantGid: "gid://shopify/ProductVariant/1",
            title: "Stale",
            status: "LOW",
          },
        ]);
        await seedWorksheet(shopAId, "2026-11-09T15:00:00Z", [
          {
            variantGid: "gid://shopify/ProductVariant/2",
            title: "Gone",
            status: "OUT_OF_STOCK",
          },
          {
            variantGid: "gid://shopify/ProductVariant/3",
            title: "Running low",
            status: "LOW",
          },
          {
            variantGid: "gid://shopify/ProductVariant/4",
            title: "Fine",
            status: "OK",
          },
          {
            variantGid: "gid://shopify/ProductVariant/5",
            title: "Untracked",
            status: "UNKNOWN",
          },
        ]);
        await seedWorksheet(shopBId, "2026-11-09T16:00:00Z", [
          {
            variantGid: "gid://shopify/ProductVariant/6",
            title: "Other shop",
            status: "OUT_OF_STOCK",
          },
        ]);
      });

      it("reads the latest worksheet's low and out-of-stock lines only", async () => {
        const { worksheet, lines } = await loadLowStock(dbA);

        expect(worksheet).toMatchObject({ allLocations: true });
        expect(worksheet?.generatedAt.toISOString()).toBe(
          "2026-11-09T15:00:00.000Z",
        );
        expect(lines.map((line) => line.productTitle).sort()).toEqual([
          "Gone",
          "Running low",
        ]);
      });

      it("keeps each shop's worksheet to itself", async () => {
        const { lines } = await loadLowStock(dbB);

        expect(lines.map((line) => line.productTitle)).toEqual(["Other shop"]);
      });

      it("shows the report with the worksheet it came from", async () => {
        const result = await page("low-stock");

        expect(tiles(result)).toMatchObject({
          "Variants low or out": "2",
          "Out of stock": "1",
        });
        expect(result.notices.map((notice) => notice.heading)).toEqual([
          expect.stringMatching(/^From the worksheet generated Nov 9, 2026/),
        ]);
        expect(
          table(result)
            .map((row) => row.product)
            .sort(),
        ).toEqual(["Gone", "Running low"]);
      });

      describe("on Home", () => {
        beforeAll(async () => {
          // Shop B's newest worksheet: three out of stock, three low, one fine
          // and one well stocked for far longer than the overstock cover.
          await seedWorksheet(shopBId, "2026-11-10T09:00:00Z", [
            { variantGid: "gid://shopify/ProductVariant/11", title: "Slow seller", status: "OUT_OF_STOCK", unitsPerDay: "1" },
            { variantGid: "gid://shopify/ProductVariant/12", title: "Fast seller", status: "OUT_OF_STOCK", unitsPerDay: "9" },
            { variantGid: "gid://shopify/ProductVariant/13", title: "No rate", status: "OUT_OF_STOCK", unitsPerDay: null },
            { variantGid: "gid://shopify/ProductVariant/14", title: "Soon", status: "LOW", daysOfStock: "2.0" },
            { variantGid: "gid://shopify/ProductVariant/15", title: "Later", status: "LOW", daysOfStock: "30.0" },
            { variantGid: "gid://shopify/ProductVariant/16", title: "Days unknown", status: "LOW", daysOfStock: null },
            { variantGid: "gid://shopify/ProductVariant/17", title: "Fine", status: "OK" },
            { variantGid: "gid://shopify/ProductVariant/18", title: "Heavy", status: "OK", daysOfStock: "200.0" },
            { variantGid: "gid://shopify/ProductVariant/19", title: "Steady", status: "OK", daysOfStock: "30.0" },
          ]);
        });

        it("counts every low and out-of-stock variant but lists only the first few, out of stock first", async () => {
          const preview = await loadLowStockPreview(dbB, 4, 120);

          expect(preview.worksheet?.generatedAt.toISOString()).toBe(
            "2026-11-10T09:00:00.000Z",
          );
          expect(preview.outOfStockCount).toBe(3);
          expect(preview.lowCount).toBe(3);
          // "Fine" has no days of stock, so it is not selling (neither healthy
          // nor overstocked); "Steady" lasts 30 days; "Heavy" lasts 200 days,
          // past the 120-day cover.
          expect(preview.healthyCount).toBe(1);
          expect(preview.notSellingCount).toBe(1);
          expect(preview.overstockedCount).toBe(1);
          // Fastest sellers first; a variant with no selling rate sorts last.
          // Low ones follow, running out soonest first.
          expect(preview.lines.map((line) => line.productTitle)).toEqual([
            "Fast seller",
            "Slow seller",
            "No rate",
            "Soon",
          ]);
          expect(preview.lines.map((line) => line.status)).toEqual([
            "OUT_OF_STOCK",
            "OUT_OF_STOCK",
            "OUT_OF_STOCK",
            "LOW",
          ]);
          expect(preview.lines[3]?.daysOfStock?.toString()).toBe("2");
        });

        it("puts low variants with unknown days of stock after the known ones", async () => {
          const preview = await loadLowStockPreview(dbB, 10, 120);

          expect(preview.lines.map((line) => line.productTitle)).toEqual([
            "Fast seller",
            "Slow seller",
            "No rate",
            "Soon",
            "Later",
            "Days unknown",
          ]);
        });

        it("reads the shop's own newest worksheet only", async () => {
          const preview = await loadLowStockPreview(dbA, 5, 120);

          expect(preview.outOfStockCount).toBe(1);
          expect(preview.lowCount).toBe(1);
          expect(preview.lines.map((line) => line.productTitle)).toEqual([
            "Gone",
            "Running low",
          ]);
        });

        it("shows nothing when the shop has no worksheet", async () => {
          // Last test of the group: clear shop B's worksheets.
          await migrationPrisma.replenishmentWorksheetLine.deleteMany({
            where: { shopId: shopBId },
          });
          await migrationPrisma.replenishmentWorksheet.deleteMany({
            where: { shopId: shopBId },
          });

          const preview = await loadLowStockPreview(dbB, 5, 120);

          expect(preview).toEqual({
            worksheet: null,
            outOfStockCount: 0,
            lowCount: 0,
            healthyCount: 0,
            notSellingCount: 0,
            overstockedCount: 0,
            lines: [],
          });
        });
      });
    });
  });

  it("gives Smart Forecast one variant's daily demand from the shop's own history", async () => {
    const input = {
      variantGid: VARIANT_OLD,
      endLocalDate: "2026-10-05" as const,
      horizonDays: 14,
      averageDays: 28,
      timeZone: TZ,
      currencyCode: "USD",
      installedAt: null,
    };
    const history = await loadDemandHistory(dbA, input);
    // Starts at the earliest stored order, not before, so no day is a made-up zero.
    expect(history.startLocalDate).toBe("2026-09-01");
    expect(history.days).toHaveLength(35);
    expect(history.days[0]).toEqual({ date: "2026-09-01", units: 0, inStock: null });
    expect(history.days.at(-1)?.date).toBe("2026-10-05");
    const sold = history.days.filter((day) => day.units !== 0);
    // Test, cancelled and deleted orders on Oct 5 do not count.
    expect(sold).toEqual([
      { date: "2026-09-19", units: 1, inStock: null },
      { date: "2026-09-20", units: 4, inStock: null },
    ]);

    // Shop B sold 500 of the same variant; none of it reaches shop A, and
    // shop B's own history starts at its own order.
    const other = await loadDemandHistory(dbB, input);
    expect(other.startLocalDate).toBe("2026-09-25");
    expect(other.days.filter((day) => day.units !== 0)).toEqual([
      { date: "2026-09-25", units: 500, inStock: null },
    ]);

    // Before any stored order there is no history at all.
    expect(await loadDemandHistory(dbA, { ...input, endLocalDate: "2026-08-15" })).toEqual({
      days: [],
      startLocalDate: null,
    });
  });

  it("refuses to scan a history window with more orders than the caller allows", async () => {
    const input = {
      endLocalDate: "2026-10-05" as const,
      horizonDays: 14,
      averageDays: 28,
      timeZone: TZ,
      currencyCode: "USD",
      installedAt: null,
      variantGids: [VARIANT_OLD],
    };
    // Shop A has orders in the window: a cap of 1 is exceeded, a large one is not.
    await expect(loadDemandHistories(dbA, { ...input, maxOrders: 1 })).rejects.toBeInstanceOf(
      SalesHistoryTooLargeError,
    );
    const allowed = await loadDemandHistories(dbA, { ...input, maxOrders: 20_000 });
    expect(allowed.byVariant.get(VARIANT_OLD)?.length).toBeGreaterThan(0);
    // Only orders holding the requested variants count: VARIANT_NEW is on one
    // order, so a cap of 1 is not exceeded however many other orders there are.
    const narrow = await loadDemandHistories(dbA, {
      ...input,
      variantGids: [VARIANT_NEW],
      maxOrders: 1,
    });
    expect(narrow.byVariant.get(VARIANT_NEW)?.some((day) => day.units !== 0)).toBe(true);
  });

  it("gives Smart Forecast every row's daily demand from one read", async () => {
    const input = {
      endLocalDate: "2026-10-05" as const,
      horizonDays: 14,
      averageDays: 28,
      timeZone: TZ,
      currencyCode: "USD",
      installedAt: null,
    };
    const UNSOLD = "gid://shopify/ProductVariant/9500";
    const single = await loadDemandHistory(dbA, { ...input, variantGid: VARIANT_OLD });
    const many = await loadDemandHistories(dbA, {
      ...input,
      variantGids: [VARIANT_OLD, VARIANT_NEW, UNSOLD],
    });
    expect(many.startLocalDate).toBe(single.startLocalDate);
    // The same days for a variant whichever way it is read.
    expect(many.byVariant.get(VARIANT_OLD)).toEqual(single.days);
    expect(many.byVariant.get(VARIANT_NEW)?.filter((day) => day.units !== 0)).toEqual([
      { date: "2026-10-03", units: 2, inStock: null },
    ]);
    // A variant with no sales still gets every day, as zero.
    const unsold = many.byVariant.get(UNSOLD);
    expect(unsold).toHaveLength(single.days.length);
    expect(unsold?.every((day) => day.units === 0)).toBe(true);
  });
});
