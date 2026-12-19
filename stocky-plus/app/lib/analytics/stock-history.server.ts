/**
 * Read side of the daily stock history (`docs/reports/DAILY_STOCK_SNAPSHOTS.md`).
 *
 * Shopify serves no past inventory levels, so the app keeps its own copy of
 * each shop-local day. A day with no snapshot row was not captured; nothing
 * here fills it in or substitutes another day.
 */
import type { TenantDb } from "../../tenant/tenant-db.server";
import { toDecimalOrNull, type Decimal } from "./money";
import type { LocalDate } from "./shop-calendar";

const PAGE_SIZE = 2000;

export type StockSnapshotDay = {
  localDate: LocalDate;
  /** The shop's zone when the day was captured. */
  timeZone: string;
  /** The instant the stock was read. */
  capturedAt: Date;
  /** Tracked variant-and-location rows captured; 0 means no tracked stock. */
  levelCount: number;
};

export type StockDayTotals = {
  localDate: LocalDate;
  /** Sum of the on-hand quantities Shopify had reported; null when none were. */
  onHand: number | null;
  /** Rows whose on-hand quantity Shopify had not reported. */
  unreportedLevels: number;
};

export type HistoricalStockLevel = {
  variantGid: string;
  locationGid: string;
  available: number | null;
  onHand: number | null;
  unitCost: Decimal | null;
  unitCostCurrencyCode: string | null;
  price: Decimal;
  priceCurrencyCode: string;
};

/** Captured days from `start` to `end`, both included, oldest first. */
export async function loadStockSnapshotDays(
  db: TenantDb,
  start: LocalDate,
  end: LocalDate,
): Promise<StockSnapshotDay[]> {
  const rows: Array<{
    localDate: string;
    timeZone: string;
    capturedAt: Date;
    levelCount: number;
  }> = await db.dailyStockSnapshot.findMany({
    where: { localDate: { gte: start, lte: end } },
    select: {
      localDate: true,
      timeZone: true,
      capturedAt: true,
      levelCount: true,
    },
    orderBy: { localDate: "asc" },
  });
  return rows;
}

/** The oldest captured day, or null when nothing has been captured yet. */
export async function loadFirstStockSnapshotDate(
  db: TenantDb,
): Promise<LocalDate | null> {
  const first: { localDate: string } | null =
    await db.dailyStockSnapshot.findFirst({
      select: { localDate: true },
      orderBy: { localDate: "asc" },
    });
  return first?.localDate ?? null;
}

/** One total per captured day in the range, summed by the database. */
export async function loadStockDayTotals(
  db: TenantDb,
  start: LocalDate,
  end: LocalDate,
): Promise<StockDayTotals[]> {
  const groups: Array<{
    localDate: string;
    _count: { _all: number; onHandQuantity: number };
    _sum: { onHandQuantity: number | null };
  }> = await db.dailyStockLevel.groupBy({
    by: ["localDate"],
    where: { localDate: { gte: start, lte: end } },
    _count: { _all: true, onHandQuantity: true },
    _sum: { onHandQuantity: true },
    orderBy: { localDate: "asc" },
  });
  return groups.map((group) => ({
    localDate: group.localDate,
    onHand: group._sum.onHandQuantity,
    unreportedLevels: group._count._all - group._count.onHandQuantity,
  }));
}

