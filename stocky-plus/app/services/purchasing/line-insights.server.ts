/**
 * What a buyer wants beside each purchase-order line: the product photo, stock
 * at the destination and across the shop, units already on other open orders,
 * units sold in the last 30, 60 and 90 days, and the pace and days of stock
 * that follow. Also the supplier facts the order header shows.
 *
 * Read only, from canonical catalog facts, order facts and purchase orders;
 * nothing here changes stock or the order.
 */
import type { TenantDb } from "../../tenant/tenant-db.server";
import { loadCatalogVariants } from "../../lib/analytics/catalog.server";
import { toDecimalOrNull, type Decimal } from "../../lib/analytics/money";
import {
  salesPace,
  type RecentSalesWindow,
  type WindowCoverage,
} from "../../lib/analytics/recent-sales";
import { loadRecentVariantSales } from "../../lib/analytics/recent-sales.server";
import { requireShopTimeZone } from "../../lib/analytics/shop-calendar";
import { loadStockLevels } from "../../lib/analytics/stock-levels.server";
import { isIncoming } from "../../lib/purchasing/status";
import { getIncomingQuantities, supplierLeadTime } from "./planning.server";
import type { PurchaseOrderView } from "./purchase-order-view.server";

/** Units per day and days of stock use this window, the worksheet's default sample. */
export const PACE_WINDOW: RecentSalesWindow = 30;

export type LineInsight = {
  imageUrl: string | null;
  /** Available at the order's destination; null when Shopify has not reported it. */
  availableHere: number | null;
  /** Available at every active location; null when any of them is unknown. */
  availableTotal: number | null;
  /** Units still to come on other open orders to the same destination. */
  onOtherOrders: number;
  sold: Record<RecentSalesWindow, number>;
  unitsPerDay: string | null;
  /** Total available ÷ units per day: sales are counted store-wide. */
  daysOfStock: string | null;
};

export type SupplierFacts = {
  contactName: string | null;
  contactPhone: string | null;
  /** The merchant's lead time for the supplier, else the measured one. */
  leadTimeDays: number | null;
  leadTimeMeasured: boolean;
  /** Set when the products total is under the supplier's minimum order. */
  belowMinimum: { minimum: string; productsTotal: string } | null;
};

export type PurchaseOrderInsights = {
  windows: Record<RecentSalesWindow, WindowCoverage>;
  /** By variant GID. */
  lines: Record<string, LineInsight>;
};

function addKnown(total: number | null | undefined, value: number | null) {
  // One unknown location makes the total unknown: a partial sum understates.
  if (total === null || value === null) return null;
  return (total ?? 0) + value;
}

export async function loadPurchaseOrderInsights(
  db: TenantDb,
  order: PurchaseOrderView,
  shop: { timeZone: string | null; installedAt: Date | null; now?: Date },
): Promise<PurchaseOrderInsights> {
  const timeZone = requireShopTimeZone(shop.timeZone);
  const variantGids = [...new Set(order.lines.map((line) => line.variantGid))];
  const [catalog, sales, incoming] = await Promise.all([
    variantGids.length > 0
      ? loadCatalogVariants(db, { timeZone, variantGids })
      : [],
    loadRecentVariantSales(db, {
      variantGids,
      timeZone,
      installedAt: shop.installedAt,
      now: shop.now,
    }),
    variantGids.length > 0
      ? getIncomingQuantities(db, {
          variantGids,
          locationGid: order.locationGid,
        })
      : new Map<string, number>(),
  ]);

  const byVariant = new Map(
    catalog.map((variant) => [variant.variantGid, variant]),
  );
  const itemGids = catalog.flatMap((variant) =>
    variant.inventoryItemGid ? [variant.inventoryItemGid] : [],
  );
  const levels =
    itemGids.length > 0
      ? await loadStockLevels(db, { inventoryItemGids: itemGids })
      : [];
  const here = new Map<string, number | null>();
  const total = new Map<string, number | null>();
  for (const level of levels) {
    total.set(
      level.inventoryItemGid,
      addKnown(total.get(level.inventoryItemGid), level.available),
    );
    if (level.locationGid === order.locationGid)
      here.set(level.inventoryItemGid, level.available);
  }

  // This order's own open units count as incoming while it is placed.
  const ownRemaining = new Map<string, number>();
  if (isIncoming(order.status) && !order.archived) {
    for (const line of order.lines) {
      ownRemaining.set(
        line.variantGid,
        (ownRemaining.get(line.variantGid) ?? 0) + line.remainingQty,
      );
    }
  }

  const coverage = sales.windows[PACE_WINDOW];
  const lines: Record<string, LineInsight> = {};
  for (const gid of variantGids) {
    const variant = byVariant.get(gid);
    const item = variant?.inventoryItemGid ?? null;
    const availableTotal = item ? (total.get(item) ?? null) : null;
    const sold = sales.byVariant.get(gid) ?? { 30: 0, 60: 0, 90: 0 };
    const pace = salesPace({
      asOf: sales.endLocalDate,
      unitsSold: sold[PACE_WINDOW],
      coveredDays: coverage.coveredDays,
      available: availableTotal,
    });
    lines[gid] = {
      imageUrl: variant?.imageUrl ?? null,
      availableHere: item ? (here.get(item) ?? null) : null,
      availableTotal,
      onOtherOrders: Math.max(
        0,
        (incoming.get(gid) ?? 0) - (ownRemaining.get(gid) ?? 0),
      ),
      sold,
      ...pace,
    };
  }
  return { windows: sales.windows, lines };
}

export async function loadSupplierFacts(
  db: TenantDb,
  order: PurchaseOrderView,
): Promise<SupplierFacts> {
  const supplier: {
    contactName: string | null;
    contactPhone: string | null;
    currency: string;
    minimumOrderValue: Decimal | null;
    defaultLeadTimeDays: number | null;
    leadTimeDays: number | null;
  } | null = await db.supplier.findFirst({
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
  if (!supplier) {
    return {
      contactName: null,
      contactPhone: null,
      leadTimeDays: null,
      leadTimeMeasured: false,
      belowMinimum: null,
    };
  }
  const leadTime = supplierLeadTime(supplier);
  const minimum = supplier.minimumOrderValue;
  const productsTotal = toDecimalOrNull(order.totals.merchandiseAmount);
  // Only comparable in the supplier's own currency.
  const belowMinimum =
    minimum !== null &&
    productsTotal !== null &&
    supplier.currency === order.currency &&
    order.lines.length > 0 &&
    productsTotal.lessThan(minimum)
      ? { minimum: minimum.toFixed(2), productsTotal: productsTotal.toFixed(2) }
      : null;
  return {
    contactName: supplier.contactName,
    contactPhone: supplier.contactPhone,
    leadTimeDays: leadTime.leadTimeDays,
    leadTimeMeasured: leadTime.leadTimeSource === "measured",
    belowMinimum,
  };
}
