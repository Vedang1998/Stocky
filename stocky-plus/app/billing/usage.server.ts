/**
 * Plan usage computed exactly from tenant data. Dimensions that cannot be
 * computed correctly yet (users, AI credits) are omitted rather than
 * estimated.
 */
import type { TenantDb } from "../tenant/tenant-db.server";
import { STOCKY_ORDER_KEY_PREFIX } from "../lib/purchasing/stocky-orders";
import {
  currentMonthlyBillingPeriod,
  type PlanUsage,
  type SubscriptionRecord,
} from "./entitlements";

/**
 * Active Shopify locations, from synced catalog facts. Locations that a
 * fulfillment service app owns (a 3PL or print-on-demand app) are not
 * counted: the merchant cannot deactivate them (R228-3). With `atMost`,
 * counting stops after that many rows, which is enough to tell whether a
 * limit is exceeded.
 */
export function countActiveLocations(
  db: TenantDb,
  atMost?: number,
): Promise<number> {
  return db.shopifyLocationFact.count({
    where: {
      existenceState: "LIVE",
      isActive: true,
      isFulfillmentService: false,
    },
    ...(atMost === undefined ? {} : { take: atMost }),
  });
}

/**
 * Active variants: variants that exist in Shopify of products whose status is
 * Active. Draft, unlisted and archived products are not counted. With
 * `atMost`, counting stops after that many rows.
 */
export function countActiveVariants(
  db: TenantDb,
  atMost?: number,
): Promise<number> {
  return db.shopifyVariantFact.count({
    where: {
      existenceState: "LIVE",
      product: { existenceState: "LIVE", status: "ACTIVE" },
    },
    ...(atMost === undefined ? {} : { take: atMost }),
  });
}

/**
 * Purchase orders created in the subscription's current 30-day billing
 * period, or null for annual billing, which has no monthly period. Orders
 * imported from Stocky are history and do not count.
 */
export async function countMonthlyPurchaseOrders(
  db: TenantDb,
  subscription: SubscriptionRecord,
  now: Date,
): Promise<number | null> {
  const period = currentMonthlyBillingPeriod(subscription, now);
  if (!period) return null;
  return db.purchaseOrder.count({
    where: {
      createdAt: { gte: period.start, lt: period.end },
      // Spelled out for orders with no key: in SQL, NOT LIKE leaves nulls out.
      OR: [
        { creationKey: null },
        { creationKey: { not: { startsWith: STOCKY_ORDER_KEY_PREFIX } } },
      ],
    },
  });
}

export async function getPlanUsage(
  db: TenantDb,
  subscription: SubscriptionRecord,
  now: Date,
): Promise<PlanUsage> {
  const [activeLocations, activeVariants, purchaseOrders] = await Promise.all([
    countActiveLocations(db),
    countActiveVariants(db),
    countMonthlyPurchaseOrders(db, subscription, now),
  ]);

  return {
    // Every Shopify store has at least one active location, so zero means
    // the catalog has not been synced yet, not that nothing is in use.
    locations: activeLocations > 0 ? activeLocations : null,
    // Likewise, zero variants means the catalog has not been synced yet.
    activeVariants: activeVariants > 0 ? activeVariants : null,
    monthlyPurchaseOrders: purchaseOrders,
  };
}
