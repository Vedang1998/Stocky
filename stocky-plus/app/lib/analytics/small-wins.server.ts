/**
 * Small good news for the Home page: purchase orders that arrived complete
 * this week, and items that came back in stock. Read only; nothing is stored.
 *
 * "Back in stock" compares two captured days of the daily stock history
 * (`docs/reports/DAILY_STOCK_SNAPSHOTS.md`): an item counts when its available
 * stock, summed over locations, was 0 on the day a week ago and is above 0 on
 * the latest captured day. A day that was not captured is never filled in, so
 * without both days the figure is null, not 0.
 */
import type { TenantDb } from "../../tenant/tenant-db.server";
import { addLocalDays, type LocalDate } from "./shop-calendar";

/** How far back "this week" reaches. */
export const SMALL_WINS_DAYS = 7;

/** Variant ids per database query; keeps the bind parameter count bounded. */
const VARIANT_CHUNK = 5000;

type ReceivedOrderRecord = {
  id: string;
  poNumber: string | null;
  fullyReceivedAt: Date | null;
  supplier: { name: string };
  lineItems: Array<{ receivedQty: number }>;
};

export type ReceivedOrderLine = {
  id: string;
  poNumber: string;
  supplierName: string;
  unitsReceived: number;
};

export type SmallWins = {
  /** Orders received in full during the last 7 days, newest first. */
  receivedOrders: { count: number; lines: ReceivedOrderLine[] };
  /**
   * Items (variants) out of stock a week ago and in stock on the latest
   * captured day; null when either day was not captured.
   */
  backInStock: { count: number; from: LocalDate; to: LocalDate } | null;
};

/** Orders whose last unit arrived at or after `since`, newest first. */
export async function loadReceivedOrders(
  db: TenantDb,
  since: Date,
  take: number,
): Promise<SmallWins["receivedOrders"]> {
  const where = {
    archivedAt: null,
    status: "RECEIVED" as const,
    fullyReceivedAt: { gte: since },
  };
  const [count, orders]: [number, ReceivedOrderRecord[]] = await Promise.all([
    db.purchaseOrder.count({ where }),
    db.purchaseOrder.findMany({
      where,
      orderBy: [{ fullyReceivedAt: "desc" }, { id: "asc" }],
      take,
      select: {
        id: true,
        poNumber: true,
        fullyReceivedAt: true,
        supplier: { select: { name: true } },
        lineItems: { select: { receivedQty: true } },
      },
    }),
  ]);
  return {
    count,
    lines: orders.map((order) => ({
      id: order.id,
      poNumber: order.poNumber ?? order.id,
      supplierName: order.supplier.name,
      unitsReceived: order.lineItems.reduce(
        (sum, line) => sum + line.receivedQty,
        0,
      ),
    })),
  };
}

type VariantTotal = {
  variantGid: string;
  _sum: { availableQuantity: number | null };
};

/** Variants whose summed available stock on `day` is exactly 0 (none unreported). */
async function loadOutOfStockVariants(
  db: TenantDb,
  day: LocalDate,
): Promise<string[]> {
  const groups: Array<
    VariantTotal & { _count: { _all: number; availableQuantity: number } }
  > = await db.dailyStockLevel.groupBy({
    by: ["variantGid"],
    where: { localDate: day },
    _count: { _all: true, availableQuantity: true },
    _sum: { availableQuantity: true },
    having: { availableQuantity: { _sum: { equals: 0 } } },
  });
  // A location Shopify had not reported makes the total unknown, not 0.
  return groups
    .filter((group) => group._count._all === group._count.availableQuantity)
    .map((group) => group.variantGid);
}

/** How many of `variants` have more than 0 available on `day`. */
async function countInStock(
  db: TenantDb,
  day: LocalDate,
  variants: string[],
): Promise<number> {
  let inStock = 0;
  for (let i = 0; i < variants.length; i += VARIANT_CHUNK) {
    const groups: VariantTotal[] = await db.dailyStockLevel.groupBy({
      by: ["variantGid"],
      where: {
        localDate: day,
        variantGid: { in: variants.slice(i, i + VARIANT_CHUNK) },
      },
      _sum: { availableQuantity: true },
      having: { availableQuantity: { _sum: { gt: 0 } } },
    });
    inStock += groups.length;
  }
  return inStock;
}

/** Items back in stock between the day a week ago and the latest captured day. */
export async function loadBackInStock(
  db: TenantDb,
  today: LocalDate,
): Promise<SmallWins["backInStock"]> {
  const from = addLocalDays(today, -SMALL_WINS_DAYS);
  const [start, latest]: [
    { localDate: string } | null,
    { localDate: string } | null,
  ] = await Promise.all([
    db.dailyStockSnapshot.findFirst({
      where: { localDate: from },
      select: { localDate: true },
    }),
    db.dailyStockSnapshot.findFirst({
      where: { localDate: { gt: from, lte: today } },
      select: { localDate: true },
      orderBy: { localDate: "desc" },
    }),
  ]);
  if (!start || !latest) return null;
  const outOfStock = await loadOutOfStockVariants(db, from);
  return {
    count: await countInStock(db, latest.localDate, outOfStock),
    from,
    to: latest.localDate,
  };
}

export async function loadSmallWins(
  db: TenantDb,
  now: Date,
  today: LocalDate,
  take: number,
): Promise<SmallWins> {
  const since = new Date(now.getTime() - SMALL_WINS_DAYS * 86_400_000);
  const [receivedOrders, backInStock] = await Promise.all([
    loadReceivedOrders(db, since, take),
    loadBackInStock(db, today),
  ]);
  return { receivedOrders, backInStock };
}
