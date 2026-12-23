/**
 * What a buyer wants beside each purchase-order line: the product photo,
 * stock at the destination and across the shop, units already on other open
 * orders, and recent sales.
 *
 * Read only, from canonical catalog facts, order facts and purchase orders;
 * nothing here changes stock or the order.
 */
import type { TenantDb } from "../../tenant/tenant-db.server";
import { loadCatalogVariants } from "../../lib/analytics/catalog.server";
import { loadRecentVariantSales } from "../../lib/analytics/recent-sales.server";
import { SalesHistoryTooLargeError } from "../../lib/analytics/sales-history.server";
import {
  addQuantity,
  loadStockLevels,
} from "../../lib/analytics/stock-levels.server";
import type { LineSalesRead } from "../../lib/purchasing/line-numbers";
import { notFound } from "./errors";
import { getIncomingQuantities } from "./planning.server";
import type { PurchaseOrderView } from "./purchase-order-view.server";

export type LineStock = {
  imageUrl: string | null;
  /** Available at the order's destination; null when Shopify has not reported it. */
  availableHere: number | null;
  /** Available at every location that stocks it; null when any of them is unknown. */
  availableTotal: number | null;
  /** Units still to come on other open orders to the same destination. */
  onOtherOrders: number;
};

/** Stock and photo per variant GID, for every line of the order. */
export async function loadLineStock(
  db: TenantDb,
  order: PurchaseOrderView,
): Promise<Map<string, LineStock>> {
  const variantGids = [...new Set(order.lines.map((line) => line.variantGid))];
  const [catalog, incoming] = await Promise.all([
    // The time zone only dates a variant's creation, which is not read here.
    loadCatalogVariants(db, { timeZone: "UTC", variantGids }),
    getIncomingQuantities(db, {
      variantGids,
      locationGid: order.locationGid,
      excludeOrderId: order.id,
    }),
  ]);
  const levels = await loadStockLevels(db, {
    inventoryItemGids: catalog.flatMap(
      (variant) => variant.inventoryItemGid ?? [],
    ),
  });
  const here = new Map<string, number | null>();
  const total = new Map<string, number | null>();
  for (const { inventoryItemGid, locationGid, available } of levels) {
    total.set(
      inventoryItemGid,
      addQuantity(total.get(inventoryItemGid), available),
    );
    if (locationGid === order.locationGid)
      here.set(inventoryItemGid, available);
  }

  const catalogByGid = new Map(
    catalog.map((variant) => [variant.variantGid, variant]),
  );
  return new Map(
    variantGids.map((gid): [string, LineStock] => {
      const variant = catalogByGid.get(gid);
      const item = variant?.inventoryItemGid ?? "";
      return [
        gid,
        {
          imageUrl: variant?.imageUrl ?? null,
          availableHere: here.get(item) ?? null,
          availableTotal: total.get(item) ?? null,
          onOtherOrders: incoming.get(gid) ?? 0,
        },
      ];
    }),
  );
}

/** Units sold in the last 30, 60 and 90 days, for every product on the order. */
export async function loadLineSales(
  db: TenantDb,
  purchaseOrderId: string,
  input: {
    timeZone: string | null;
    installedAt: Date | null;
    maxOrders?: number;
  },
): Promise<LineSalesRead> {
  const order: { lineItems: Array<{ shopifyVariantId: string }> } | null =
    await db.purchaseOrder.findFirst({
      where: { id: purchaseOrderId },
      select: { lineItems: { select: { shopifyVariantId: true } } },
    });
  if (!order) throw notFound("Purchase order");
  try {
    return await loadRecentVariantSales(db, {
      variantGids: order.lineItems.map((line) => line.shopifyVariantId),
      ...input,
    });
  } catch (error) {
    if (error instanceof SalesHistoryTooLargeError) return "tooMany";
    throw error;
  }
}
