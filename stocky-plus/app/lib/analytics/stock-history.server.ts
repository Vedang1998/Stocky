/**
 * Read side of the daily stock history (`docs/reports/DAILY_STOCK_SNAPSHOTS.md`).
 *
 * Shopify serves no past inventory levels, so the app keeps its own copy of
 * each shop-local day. A day with no snapshot row was not captured; nothing
 * here fills it in or substitutes another day. A day is stored as a full copy
 * or as the rows that changed since the day before; `stock-history/read.server`
 * puts a day back together, and the readers here never look at a day's own
 * rows alone.
 */
import { Prisma } from "@prisma/client";
import type { TenantDb } from "../../tenant/tenant-db.server";
import {
  forEachVariantPage,
  forVariants,
  latestLevelsSql,
  loadHistoryDays,
  type HistoryDay,
  type TenantTransaction,
} from "../stock-history/read.server";
import type { Decimal } from "./money";
import { sharedAmount, sharedText } from "./shared-text";
import type { LocalDate } from "./shop-calendar";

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
    where: { localDate: { gte: start, lte: end }, partial: false },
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
      where: { partial: false },
      select: { localDate: true },
      orderBy: { localDate: "asc" },
    });
  return first?.localDate ?? null;
}

/**
 * One total per captured day in the range. The totals are worked out when
 * the day is captured and kept on the day itself, so a year of days is a
 * year of rows to read, not a year of levels.
 */
export async function loadStockDayTotals(
  db: TenantDb,
  start: LocalDate,
  end: LocalDate,
): Promise<StockDayTotals[]> {
  const days: Array<{
    localDate: string;
    onHandTotal: bigint | null;
    unreportedLevelCount: number;
  }> = await db.dailyStockSnapshot.findMany({
    where: { localDate: { gte: start, lte: end }, partial: false },
    select: {
      localDate: true,
      onHandTotal: true,
      unreportedLevelCount: true,
    },
    orderBy: { localDate: "asc" },
  });
  return days.map((day) => ({
    localDate: day.localDate,
    onHand: day.onHandTotal === null ? null : Number(day.onHandTotal),
    unreportedLevels: day.unreportedLevelCount,
  }));
}

/** Every variant-and-location row listed on one day; none when it was not captured. */
export async function loadStockLevelsOn(
  db: TenantDb,
  localDate: LocalDate,
): Promise<HistoricalStockLevel[]> {
  const days = await loadHistoryDays(db, localDate, localDate);
  const dates = days.map((day) => day.localDate);
  const levels: HistoricalStockLevel[] = [];
  const shared = sharedText();
  const amount = sharedAmount();
  await forEachVariantPage(db, days, async (tx, variants) => {
    const page = await tx.$queryRaw<{
      variantGid: string;
      locationGid: string;
      availableQuantity: number | null;
      onHandQuantity: number | null;
      unitCostAmount: string | null;
      unitCostCurrencyCode: string | null;
      priceAmount: string;
      priceCurrencyCode: string;
    }>`
      SELECT
        level."variantGid",
        level."locationGid",
        level."availableQuantity",
        level."onHandQuantity",
        level."unitCostAmount"::text AS "unitCostAmount",
        level."unitCostCurrencyCode",
        level."priceAmount"::text AS "priceAmount",
        level."priceCurrencyCode"
      FROM (${latestLevelsSql(db.authority.shopId, dates, variants)}) AS level
      WHERE level."listed"
    `;
    for (const row of page) {
      levels.push({
        variantGid: shared(row.variantGid),
        locationGid: shared(row.locationGid),
        available: row.availableQuantity,
        onHand: row.onHandQuantity,
        unitCost:
          row.unitCostAmount === null ? null : amount(row.unitCostAmount),
        unitCostCurrencyCode: shared(row.unitCostCurrencyCode),
        price: amount(row.priceAmount),
        priceCurrencyCode: shared(row.priceCurrencyCode),
      });
    }
  });
  return levels;
}

/**
 * Units on hand per variant at the end of one day, over the locations it was
 * listed at; none when the day was not captured. Added up in the database: a
 * report by variant never needs the levels themselves. A location Shopify had
 * not reported a quantity for is left out, and so is a variant with no
 * reported quantity anywhere.
 */
export async function loadUnitsOnHandOn(
  db: TenantDb,
  localDate: LocalDate,
): Promise<Map<string, number>> {
  const days = await loadHistoryDays(db, localDate, localDate);
  const dates = days.map((day) => day.localDate);
  const units = new Map<string, number>();
  await forEachVariantPage(db, days, async (tx, variants) => {
    const page = await tx.$queryRaw<{ variantGid: string; onHand: number }>`
      SELECT level."variantGid", sum(level."onHandQuantity")::float8 AS "onHand"
      FROM (${latestLevelsSql(db.authority.shopId, dates, variants)}) AS level
      WHERE level."listed"
        AND level."onHandQuantity" IS NOT NULL
      GROUP BY level."variantGid"
    `;
    for (const row of page) units.set(row.variantGid, row.onHand);
  });
  return units;
}

/**
 * The variants listed on a day that had no stock at any location
 * (`out_of_stock`): every location's available quantity is reported and none
 * is above 0. A negative quantity does not offset a positive one at another
 * location, and a location Shopify had not reported makes the stock unknown,
 * not 0. With `in_stock`, the variants that had stock at some location. None
 * when the day was not captured.
 */
