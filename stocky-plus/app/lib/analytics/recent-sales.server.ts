/**
 * Tenant-scoped read of units sold per variant over the last 30, 60 and 90
 * days (see `recent-sales.ts` for the definitions). Reads only the orders that
 * hold one of the variants, through `loadSalesHistory`, so the cost grows with
 * those variants' orders rather than with the whole shop's.
 */
import type { TenantDb } from "../../tenant/tenant-db.server";
import { loadSalesHistory, requireOrdersWithin } from "./sales-history.server";
import { localDateOf, requireShopTimeZone } from "./shop-calendar";
import {
  recentSalesRange,
  summariseRecentSales,
  type RecentSales,
} from "./recent-sales";

/** The most lines a purchase order or a page of a table holds. */
const MAX_VARIANTS = 1_000;

/**
 * Read at most this many orders for one page. Past it the read is refused with
 * `SalesHistoryTooLargeError`, so a page says so instead of loading for minutes.
 */
export const RECENT_SALES_MAX_ORDERS = 20_000;

export async function loadRecentVariantSales(
  db: TenantDb,
  input: {
    variantGids: readonly string[];
    timeZone: string | null;
    /** First install (`Shop.createdAt`); widens coverage by the import window. */
    installedAt: Date | null;
    now?: Date;
    /** Defaults to `RECENT_SALES_MAX_ORDERS`. */
    maxOrders?: number;
  },
): Promise<RecentSales> {
  const timeZone = requireShopTimeZone(input.timeZone);
  const asOf = localDateOf(input.now ?? new Date(), timeZone);
  const variantGids = [...new Set(input.variantGids)];
  if (variantGids.length > MAX_VARIANTS) {
    throw new RangeError(
      `Recent sales are read for at most ${MAX_VARIANTS} variants at a time, not ${variantGids.length}`,
    );
  }
  if (variantGids.length === 0) {
    return summariseRecentSales({
      asOf,
      variantGids,
      daily: [],
      historyStartLocalDate: null,
      leftOut: { inconsistentOrders: 0, stillSyncing: 0 },
      latestOrderChangeAt: null,
    });
  }
  const { startLocalDate, endLocalDate } = recentSalesRange(asOf);
  await requireOrdersWithin(db, {
    startLocalDate,
    endLocalDate,
    timeZone,
    variantGids,
    maxOrders: input.maxOrders ?? RECENT_SALES_MAX_ORDERS,
  });
  const history = await loadSalesHistory(db, {
    startLocalDate,
    endLocalDate,
    timeZone,
    reportCurrency: null,
    variantGids,
    onlyOrdersWithVariants: true,
    installedAt: input.installedAt,
  });
  const { coverage, diagnostics } = history;
  return summariseRecentSales({
    asOf,
    variantGids,
    daily: history.daily,
    historyStartLocalDate: coverage.historyStartLocalDate,
    leftOut: {
      inconsistentOrders: diagnostics.ordersExcludedSignInconsistent,
      stillSyncing:
        diagnostics.ordersWithoutLedger +
        diagnostics.salesWithoutLine +
        diagnostics.salesWithoutAgreement,
    },
    latestOrderChangeAt: coverage.latestOrderChangeAt,
  });
}
