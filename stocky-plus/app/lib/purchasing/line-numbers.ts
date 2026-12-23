/**
 * The sales numbers a purchase-order line shows, from the units its variant
 * sold in the last 30, 60 and 90 days.
 *
 * Sales are counted for the whole shop, because Shopify does not say which
 * location a sale came from. Days of stock therefore divides the stock at
 * every location, not only at the order's destination.
 */
import {
  RECENT_SALES_WINDOWS,
  salesPace,
  soldText,
  type RecentSales,
  type RecentSalesWindow,
  type SalesPace,
} from "../analytics/recent-sales";

/** The window behind the pace: the replenishment worksheet's default sample. */
export const PACE_WINDOW: RecentSalesWindow = 30;

export type LineSalesNumbers = SalesPace & {
  sold: Record<RecentSalesWindow, string>;
};

/** "tooMany" when the products are on more orders than one page reads. */
export type LineSalesRead = RecentSales | "tooMany";

/** Null for a variant the read did not ask about. */
export function lineSalesNumbers(
  sales: RecentSales,
  variantGid: string,
  availableTotal: number | null,
): LineSalesNumbers | null {
  const units = sales.byVariant.get(variantGid);
  if (!units) return null;
  const sold = Object.fromEntries(
    RECENT_SALES_WINDOWS.map((days) => [
      days,
      soldText(units[days], sales.windows[days]),
    ]),
  ) as LineSalesNumbers["sold"];
  return {
    sold,
    ...salesPace({
      asOf: sales.asOf,
      unitsSold: units[PACE_WINDOW],
      coveredDays: sales.windows[PACE_WINDOW].coveredDays,
      available: availableTotal,
    }),
  };
}