export async function loadVariantsByStockOn(
  db: TenantDb,
  localDate: LocalDate,
  stock: "out_of_stock" | "in_stock",
): Promise<Set<string>> {
  const days = await loadHistoryDays(db, localDate, localDate);
  const dates = days.map((day) => day.localDate);
  const matches =
    stock === "out_of_stock"
      ? Prisma.sql`count(*) = count(level."availableQuantity")
          AND max(level."availableQuantity") <= 0`
      : Prisma.sql`max(level."availableQuantity") > 0`;
  const found = new Set<string>();
  await forEachVariantPage(db, days, async (tx, variants) => {
    const page = await tx.$queryRaw<{ variantGid: string }>`
      SELECT level."variantGid"
      FROM (${latestLevelsSql(db.authority.shopId, dates, variants)}) AS level
      WHERE level."listed"
      GROUP BY level."variantGid"
      HAVING ${matches}
    `;
    for (const row of page) found.add(row.variantGid);
  });
  return found;
}

export type OutOfStockDay = { variantGid: string; localDate: LocalDate };

/** Up to this many variants are looked up by id; more are found by reading all. */
const VARIANT_LOOKUP = 500;

type AvailabilityRow = {
  variantGid: string;
  locationGid: string;
  localDate: string;
  listed: boolean;
  availableQuantity: number | null;
};

/**
 * Follows the selected variants through `days` and calls `visit` for each
 * variant on each day from `start` on: whether it was listed anywhere, and
 * whether it was out of stock, as `loadVariantsByStockOn` defines it. The
 * days before `start` are the ones the first day builds on; they are
 * followed and not reported.
 */
async function followVariants(
  tx: TenantTransaction,
  days: readonly HistoryDay[],
  start: LocalDate,
  variants: Prisma.Sql,
  visit: (
    variantGid: string,
    localDate: LocalDate,
    stock: { tracked: boolean; outOfStock: boolean },
  ) => void,
): Promise<void> {
  const rows = await tx.$queryRaw<AvailabilityRow>`
    SELECT "variantGid", "locationGid", "localDate", "listed", "availableQuantity"
    FROM "DailyStockLevel"
    WHERE "shopId" = ${tx.authority.shopId}
      AND "localDate" = ANY(${days.map((day) => day.localDate)}::text[])
      AND ${variants}
    ORDER BY "variantGid", "localDate"
  `;
  let next = 0;
  while (next < rows.length) {
    const variantGid = rows[next].variantGid;
    /** Available quantity by listed location, as of the day being followed. */
    const available = new Map<string, number | null>();
    let stock = { tracked: false, outOfStock: false };
    for (const day of days) {
      let changed = false;
      if (day.fullCopy && available.size > 0) {
        available.clear();
        changed = true;
      }
      for (
        ;
        next < rows.length &&
        rows[next].variantGid === variantGid &&
        rows[next].localDate === day.localDate;
        next += 1
      ) {
        const row = rows[next];
        if (row.listed) available.set(row.locationGid, row.availableQuantity);
        else available.delete(row.locationGid);
        changed = true;
      }
      if (changed) {
        const quantities = [...available.values()];
        stock = {
          tracked: quantities.length > 0,
          outOfStock:
            quantities.length > 0 &&
            quantities.every((quantity) => quantity !== null && quantity <= 0),
        };
      }
      if (day.localDate >= start) visit(variantGid, day.localDate, stock);
    }
  }
}

/**
 * Every variant-and-day in the range with no stock at any location: each
 * location's available quantity was reported and none is above 0 (a negative
 * one does not offset a positive one at another location). A day where any
 * location's quantity was not reported is unknown, not out of stock, and a
 * variant listed nowhere that day was not tracked. Read in pages by variant,
 * so a large catalogue never arrives in one result.
 */
export async function loadOutOfStockDays(
  db: TenantDb,
  start: LocalDate,
  end: LocalDate,
): Promise<OutOfStockDay[]> {
  const days = await loadHistoryDays(db, start, end);
  const found: OutOfStockDay[] = [];
  await forEachVariantPage(db, days, (tx, variants) =>
    followVariants(tx, days, start, variants, (variantGid, localDate, stock) => {
      if (stock.outOfStock) found.push({ variantGid, localDate });
    }),
  );
  return found;
}

/**
 * For each of `variants`, how many days in the range it was listed at some
 * location: the days the app tracked the variant.
 */
export async function loadTrackedDayCounts(
  db: TenantDb,
  start: LocalDate,
  end: LocalDate,
  variants: readonly string[],
): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  if (variants.length === 0) return counts;
  const days = await loadHistoryDays(db, start, end);
  if (days.length === 0) return counts;

  const wanted = new Set(variants);
  const count = (tx: TenantTransaction, selected: Prisma.Sql) =>
    followVariants(tx, days, start, selected, (variantGid, _day, stock) => {
      if (stock.tracked && wanted.has(variantGid)) {
        counts.set(variantGid, (counts.get(variantGid) ?? 0) + 1);
      }
    });
  if (variants.length <= VARIANT_LOOKUP) await forVariants(db, variants, count);
  else await forEachVariantPage(db, days, count);
  return counts;
}
