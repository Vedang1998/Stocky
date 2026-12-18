/**
 * What the shop did in ProPo lately, for Home and for the trial-end reminder:
 * purchase orders sent, receipts posted and stock counts completed in a
 * window. Counts of records the merchant made; nothing is stored or changed.
 */
import type { TenantDb } from "../../tenant/tenant-db.server";

/** How far back Home looks. */
export const ACTIVITY_DAYS = 30;

export type ActivitySummary = {
  /** Orders sent to a supplier in the window, whatever became of them since. */
  ordersSent: number;
  /** Receipts recorded in the window and not taken back since. */
  receiptsPosted: number;
  /** Stock counts completed in the window. */
  countsCompleted: number;
};

/** Everything that happened in `[since, until]`, both instants included. */
export async function loadActivitySummary(
  db: TenantDb,
  since: Date,
  until: Date,
): Promise<ActivitySummary> {
  const [ordersSent, receiptsPosted, countsCompleted]: [
    number,
    number,
    number,
  ] = await Promise.all([
    db.purchaseOrder.count({ where: { sentAt: { gte: since, lte: until } } }),
    db.purchaseOrderReceipt.count({
      where: { postedAt: { gte: since, lte: until }, reversedAt: null },
    }),
    db.stocktake.count({
      where: {
        status: "COMPLETED",
        completedAt: { gte: since, lte: until },
      },
    }),
  ]);
  return { ordersSent, receiptsPosted, countsCompleted };
}

/** The window Home shows: the last `ACTIVITY_DAYS` days up to `now`. */
export function activityWindow(now: Date): { since: Date; until: Date } {
  return {
    since: new Date(now.getTime() - ACTIVITY_DAYS * 86_400_000),
    until: now,
  };
}
