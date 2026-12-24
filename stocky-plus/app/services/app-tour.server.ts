import { isInventoryWriteEnabled } from "../lib/feature-flags.server";
import { buildAppTour, type TourStop } from "../lib/app-tour";
import { ensureShopSettings } from "../tenant/shop-settings.server";
import type { TenantDb } from "../tenant/tenant-db.server";

/**
 * The tour's stops, and whether someone on the store has closed it. Home
 * shows it open until then; Quick links can open it again afterwards.
 */
export async function loadAppTour(
  db: TenantDb,
): Promise<{ shop: string; stops: TourStop[]; closed: boolean }> {
  const shop = db.authority.myshopifyDomain;
  const settings = await db.shopSettings.findUnique({
    where: { shop },
    select: { appTourClosedAt: true },
  });
  return {
    shop,
    stops: buildAppTour({
      receipts: isInventoryWriteEnabled("receiptWrites"),
      stocktakes: isInventoryWriteEnabled("stocktakeInventoryWrites"),
      transfers: isInventoryWriteEnabled("transferWrites"),
    }),
    closed: settings?.appTourClosedAt != null,
  };
}

/**
 * Keep the tour closed for everyone on the store. Closing it twice keeps the
 * first time. Home can render before the afterAuth hook has created the
 * settings row, so a close that finds nothing to change makes sure the row
 * exists and tries once more.
 */
export async function closeAppTour(db: TenantDb, now: Date): Promise<void> {
  // No `shop` filter: the tenant scope binds the row by ownership, and a
  // raw-variant `shop` text would never match (R227-1, R265-2).
  const close = () =>
    db.shopSettings.updateMany({
      where: { appTourClosedAt: null },
      data: { appTourClosedAt: now },
    });
  const { count } = await close();
  if (count > 0) return;
  await ensureShopSettings(db);
  await close();
}
