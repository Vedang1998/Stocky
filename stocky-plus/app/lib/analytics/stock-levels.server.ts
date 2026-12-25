/**
 * Current Shopify inventory quantities per inventory item and location, from
 * canonical PR5 catalog facts. Shopify is the authority for every quantity
 * here; a null means Shopify has not reported that quantity, never zero.
 */
import { Prisma } from "@prisma/client";
import type { TenantDb } from "../../tenant/tenant-db.server";
import { sharedText } from "./shared-text";
import { readShopRows } from "./tenant-read.server";

const LIVE = "LIVE";
/** Levels per page; a Pro shop can have 750,000. */
const LEVEL_PAGE_SIZE = 50_000;

export type StockLocation = {
  locationGid: string;
  name: string;
  isActive: boolean;
};

export type StockLevel = {
  inventoryItemGid: string;
  locationGid: string;
  available: number | null;
  onHand: number | null;
  committed: number | null;
  incoming: number | null;
};

/** What one inventory item has on hand across every location. */
export type StockTotal = {
  inventoryItemGid: string;
  /** Null when Shopify has not reported a quantity at any location. */
  onHand: number | null;
  /** When Shopify last changed one of the item's levels. */
  shopifyUpdatedAt: Date | null;
};

/** Every LIVE location, active or not, sorted by name. */
export async function loadStockLocations(
  db: TenantDb,
): Promise<StockLocation[]> {
  const rows: Array<{ shopifyGid: string; name: string; isActive: boolean }> =
    await db.shopifyLocationFact.findMany({
      where: { existenceState: LIVE },
      select: { shopifyGid: true, name: true, isActive: true },
    });
  return rows
    .map((row) => ({
      locationGid: row.shopifyGid,
      name: row.name,
      isActive: row.isActive,
    }))
    .sort(
      (a, b) =>
        a.name.localeCompare(b.name) ||
        (a.locationGid < b.locationGid ? -1 : 1),
    );
}

/** The shop's LIVE, active inventory levels, of `inventoryItemGids` when given. */
export async function loadStockLevels(
  db: TenantDb,
  input: { inventoryItemGids?: readonly string[] } = {},
): Promise<StockLevel[]> {
  const wanted = input.inventoryItemGids
    ? [...new Set(input.inventoryItemGids)]
    : null;
  if (wanted?.length === 0) return [];
  const only = wanted
    ? Prisma.sql`AND "inventoryItemGid" = ANY(${wanted}::text[])`
    : Prisma.empty;
  const levels: StockLevel[] = [];
  const shared = sharedText();
  let afterId = "";
  for (;;) {
    const page = await readShopRows<StockLevel & { id: string }>(
      db,
      (reader, shopId) => reader.$queryRaw`
        SELECT
          "id",
          "inventoryItemGid",
          "locationGid",
          "availableQuantity" AS "available",
          "onHandQuantity" AS "onHand",
          "committedQuantity" AS "committed",
          "incomingQuantity" AS "incoming"
        FROM "ShopifyInventoryLevelFact"
        WHERE "shopId" = ${shopId}
          AND "existenceState" = 'LIVE'
          AND "isActive"
          AND "id" > ${afterId}
          ${only}
        ORDER BY "id"
        LIMIT ${LEVEL_PAGE_SIZE}
      `,
    );
    for (const row of page) {
      levels.push({
        inventoryItemGid: shared(row.inventoryItemGid),
        locationGid: shared(row.locationGid),
        available: row.available,
        onHand: row.onHand,
        committed: row.committed,
        incoming: row.incoming,
      });
    }
    if (page.length < LEVEL_PAGE_SIZE) return levels;
    afterId = page[page.length - 1].id;
  }
}

/**
 * Adds one location's quantity to a running total. One unsynced location
 * makes the total unknown: a partial sum would understate stock.
 */
export function addQuantity(
  total: number | null | undefined,
  value: number | null,
): number | null {
  if (total === null || value == null) return null;
  return (total ?? 0) + value;
}

/**
 * Units on hand per inventory item, over its LIVE, active levels. Added up in
 * the database: a report by variant never needs the levels themselves.
 */
export async function loadStockTotals(db: TenantDb): Promise<StockTotal[]> {
  return readShopRows<StockTotal>(
    db,
    (reader, shopId) => reader.$queryRaw`
      SELECT
        "inventoryItemGid",
        sum("onHandQuantity")::float8 AS "onHand",
        max("shopifyUpdatedAt") AS "shopifyUpdatedAt"
      FROM "ShopifyInventoryLevelFact"
      WHERE "shopId" = ${shopId}
        AND "existenceState" = 'LIVE'
        AND "isActive"
      GROUP BY "inventoryItemGid"
    `,
  );
}

/** When Shopify last changed one of the shop's LIVE, active levels. */
export async function loadStockChangedAt(db: TenantDb): Promise<Date | null> {
  const latest: { _max: { shopifyUpdatedAt: Date | null } } =
    await db.shopifyInventoryLevelFact.aggregate({
      where: { existenceState: LIVE, isActive: true },
      _max: { shopifyUpdatedAt: true },
    });
  return latest._max.shopifyUpdatedAt;
}

/**
 * When each variant was last on an order; test, cancelled and deleted orders
 * excluded. Refunds and edits do not move it: it answers "when was this last
 * ordered", not "when did it last have net sales". Variants never ordered are
 * absent.
 *
 * An order Shopify no longer reports keeps its LIVE lines, so it is left out
 * by the order itself.
 */
export async function loadLastOrderedAt(
  db: TenantDb,
  variantGids: readonly string[],
): Promise<Map<string, Date>> {
  if (variantGids.length === 0) return new Map();
  const wanted = [...new Set(variantGids)];
  const rows = await readShopRows<{ variantGid: string; orderedAt: Date }>(
    db,
    (reader, shopId) => reader.$queryRaw`
      WITH absent AS MATERIALIZED (
        SELECT "shopifyGid"
        FROM "ShopifyOrderFact"
        WHERE "shopId" = ${shopId}
          AND "existenceState" <> 'LIVE'
      )
      SELECT
        line."variantGidAtSale" AS "variantGid",
        max(line."orderProcessedAt") AS "orderedAt"
      FROM "ShopifyOrderLineFact" line
      WHERE line."shopId" = ${shopId}
        AND line."existenceState" = 'LIVE'
        AND NOT line."orderTest"
        AND line."orderCancelledAt" IS NULL
        AND NOT line."isGiftCard"
        AND line."orderProcessedAt" IS NOT NULL
        AND line."variantGidAtSale" = ANY(${wanted}::text[])
        AND NOT EXISTS (
          SELECT 1 FROM absent WHERE absent."shopifyGid" = line."shopifyOrderGid"
        )
      GROUP BY line."variantGidAtSale"
    `,
  );
  return new Map(rows.map((row) => [row.variantGid, row.orderedAt]));
}