/** Every variant-and-location row captured for one day. */
export async function loadStockLevelsOn(
  db: TenantDb,
  localDate: LocalDate,
): Promise<HistoricalStockLevel[]> {
  const levels: HistoricalStockLevel[] = [];
  let afterId: string | null = null;
  for (;;) {
    const page: Array<{
      id: string;
      variantGid: string;
      locationGid: string;
      availableQuantity: number | null;
      onHandQuantity: number | null;
      unitCostAmount: Decimal | null;
      unitCostCurrencyCode: string | null;
      priceAmount: Decimal;
      priceCurrencyCode: string;
    }> = await db.dailyStockLevel.findMany({
      where: { localDate, ...(afterId ? { id: { gt: afterId } } : {}) },
      select: {
        id: true,
        variantGid: true,
        locationGid: true,
        availableQuantity: true,
        onHandQuantity: true,
        unitCostAmount: true,
        unitCostCurrencyCode: true,
        priceAmount: true,
        priceCurrencyCode: true,
      },
      orderBy: { id: "asc" },
      take: PAGE_SIZE,
    });
    for (const row of page) {
      levels.push({
        variantGid: row.variantGid,
        locationGid: row.locationGid,
        available: row.availableQuantity,
        onHand: row.onHandQuantity,
        unitCost: toDecimalOrNull(row.unitCostAmount),
        unitCostCurrencyCode: row.unitCostCurrencyCode,
        price: toDecimalOrNull(row.priceAmount) as Decimal,
        priceCurrencyCode: row.priceCurrencyCode,
      });
    }
    if (page.length < PAGE_SIZE) break;
    afterId = page[page.length - 1].id;
  }
  return levels;
}

export type OutOfStockDay = { variantGid: string; localDate: LocalDate };

const OUT_OF_STOCK_PAGE = 5000;
const VARIANT_CHUNK = 500;

/**
 * Every variant-and-day in the range with no stock at any location: each
 * location's available quantity was reported and none is above 0 (a negative
 * one does not offset a positive one at another location). A day where any
 * location's quantity was not reported is unknown, not out of stock, and a
 * variant with no rows that day was not tracked. Read in pages by variant
 * (keyset: each page starts after the last whole variant of the one before),
 * so a large catalogue never arrives in one result and later pages do not
 * get slower.
 */
export async function loadOutOfStockDays(
  db: TenantDb,
  start: LocalDate,
  end: LocalDate,
): Promise<OutOfStockDay[]> {
  const days: OutOfStockDay[] = [];
  let after: string | null = null;
  for (;;) {
    const page: Array<{
      variantGid: string;
      localDate: string;
      _count: { _all: number; availableQuantity: number };
    }> = await db.dailyStockLevel.groupBy({
      by: ["variantGid", "localDate"],
      where: {
        localDate: { gte: start, lte: end },
        ...(after ? { variantGid: { gt: after } } : {}),
      },
      _count: { _all: true, availableQuantity: true },
      having: { availableQuantity: { _max: { lte: 0 } } },
      orderBy: [{ variantGid: "asc" }, { localDate: "asc" }],
      take: OUT_OF_STOCK_PAGE,
    });
    const full = page.length === OUT_OF_STOCK_PAGE;
    // A full page may end inside a variant: keep only whole variants and read
    // the cut one again on the next page (unless the page is one variant).
    const lastVariant: string | undefined = page[page.length - 1]?.variantGid;
    const complete: typeof page =
      full && page[0]!.variantGid !== lastVariant
        ? page.filter((group) => group.variantGid !== lastVariant)
        : page;
    for (const group of complete) {
      if (group._count._all === group._count.availableQuantity) {
        days.push({ variantGid: group.variantGid, localDate: group.localDate });
      }
    }
    if (!full) return days;
    after = complete[complete.length - 1]!.variantGid;
  }
}

/**
 * For each of `variants`, how many days in the range have any saved stock row
 * for it: the days the app tracked the variant.
 */
export async function loadTrackedDayCounts(
  db: TenantDb,
  start: LocalDate,
  end: LocalDate,
  variants: readonly string[],
): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  for (let i = 0; i < variants.length; i += VARIANT_CHUNK) {
    const groups: Array<{ variantGid: string }> =
      await db.dailyStockLevel.groupBy({
        by: ["variantGid", "localDate"],
        where: {
          localDate: { gte: start, lte: end },
          variantGid: { in: variants.slice(i, i + VARIANT_CHUNK) },
        },
      });
    for (const group of groups) {
      counts.set(group.variantGid, (counts.get(group.variantGid) ?? 0) + 1);
    }
  }
  return counts;
}
