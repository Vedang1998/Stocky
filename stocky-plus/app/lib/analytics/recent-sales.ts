/**
 * Units sold per variant over the last 30, 60 and 90 days, and the sales pace
 * and days of stock that follow from them.
 *
 * A window is that many complete shop-local days ending yesterday, the same
 * sample window the replenishment worksheet uses (`sampleWindowFor`), so a sale
 * made today is not counted until tomorrow. Units are net units
 * (`net-units-order-date-v1`, METRIC_DEFINITIONS §2), floored at zero as the
 * overstock report does: a variant whose returns outweigh its sales sold none.
 *
 * Days before the stored order history begins are missing, not zero sales
 * (§5). Each window therefore reports how many of its days the history covers,
 * and the pace divides by those days only (§9.4.4):
 *
 *   units per day = units sold in the window ÷ days the history covers
 *   days of stock = available ÷ units per day, one decimal, as stock health
 *                   computes it (`computeStockHealth`)
 *
 * The replenishment worksheet divides by its whole sample instead and warns
 * that history is partial. The two agree whenever the history covers the
 * window, and differ only while a shop's history is shorter than that.
 */
import { MISSING_VALUE } from "../decimal-format";
import { compareLocalDates, type LocalDate } from "../replenishment/local-date";
import { rational, toFixed } from "../replenishment/rational";
import { computeStockHealth } from "../replenishment/stock-health";
import { coverageForWindow, lastDaysWindow } from "../replenishment/windows";

export const RECENT_SALES_WINDOWS = [30, 60, 90] as const;
export type RecentSalesWindow = (typeof RECENT_SALES_WINDOWS)[number];

export type WindowCoverage = {
  days: RecentSalesWindow;
  startLocalDate: LocalDate;
  /** Days of the window the stored order history covers; 0 when none. */
  coveredDays: number;
};

/** Orders in the range whose units are not in the figures. */
export type SalesLeftOut = {
  /** Shopify's records of the order contradict each other. */
  inconsistentOrders: number;
  /** Orders and sales not fully imported yet. */
  stillSyncing: number;
};

export type RecentSales = {
  /** The shop-local day the read was made on. */
  asOf: LocalDate;
  /** Last day counted: the day before `asOf`. */
  endLocalDate: LocalDate;
  /** Coverage is shop-wide, so it is the same for every variant. */
  windows: Record<RecentSalesWindow, WindowCoverage>;
  /** Units sold per window, for every variant asked about. */
  byVariant: Map<string, Record<RecentSalesWindow, number>>;
  leftOut: SalesLeftOut;
  /** Most recent order change in Shopify the figures reflect. */
  latestOrderChangeAt: Date | null;
};

export type DailyNetUnits = {
  variantGid: string;
  localDate: LocalDate;
  netUnits: number;
};

const LONGEST_WINDOW = RECENT_SALES_WINDOWS[RECENT_SALES_WINDOWS.length - 1];

export function recentSalesRange(asOf: LocalDate): {
  startLocalDate: LocalDate;
  endLocalDate: LocalDate;
} {
  const { start, end } = lastDaysWindow(asOf, LONGEST_WINDOW);
  return { startLocalDate: start, endLocalDate: end };
}

function coverageOf(
  days: RecentSalesWindow,
  asOf: LocalDate,
  historyStartLocalDate: LocalDate | null,
): WindowCoverage {
  const window = lastDaysWindow(asOf, days);
  const coverage = coverageForWindow(window, historyStartLocalDate);
  const coveredDays =
    coverage.kind === "FULL"
      ? days
      : coverage.kind === "PARTIAL"
        ? coverage.coveredDays
        : 0;
  return { days, startLocalDate: window.start, coveredDays };
}

/**
 * Sums daily net units into the three windows. `daily` may hold any variant
 * and any day; only the asked variants and days inside the 90-day range count.
 */
