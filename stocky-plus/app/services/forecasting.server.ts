import type { AbcClass, AbcMetric } from "@prisma/client";
import type { TenantDb } from "../tenant/tenant-db.server";
import { aggregateVariantWindow, type UnitEvent } from "../lib/analytics/net-units";
import { loadSalesHistory } from "../lib/analytics/sales-history.server";
import { formatCalendarDate } from "../lib/purchasing/form-input";
import type { LocalDate } from "../lib/replenishment/local-date";
import type { SampleWindow } from "../lib/replenishment/types";
import { sampleWindowFor } from "../lib/replenishment/windows";
import { isLocationGid } from "./purchasing/locations.server";
import { getIncomingQuantities } from "./purchasing/planning.server";

export interface ForecastInput {
  variantId: string;
  locationId: string;
  /** Sales period in shop calendar days, both ends included. */
  window: SampleWindow;
  demand: ForecastDemand;
  leadTimeDays?: number;
  safetyStock: number;
  targetDaysOfStock: number;
}

/** Sales and incoming units read once for every row of a page. */
export interface ForecastDemand {
  /** Net units sold across the whole store in the window (Stocky parity). */
  unitsSold(variantGid: string, window: SampleWindow): number;
  /** Units still due on open purchase orders for the forecast's location. */
  incoming(variantGid: string): number;
}

export interface ForecastResult {
  dailySalesVelocity: number;
  outOfStockDays: number;
  effectiveLookbackDays: number;
  reorderPoint: number;
  toBuy: number;
  onHand: number;
  incoming: number;
}

export function calculateDailySalesVelocity(
  unitsSold: number,
  lookbackDays: number,
  outOfStockDays: number,
): number {
  const effectiveDays = lookbackDays - outOfStockDays;
  if (effectiveDays <= 0 || unitsSold <= 0) return 0;
  return unitsSold / effectiveDays;
}

export function calculateReorderPoint(
  dailyVelocity: number,
  leadTimeDays: number,
  safetyStock: number,
): number {
  return Math.ceil(dailyVelocity * leadTimeDays + safetyStock);
}

export function calculateToBuy(
  reorderPoint: number,
  targetDaysOfStock: number,
  dailyVelocity: number,
  onHand: number,
  incoming: number,
): number {
  const target = reorderPoint + Math.ceil(dailyVelocity * targetDaysOfStock);
  const need = target - (onHand + incoming);
  return Math.max(0, need);
}

async function countOutOfStockDays(
  db: TenantDb,
  variantId: string,
  locationId: string,
  window: SampleWindow,
): Promise<number> {
  const snapshots = await db.inventorySnapshot.findMany({
    where: {
      shopifyVariantId: variantId,
      locationId,
      snapshotDate: { gte: utcMidnight(window.start), lte: utcMidnight(window.end) },
    },
  });

  if (snapshots.length === 0) return 0;

  return snapshots.filter((s: { quantityAvailable: number }) => s.quantityAvailable <= 0)
    .length;
}

function utcMidnight(date: LocalDate): Date {
  return new Date(`${date}T00:00:00.000Z`);
}

/**
 * The sales period a row reads, decided as worksheets decide it: the
 * merchant's own dates for the product (a custom range) when set, otherwise
 * the last `lookbackDays` complete days, so a part day does not lower the rate.
 */
export function forecastWindow(
  today: LocalDate,
  lookbackDays: number,
  override?: { lookbackStart: Date; lookbackEnd: Date } | null,
): SampleWindow {
  const startDate = override && formatCalendarDate(override.lookbackStart);
  const endDate = override && formatCalendarDate(override.lookbackEnd);
  // suggestDays does not change the sales period.
  const params =
    startDate && endDate
      ? { method: "CUSTOM_RANGE" as const, startDate, endDate, suggestDays: 1 }
      : { method: "LAST_X_DAYS" as const, sampleDays: lookbackDays, suggestDays: 1 };
  return sampleWindowFor(params, today)!;
}

/**
 * Sales from stored Shopify orders for the variants over every window, and
 * open purchase-order units for the location ("all" counts every location).
 * Sales are store-wide whatever the location, as worksheets count them.
 * Throws `AnalyticsPrerequisiteError` while the shop time zone is unknown.
 */
