/**
 * Which of the store's sales a forecast for one location counts. Shopify names
 * a location only on sales made in person (Point of Sale); online orders and
 * some others have none, so they are counted apart and never dropped silently.
 */
import type { SalesHistory } from "../analytics/sales-history.server";
import { SHOP_SCOPE } from "./scope";
import type { SalesFrom } from "./types";

/** Net units a one-location forecast did not count. */
export type SalesNotCounted = {
  /** Sold online, or on an order without a store location. */
  withoutLocation: number;
  atOtherLocations: number;
};

export type SalesInPlan = {
  /** The events the forecast counts. */
  events: SalesHistory["events"];
  /** Net units sold without a location and left out, by variant. */
  withoutLocation: Map<string, number>;
  /** Null when every sale is counted. */
  notCounted: SalesNotCounted | null;
};

export function salesInPlan(
  history: Pick<SalesHistory, "events" | "orders">,
  scopeKey: string,
  salesFrom: SalesFrom,
): SalesInPlan {
  const withoutLocation = new Map<string, number>();
  if (scopeKey === SHOP_SCOPE || salesFrom === "WHOLE_STORE") {
    return { events: history.events, withoutLocation, notCounted: null };
  }
  const notCounted: SalesNotCounted = { withoutLocation: 0, atOtherLocations: 0 };
  const events = history.events.filter((event) => {
    const soldAt = history.orders.get(event.orderGid)?.retailLocationGid ?? null;
    if (soldAt === scopeKey) return true;
    if (soldAt) {
      notCounted.atOtherLocations += event.units;
      return false;
    }
    if (salesFrom === "LOCATION_AND_ONLINE") return true;
    notCounted.withoutLocation += event.units;
    withoutLocation.set(
      event.variantGid,
      (withoutLocation.get(event.variantGid) ?? 0) + event.units,
    );
    return false;
  });
  return { events, withoutLocation, notCounted };
}