export function summariseRecentSales(input: {
  asOf: LocalDate;
  variantGids: readonly string[];
  daily: readonly DailyNetUnits[];
  historyStartLocalDate: LocalDate | null;
  leftOut: SalesLeftOut;
  latestOrderChangeAt: Date | null;
}): RecentSales {
  const { startLocalDate, endLocalDate } = recentSalesRange(input.asOf);
  const windows = Object.fromEntries(
    RECENT_SALES_WINDOWS.map((days) => [
      days,
      coverageOf(days, input.asOf, input.historyStartLocalDate),
    ]),
  ) as Record<RecentSalesWindow, WindowCoverage>;

  const net = new Map<string, Record<RecentSalesWindow, number>>();
  for (const gid of input.variantGids) net.set(gid, { 30: 0, 60: 0, 90: 0 });
  for (const day of input.daily) {
    const totals = net.get(day.variantGid);
    if (!totals) continue;
    if (compareLocalDates(day.localDate, startLocalDate) < 0) continue;
    if (compareLocalDates(day.localDate, endLocalDate) > 0) continue;
    for (const days of RECENT_SALES_WINDOWS) {
      if (compareLocalDates(day.localDate, windows[days].startLocalDate) >= 0) {
        totals[days] += day.netUnits;
      }
    }
  }
  for (const totals of net.values()) {
    for (const days of RECENT_SALES_WINDOWS)
      totals[days] = Math.max(0, totals[days]);
  }
  return {
    asOf: input.asOf,
    endLocalDate,
    windows,
    byVariant: net,
    leftOut: input.leftOut,
    latestOrderChangeAt: input.latestOrderChangeAt,
  };
}

function dayCount(days: number): string {
  return `${days} ${days === 1 ? "day" : "days"}`;
}

/** What the figures leave out, for the page that shows them; null when nothing. */
export function leftOutText(leftOut: SalesLeftOut): string | null {
  const { inconsistentOrders, stillSyncing } = leftOut;
  const parts: string[] = [];
  if (inconsistentOrders > 0) {
    parts.push(
      `Orders left out because Shopify's records of them contradict each other: ${inconsistentOrders.toLocaleString("en-US")}.`,
    );
  }
  if (stillSyncing > 0) {
    parts.push(
      `Orders or sales still syncing, and so not counted yet: ${stillSyncing.toLocaleString("en-US")}.`,
    );
  }
  return parts.join(" ") || null;
}

export type SalesPace = {
  /** Units sold per day, two decimals; null when the window has no history. */
  unitsPerDay: string | null;
  /** Available ÷ units per day, one decimal; null when not selling or stock is unknown. */
  daysOfStock: string | null;
  /** The arithmetic in words, for a "why this number" view. */
  steps: string[];
};

export function salesPace(input: {
  asOf: LocalDate;
  unitsSold: number;
  coveredDays: number;
  available: number | null;
}): SalesPace {
  if (input.coveredDays <= 0) {
    return {
      unitsPerDay: null,
      daysOfStock: null,
      steps: ["No order history covers these days yet."],
    };
  }
  const velocity = rational(input.unitsSold, input.coveredDays);
  const { daysOfStock, trace } = computeStockHealth({
    asOf: input.asOf,
    available: input.available,
    incoming: null,
    velocity,
    leadTime: null,
    safetyStock: null,
    manualReorderPoint: null,
    minimumQuantity: null,
  });
  const unitsPerDay = toFixed(velocity, 2);
  return {
    unitsPerDay,
    daysOfStock,
    steps: [
      `${input.unitsSold} sold ÷ ${dayCount(input.coveredDays)} = ${unitsPerDay} per day.`,
      ...trace
        .filter(
          (step) =>
            step.key === "health.depletion" || step.key === "health.unknown",
        )
        .map((step) => step.text),
    ],
  };
}

/**
 * Units sold in a window as a merchant reads it: a dash when no order history
 * covers the window, and the covered days named when only part of it is.
 */
export function soldText(units: number, coverage: WindowCoverage): string {
  if (coverage.coveredDays <= 0) return MISSING_VALUE;
  if (coverage.coveredDays < coverage.days) {
    // Kept together so a narrow column breaks it into two lines, not four.
    const covered = dayCount(coverage.coveredDays).replace(" ", "\u00a0");
    return `${units.toLocaleString("en-US")} in ${covered}`;
  }
  return units.toLocaleString("en-US");
}
