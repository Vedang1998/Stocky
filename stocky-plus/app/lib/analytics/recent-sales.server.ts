/**
 * Tenant-scoped read of units sold per variant over the last 30, 60 and 90
 * days (see `recent-sales.ts` for the definitions). Reads only the orders that
 * hold one of the variants, through `loadSalesHistory`, so the cost grows with
 * those variants' orders rather than with the whole shop's.
 */
import type { TenantDb } from "../../tenant/tenant-db.server";
import { loadSalesHistory } from "./sales-history.server";
import { localDateOf, requireShopTimeZone } from "./shop-calendar";
import {
  recentSalesRange,
  summariseRecentSales,
  type RecentSales,
} from "./recent-sales";

export async function loadRecentVariantSales(
  db: TenantDb,
  input: {
    variantGids: readonly string[];
    timeZone: string | null;
    /** First install (`Shop.createdAt`); widens coverage by the import window. */
    installedAt: Date | null;
    now?: Date;
  },
): Promise<RecentSales> {
  const timeZone = requireShopTimeZone(input.timeZone);
  const asOf = localDateOf(input.now ?? new Date(), timeZone);
  const variantGids = [...new Set(input.variantGids)];
  if (variantGids.length === 0) {
    return summariseRecentSales({
      asOf,
      variantGids,
      daily: [],
      historyStartLocalDate: null,
    });
  }
  const { startLocalDate, endLocalDate } = recentSalesRange(asOf);
  const history = await loadSalesHistory(db, {
    startLocalDate,
    endLocalDate,
    timeZone,
    reportCurrency: null,
    variantGids,
    onlyOrdersWithVariants: true,
    installedAt: input.installedAt,
  });
  return summariseRecentSales({
    asOf,
    variantGids,
    daily: history.daily,
    historyStartLocalDate: history.coverage.historyStartLocalDate,
  });
}
