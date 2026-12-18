import { isInventoryWriteEnabled } from "../lib/feature-flags.server";
import { buildAppTour, type TourStop } from "../lib/app-tour";
import type { TenantDb } from "../tenant/tenant-db.server";

/**
 * The tour's stops, and whether someone on the store has closed it. Home
 * shows it open until then; Quick links can open it again afterwards.
 */
export async function loadAppTour(
  db: TenantDb,
): Promise<{ stops: TourStop[]; closed: boolean }> {
  const settings = await db.shopSettings.findUnique({
    where: { shop: db.authority.myshopifyDomain },
    select: { appTourClosedAt: true },
  });
  return {
    stops: buildAppTour({
      receipts: isInventoryWriteEnabled("receiptWrites"),
      stocktakes: isInventoryWriteEnabled("stocktakeInventoryWrites"),
      transfers: isInventoryWriteEnabled("transferWrites"),
    }),
    closed: settings?.appTourClosedAt != null,
  };
}

/** Keep the tour closed for everyone on the store. Closing it twice keeps the first time. */
export async function closeAppTour(db: TenantDb, now: Date): Promise<void> {
  await db.shopSettings.updateMany({
    where: { shop: db.authority.myshopifyDomain, appTourClosedAt: null },
    data: { appTourClosedAt: now },
  });
}
