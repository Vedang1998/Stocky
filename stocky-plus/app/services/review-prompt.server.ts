import type { TenantDb } from "../tenant/tenant-db.server";

/**
 * Whether the shop has just posted its first purchase order receipt that
 * Shopify confirmed in full: the moment ProPo asks, once, for an App Store
 * review. Shopify decides whether its review prompt actually shows (it
 * waits 24 hours after install, then at most once in 60 days and three
 * times a year), so a retry of the same receipt asking again is harmless.
 */
export async function isFirstFullReceipt(db: TenantDb): Promise<boolean> {
  const posted = await db.purchaseOrderReceipt.count({
    where: { status: "POSTED" },
    take: 2,
  });
  return posted === 1;
}