export async function loadForecastDemand(
  db: TenantDb,
  input: {
    variantGids: string[];
    windows: SampleWindow[];
    locationId: string;
    timeZone: string;
    installedAt: Date | null;
  },
): Promise<ForecastDemand> {
  const { variantGids, windows } = input;
  if (variantGids.length === 0 || windows.length === 0) {
    return { unitsSold: () => 0, incoming: () => 0 };
  }
  const startLocalDate = windows.map((w) => w.start).sort()[0];
  const endLocalDate = windows.map((w) => w.end).sort().at(-1)!;
  const [history, incoming] = await Promise.all([
    loadSalesHistory(db, {
      startLocalDate,
      endLocalDate,
      timeZone: input.timeZone,
      reportCurrency: null,
      variantGids,
      onlyOrdersWithVariants: true,
      installedAt: input.installedAt,
    }),
    getIncomingQuantities(db, {
      variantGids,
      ...(isLocationGid(input.locationId) ? { locationGid: input.locationId } : {}),
    }),
  ]);
  const eventsByVariant = new Map<string, UnitEvent[]>();
  for (const event of history.events) {
    const events = eventsByVariant.get(event.variantGid);
    if (events) events.push(event);
    else eventsByVariant.set(event.variantGid, [event]);
  }
  return {
    unitsSold: (variantGid, window) =>
      aggregateVariantWindow(eventsByVariant.get(variantGid) ?? [], {
        startLocalDate: window.start,
        endLocalDate: window.end,
      })[0]?.netUnits ?? 0,
    incoming: (variantGid) => incoming.get(variantGid) ?? 0,
  };
}

export async function computeForecast(
  db: TenantDb,
  input: ForecastInput,
): Promise<ForecastResult> {
  const { window, safetyStock, targetDaysOfStock } = input;
  const unitsSold = input.demand.unitsSold(input.variantId, window);
  const incoming = input.demand.incoming(input.variantId);

  const [outOfStockDays, mapping, onHand] = await Promise.all([
    countOutOfStockDays(db, input.variantId, input.locationId, window),
    input.leadTimeDays === undefined
      ? db.supplierSkuMapping.findFirst({
          where: { shopifyVariantId: input.variantId },
          include: { supplier: true },
        })
      : null,
    db.inventorySnapshot.findFirst({
      where: {
        shopifyVariantId: input.variantId,
        locationId: input.locationId,
      },
      orderBy: { snapshotDate: "desc" },
    }),
  ]);

  const dailySalesVelocity = calculateDailySalesVelocity(
    unitsSold,
    window.days,
    outOfStockDays,
  );
  const leadTimeDays =
    input.leadTimeDays ?? mapping?.supplier?.leadTimeDays ?? 7;
  const reorderPoint = calculateReorderPoint(
    dailySalesVelocity,
    leadTimeDays,
    safetyStock,
  );

  const toBuy = calculateToBuy(
    reorderPoint,
    targetDaysOfStock,
    dailySalesVelocity,
    onHand?.quantityAvailable ?? 0,
    incoming,
  );

  return {
    dailySalesVelocity,
    outOfStockDays,
    effectiveLookbackDays: window.days - outOfStockDays,
    reorderPoint,
    toBuy,
    onHand: onHand?.quantityAvailable ?? 0,
    incoming,
  };
}

