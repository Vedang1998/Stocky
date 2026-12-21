/**
 * Small good news for the Home page: purchase orders that arrived complete
 * this week, and items that came back in stock. Read only; nothing is stored.
 *
 * "Back in stock" compares two captured days of the daily stock history
 * (`docs/reports/DAILY_STOCK_SNAPSHOTS.md`): an item counts when no location
 * had stock on the day a week ago (every available quantity reported and 0 or
 * below) and some location has stock (above 0) on the latest captured day. A
 * day that was not captured is never filled in, so without both days the
 * figure is null, not 0.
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

/**
 * Variants with no stock at any location on `day`: every location's available
 * quantity is reported and none is above 0 (a negative one does not offset a
 * positive one at another location).
 */
async function loadOutOfStockVariants(
  db: TenantDb,
  day: LocalDate,
): Promise<string[]> {
  const groups: Array<{
    variantGid: string;
    _count: { _all: number; availableQuantity: number };
  }> = await db.dailyStockLevel.groupBy({
    by: ["variantGid"],
    where: { localDate: day },
    _count: { _all: true, availableQuantity: true },
    having: { availableQuantity: { _max: { lte: 0 } } },
  });
  // A location Shopify had not reported makes the stock unknown, not 0.
  return groups
    .filter((group) => group._count._all === group._count.availableQuantity)
    .map((group) => group.variantGid);
}

/** How many of `variants` have stock at some location on `day`. */
async function countInStock(
  db: TenantDb,
  day: LocalDate,
  variants: string[],
): Promise<number> {
  let inStock = 0;
  for (let i = 0; i < variants.length; i += VARIANT_CHUNK) {
    const groups: Array<{ variantGid: string }> =
      await db.dailyStockLevel.groupBy({
        by: ["variantGid"],
        where: {
          localDate: day,
          variantGid: { in: variants.slice(i, i + VARIANT_CHUNK) },
        },
        having: { availableQuantity: { _max: { gt: 0 } } },
      });
    inStock += groups.length;
  }
  return inStock;
}

/**
 * A captured day is written once and never changed, so the count for a pair of
 * days is fixed. Home reads it on every load; remembering it keeps the two
 * whole-day scans to one per shop per pair of days (R263-N1). Bounded, oldest
 * entry dropped first; a restart only costs one recount.
 */
const BACK_IN_STOCK_CACHE_LIMIT = 500;
const backInStockCache = new Map<string, number>();

/** Forgets every remembered count; for tests. */
export function forgetBackInStockForTests(): void {
  backInStockCache.clear();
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
  const to = latest.localDate;
  const key = `${db.authority.shopId}|${from}|${to}`;
  let count = backInStockCache.get(key);
  if (count === undefined) {
    count = await countInStock(db, to, await loadOutOfStockVariants(db, from));
    if (backInStockCache.size >= BACK_IN_STOCK_CACHE_LIMIT) {
      const oldest = backInStockCache.keys().next().value;
      if (oldest !== undefined) backInStockCache.delete(oldest);
    }
    backInStockCache.set(key, count);
  }
  return { count, from, to };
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
