/**
 * What a buyer wants beside each purchase-order line: the product photo,
 * stock at the destination and across the shop, units already on other open
 * orders, and recent sales. Also the supplier facts the order header shows.
 *
 * Read only, from canonical catalog facts, order facts and purchase orders;
 * nothing here changes stock or the order.
 */
import type { TenantDb } from "../../tenant/tenant-db.server";
import { loadCatalogVariants } from "../../lib/analytics/catalog.server";
import type { Decimal } from "../../lib/analytics/money";
import type { RecentSales } from "../../lib/analytics/recent-sales";
import { loadRecentVariantSales } from "../../lib/analytics/recent-sales.server";
import { loadStockLevels } from "../../lib/analytics/stock-levels.server";
import { isIncoming } from "../../lib/purchasing/status";
import { getIncomingQuantities, supplierLeadTime } from "./planning.server";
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

export type SupplierFacts = {
  contactName: string | null;
  contactPhone: string | null;
  /** The merchant's lead time for the supplier, else the measured one. */
  leadTimeDays: number | null;
  leadTimeMeasured: boolean;
  /** The supplier's minimum order value, in the supplier's own currency. */
  minimumOrder: { amount: string; currency: string } | null;
  /** The order's products come to less than that minimum. */
  belowMinimum: boolean;
};

function orderVariantGids(order: PurchaseOrderView): string[] {
  return [...new Set(order.lines.map((line) => line.variantGid))];
}

/** Stock and photo per variant GID, for every line of the order. */
export async function loadLineStock(
  db: TenantDb,
  order: PurchaseOrderView,
): Promise<Map<string, LineStock>> {
  const variantGids = orderVariantGids(order);
  const [catalog, incoming] = await Promise.all([
    // The time zone only dates a variant's creation, which is not read here.
    loadCatalogVariants(db, { timeZone: "UTC", variantGids }),
    getIncomingQuantities(db, {
      variantGids,
      locationGid: order.locationGid,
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
    // One unknown location makes the total unknown: a partial sum understates.
    const soFar = total.has(inventoryItemGid)
      ? total.get(inventoryItemGid)!
      : 0;
    total.set(
      inventoryItemGid,
      soFar === null || available === null ? null : soFar + available,
    );
    if (locationGid === order.locationGid)
      here.set(inventoryItemGid, available);
  }

  // This order's own open units count as incoming once it is sent.
  const own = new Map<string, number>();
  if (isIncoming(order.status) && !order.archived) {
    for (const line of order.lines) {
      const units = own.get(line.variantGid) ?? 0;
      own.set(line.variantGid, units + line.remainingQty);
    }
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
          onOtherOrders: Math.max(
            0,
            (incoming.get(gid) ?? 0) - (own.get(gid) ?? 0),
          ),
        },
      ];
    }),
  );
}

/** Units sold in the last 30, 60 and 90 days, for every line of the order. */
export function loadLineSales(
  db: TenantDb,
  order: PurchaseOrderView,
  shop: { timeZone: string | null; installedAt: Date | null; now?: Date },
): Promise<RecentSales> {
  return loadRecentVariantSales(db, {
    variantGids: orderVariantGids(order),
    ...shop,
  });
}

export async function loadSupplierFacts(
  db: TenantDb,
  order: PurchaseOrderView,
): Promise<SupplierFacts> {
  const supplier = await db.supplier.findFirstOrThrow({
    where: { id: order.supplier.id },
    select: {
      contactName: true,
      contactPhone: true,
      currency: true,
      minimumOrderValue: true,
      defaultLeadTimeDays: true,
      leadTimeDays: true,
    },
  });
  const { leadTimeDays, leadTimeSource } = supplierLeadTime(supplier);
  const minimum: Decimal | null = supplier.minimumOrderValue;
  return {
    contactName: supplier.contactName,
    contactPhone: supplier.contactPhone,
    leadTimeDays,
    leadTimeMeasured: leadTimeSource === "measured",
    minimumOrder: minimum && {
      amount: minimum.toFixed(2),
      currency: supplier.currency,
    },
    // Amounts in two currencies cannot be compared.
    belowMinimum:
      minimum !== null &&
      supplier.currency === order.currency &&
      order.lines.length > 0 &&
      minimum.greaterThan(order.totals.merchandiseAmount),
  };
}
