/**
 * Plan usage computed exactly from tenant data. Dimensions that cannot be
 * computed correctly yet (users, AI credits) are omitted rather than
 * estimated.
 */
import type { TenantDb } from "../tenant/tenant-db.server";
import type { PlanUsage } from "./entitlements";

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

export async function getPlanUsage(db: TenantDb): Promise<PlanUsage> {
  const [activeLocations, activeVariants] = await Promise.all([
    countActiveLocations(db),
    countActiveVariants(db),
  ]);

  return {
    // Every Shopify store has at least one active location, so zero means
    // the catalog has not been synced yet, not that nothing is in use.
    locations: activeLocations > 0 ? activeLocations : null,
    // Likewise, zero variants means the catalog has not been synced yet.
    activeVariants: activeVariants > 0 ? activeVariants : null,
  };
}
