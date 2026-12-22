import type { TenantDb } from "../tenant/tenant-db.server";

/**
 * Whether to ask, once, for an App Store review after a delivery: only when
 * this delivery put stock in, Shopify confirmed all of it, and it is the
 * shop's first posted receipt that stocked anything. A delivery rejected in
 * full posts too, with nothing stocked, and never counts. Shopify decides
 * whether its review prompt actually shows (it waits 24 hours after install,
 * then at most once in 60 days and three times a year), so a retry of the
 * same receipt asking again is harmless.
 *
 * The receipt has already posted when this runs, so a failed count must not
 * turn its success into an error page: it answers "don't ask" instead.
 */
export async function asksForReview(
  db: TenantDb,
  receipt: { warning: string | null; received: readonly unknown[] },
): Promise<boolean> {
  if (receipt.warning !== null || receipt.received.length === 0) return false;
  try {
    const stocked = await db.purchaseOrderReceipt.count({
      where: { status: "POSTED", lines: { some: { postedQty: { gt: 0 } } } },
      take: 2,
    });
    return stocked === 1;
  } catch (error) {
    console.error("Review prompt: posted receipts not counted", error);
    return false;
  }
}