export async function runAbcAnalysis(
  db: TenantDb,
  metric: AbcMetric = "REVENUE",
  locationId = "all",
): Promise<void> {
  const ninetyDaysAgo = new Date();
  ninetyDaysAgo.setDate(ninetyDaysAgo.getDate() - 90);

  const aggregates = await db.salesDailyAggregate.groupBy({
    by: ["shopifyVariantId"],
    where: {
      ...(locationId !== "all" ? { locationId } : {}),
      date: { gte: ninetyDaysAgo },
    },
    _sum: { unitsSold: true, revenue: true },
  });

  if (aggregates.length === 0) return;

  const sorted = [...aggregates].sort((a, b) => {
    if (metric === "VOLUME") {
      return (b._sum.unitsSold ?? 0) - (a._sum.unitsSold ?? 0);
    }
    return Number(b._sum.revenue ?? 0) - Number(a._sum.revenue ?? 0);
  });

  const total = sorted.reduce((sum, item) => {
    return (
      sum +
      (metric === "VOLUME"
        ? (item._sum.unitsSold ?? 0)
        : Number(item._sum.revenue ?? 0))
    );
  }, 0);

  let cumulative = 0;
  const classifications: Array<{
    variantId: string;
    abcClass: AbcClass;
    revenue: number;
    unitsSold: number;
  }> = [];

  for (const item of sorted) {
    const value =
      metric === "VOLUME"
        ? (item._sum.unitsSold ?? 0)
        : Number(item._sum.revenue ?? 0);
    cumulative += value;
    const pct = total > 0 ? cumulative / total : 0;

    let abcClass: AbcClass;
    if (pct <= 0.8) abcClass = "A";
    else if (pct <= 0.95) abcClass = "B";
    else abcClass = "C";

    classifications.push({
      variantId: item.shopifyVariantId,
      abcClass,
      revenue: Number(item._sum.revenue ?? 0),
      unitsSold: item._sum.unitsSold ?? 0,
    });
  }

  const shop = db.authority.myshopifyDomain;

  await Promise.all(
    classifications.map((c) =>
      db.variantAbcClass.upsert({
        where: {
          shop_shopifyVariantId_locationId_metric: {
            shop,
            shopifyVariantId: c.variantId,
            locationId,
            metric,
          },
        },
        create: {
          shop,
          shopId: db.authority.shopId,
          shopifyVariantId: c.variantId,
          locationId,
          metric,
          abcClass: c.abcClass,
          revenue: c.revenue,
          unitsSold: c.unitsSold,
        },
        update: {
          abcClass: c.abcClass,
          revenue: c.revenue,
          unitsSold: c.unitsSold,
          calculatedAt: new Date(),
        },
      }),
    ),
  );
}

export async function getDeadStock(
  db: TenantDb,
  days = 120,
): Promise<
  Array<{
    variantId: string;
    title: string;
    quantity: number;
    avgCost: number;
    tiedUpCapital: number;
  }>
> {
  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - days);
  const shop = db.authority.myshopifyDomain;

  const variantsWithStock = await db.inventorySnapshot.findMany({
    where: {
      quantityAvailable: { gt: 0 },
      snapshotDate: { gte: cutoff },
    },
    distinct: ["shopifyVariantId"],
  });

  const deadStock = [];

  for (const snap of variantsWithStock) {
    const sales = await db.salesDailyAggregate.aggregate({
      where: {
        shopifyVariantId: snap.shopifyVariantId,
        date: { gte: cutoff },
      },
      _sum: { unitsSold: true },
    });

    if ((sales._sum.unitsSold ?? 0) === 0) {
      const cache = await db.shopifyVariantCache.findUnique({
        where: {
          shop_shopifyVariantId: {
            shop,
            shopifyVariantId: snap.shopifyVariantId,
          },
        },
      });

      const latestPO = await db.pOLineItem.findFirst({
        where: { shopifyVariantId: snap.shopifyVariantId },
        orderBy: { id: "desc" },
      });

      const avgCost = latestPO
        ? Number(latestPO.unitCost) + Number(latestPO.allocatedLandedCost ?? 0)
        : 0;

      deadStock.push({
        variantId: snap.shopifyVariantId,
        title: cache?.title ?? snap.shopifyVariantId,
        quantity: snap.quantityAvailable,
        avgCost,
        tiedUpCapital: snap.quantityAvailable * avgCost,
      });
    }
  }

  return deadStock.sort((a, b) => b.tiedUpCapital - a.tiedUpCapital);
}

export async function getInventoryValuation(db: TenantDb) {
  const shop = db.authority.myshopifyDomain;

  const latestSnapshots = await db.inventorySnapshot.findMany({
    where: {},
    orderBy: { snapshotDate: "desc" },
    distinct: ["shopifyVariantId", "locationId"],
  });

  let totalValue = 0;
  const lines = [];

  for (const snap of latestSnapshots) {
    const latestPO = await db.pOLineItem.findFirst({
      where: { shopifyVariantId: snap.shopifyVariantId },
      orderBy: { id: "desc" },
    });

    const unitCost = latestPO
      ? Number(latestPO.unitCost) + Number(latestPO.allocatedLandedCost ?? 0)
      : 0;
    const value = snap.quantityAvailable * unitCost;
    totalValue += value;

    const cache = await db.shopifyVariantCache.findUnique({
      where: {
        shop_shopifyVariantId: {
          shop,
          shopifyVariantId: snap.shopifyVariantId,
        },
      },
    });

    lines.push({
      variantId: snap.shopifyVariantId,
      title: cache?.title ?? snap.shopifyVariantId,
      locationId: snap.locationId,
      quantity: snap.quantityAvailable,
      unitCost,
      value,
    });
  }

  return { totalValue, lines };
}
