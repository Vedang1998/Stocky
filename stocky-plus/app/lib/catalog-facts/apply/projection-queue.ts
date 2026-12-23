/**
 * The compatibility projection's work queue: `compatibilityProjectionState` on
 * the facts themselves. Nothing else remembers what is left to do, so work
 * interrupted anywhere continues with exactly the rows still pending.
 *
 * Only variants and inventory levels have a legacy row. A product, inventory
 * item or location hands its state to the rows that show it and is then done.
 */
import { Prisma } from "@prisma/client";
import { asInt, queryRows, type CanonicalApplyDb } from "./sql";

export type ProjectionParentKind = "Product" | "InventoryItem" | "Location";

export type ProjectionLevelKey = {
  inventoryItemGid: string;
  locationGid: string;
};

/** Either the named parents, or the next ones waiting to be handed over. */
export type ProjectionParentSelection =
  | { gids: readonly string[] }
  | { nextPending: number };

/**
 * A hand-over must not run while a page is being copied: the page may already
 * have read the parent's old values, and its rows still look pending, so they
 * would not be queued again. Pages share the lock, hand-overs take it alone.
 */
export async function lockProjectionPage(
  tx: CanonicalApplyDb,
  shopId: string,
): Promise<void> {
  await queryRows(tx)`SELECT 1 AS locked FROM (
    SELECT pg_advisory_xact_lock_shared(
      hashtextextended('catalog-projection:' || ${shopId}, 0)
    )
  ) held`;
}

async function lockProjectionHandOver(
  tx: CanonicalApplyDb,
  shopId: string,
): Promise<void> {
  await queryRows(tx)`SELECT 1 AS locked FROM (
    SELECT pg_advisory_xact_lock(
      hashtextextended('catalog-projection:' || ${shopId}, 0)
    )
  ) held`;
}

function parentTable(kind: ProjectionParentKind): Prisma.Sql {
  switch (kind) {
    case "Product":
      return Prisma.sql`"ShopifyProductFact"`;
    case "InventoryItem":
      return Prisma.sql`"ShopifyInventoryItemFact"`;
    case "Location":
      return Prisma.sql`"ShopifyLocationFact"`;
  }
}

/**
 * Queues every row that shows one of the parents and marks the parents done,
 * in one transaction. Returns how many parents were handed over.
 */
export async function handOverParents(
  tx: CanonicalApplyDb,
  input: {
    shopId: string;
    kind: ProjectionParentKind;
    select: ProjectionParentSelection;
  },
): Promise<number> {
  const { shopId, kind, select } = input;
  await lockProjectionHandOver(tx, shopId);
  const table = parentTable(kind);
  const parents = await queryRows<{ shopifyGid: string }>(tx)`
    SELECT "shopifyGid" FROM ${table}
    WHERE "shopId" = ${shopId}
      AND ${
        "gids" in select
          ? Prisma.sql`"shopifyGid" = ANY(${[...select.gids]}::text[])`
          : Prisma.sql`"compatibilityProjectionState" IN ('PROJECTION_PENDING', 'DEGRADED')`
      }
    ORDER BY "shopifyGid"
    ${"gids" in select ? Prisma.empty : Prisma.sql`LIMIT ${select.nextPending}`}
    FOR NO KEY UPDATE`;
  if (parents.length === 0) return 0;
  const gids = parents.map((parent) => parent.shopifyGid);

  if (kind === "Product") {
    await queueVariants(tx, shopId, Prisma.sql`"shopifyProductGid" = ANY(${gids}::text[])`);
  } else if (kind === "InventoryItem") {
    await queueVariants(tx, shopId, variantsOfItems(shopId, gids));
    await queueLevels(tx, shopId, Prisma.sql`"inventoryItemGid" = ANY(${gids}::text[])`);
  } else {
    await queueLevels(tx, shopId, Prisma.sql`"locationGid" = ANY(${gids}::text[])`);
  }
  await queryRows(tx)`UPDATE ${table}
    SET "compatibilityProjectionState" = 'HEALTHY',
        "updatedAt" = clock_timestamp()
    WHERE "shopId" = ${shopId} AND "shopifyGid" = ANY(${gids}::text[])
      AND "compatibilityProjectionState" <> 'HEALTHY'`;
  return parents.length;
}

function variantsOfItems(shopId: string, itemGids: string[]): Prisma.Sql {
  return Prisma.sql`"shopifyGid" IN (
    SELECT "shopifyVariantGid" FROM "ShopifyInventoryItemFact"
    WHERE "shopId" = ${shopId} AND "shopifyGid" = ANY(${itemGids}::text[])
  )`;
}

async function queueVariants(
  tx: CanonicalApplyDb,
  shopId: string,
  which: Prisma.Sql,
): Promise<void> {
  await queryRows(tx)`UPDATE "ShopifyVariantFact"
    SET "compatibilityProjectionState" = 'PROJECTION_PENDING',
        "updatedAt" = clock_timestamp()
    WHERE "shopId" = ${shopId} AND ${which}
      AND "compatibilityProjectionState" <> 'PROJECTION_PENDING'`;
}

async function queueLevels(
  tx: CanonicalApplyDb,
  shopId: string,
  which: Prisma.Sql,
): Promise<void> {
  await queryRows(tx)`UPDATE "ShopifyInventoryLevelFact"
    SET "compatibilityProjectionState" = 'PROJECTION_PENDING',
        "updatedAt" = clock_timestamp()
    WHERE "shopId" = ${shopId} AND ${which}
      AND "compatibilityProjectionState" <> 'PROJECTION_PENDING'`;
}

function levelsNamed(levels: readonly ProjectionLevelKey[]): Prisma.Sql {
  const items = levels.map((level) => level.inventoryItemGid);
  const locations = levels.map((level) => level.locationGid);
  return Prisma.sql`("inventoryItemGid", "locationGid") IN (
    SELECT * FROM unnest(${items}::text[], ${locations}::text[])
  )`;
}

/** Queues rows named directly, whatever their state. */
export async function queueNamedRows(
  tx: CanonicalApplyDb,
  input: {
    shopId: string;
    variantGids: readonly string[];
    levels: readonly ProjectionLevelKey[];
  },
): Promise<void> {
  await lockProjectionHandOver(tx, input.shopId);
  if (input.variantGids.length > 0) {
    await queueVariants(
      tx,
      input.shopId,
      Prisma.sql`"shopifyGid" = ANY(${[...input.variantGids]}::text[])`,
    );
  }
  if (input.levels.length > 0) {
    await queueLevels(tx, input.shopId, levelsNamed(input.levels));
  }
}

/** Which pending rows to take. Each condition is one an index answers. */
export type PendingVariantScope =
  | { by: "shop" }
  | { by: "gids"; gids: readonly string[] }
  | { by: "products"; gids: readonly string[] }
  | { by: "items"; gids: readonly string[] };

export type PendingLevelScope =
  | { by: "shop" }
  | { by: "levels"; levels: readonly ProjectionLevelKey[] }
  | { by: "items"; gids: readonly string[] }
  | { by: "locations"; gids: readonly string[] };

function variantScopeSql(shopId: string, scope: PendingVariantScope) {
  switch (scope.by) {
    case "shop":
      return Prisma.empty;
    case "gids":
      return Prisma.sql`AND "shopifyGid" = ANY(${[...scope.gids]}::text[])`;
    case "products":
      return Prisma.sql`AND "shopifyProductGid" = ANY(${[...scope.gids]}::text[])`;
    case "items":
      return Prisma.sql`AND ${variantsOfItems(shopId, [...scope.gids])}`;
  }
}

function levelScopeSql(scope: PendingLevelScope) {
  switch (scope.by) {
    case "shop":
      return Prisma.empty;
    case "levels":
      return Prisma.sql`AND ${levelsNamed(scope.levels)}`;
    case "items":
      return Prisma.sql`AND "inventoryItemGid" = ANY(${[...scope.gids]}::text[])`;
    case "locations":
      return Prisma.sql`AND "locationGid" = ANY(${[...scope.gids]}::text[])`;
  }
}

/**
 * Locks the next pending variants after `afterGid`, in order. Rows another
 * worker holds are left to that worker.
 */
export async function takePendingVariants(
  tx: CanonicalApplyDb,
  input: {
    shopId: string;
    scope: PendingVariantScope;
    afterGid: string;
    limit: number;
  },
): Promise<string[]> {
  const rows = await queryRows<{ shopifyGid: string }>(tx)`
    SELECT "shopifyGid" FROM "ShopifyVariantFact"
    WHERE "shopId" = ${input.shopId}
      AND "compatibilityProjectionState" = 'PROJECTION_PENDING'
      AND "shopifyGid" > ${input.afterGid}
      ${variantScopeSql(input.shopId, input.scope)}
    ORDER BY "shopifyGid"
    LIMIT ${input.limit}
    FOR NO KEY UPDATE SKIP LOCKED`;
  return rows.map((row) => row.shopifyGid);
}

/** The same for inventory levels, ordered by item and then location. */
export async function takePendingLevels(
  tx: CanonicalApplyDb,
  input: {
    shopId: string;
    scope: PendingLevelScope;
    after: ProjectionLevelKey;
    limit: number;
  },
): Promise<ProjectionLevelKey[]> {
  return queryRows<ProjectionLevelKey>(tx)`
    SELECT "inventoryItemGid", "locationGid" FROM "ShopifyInventoryLevelFact"
    WHERE "shopId" = ${input.shopId}
      AND "compatibilityProjectionState" = 'PROJECTION_PENDING'
      AND ("inventoryItemGid", "locationGid") >
        (${input.after.inventoryItemGid}, ${input.after.locationGid})
      ${levelScopeSql(input.scope)}
    ORDER BY "inventoryItemGid", "locationGid"
    LIMIT ${input.limit}
    FOR NO KEY UPDATE SKIP LOCKED`;
}

/** Records the outcome of a page on the rows its transaction has locked. */
export async function settleVariants(
  tx: CanonicalApplyDb,
  shopId: string,
  gids: readonly string[],
  state: "HEALTHY" | "DEGRADED",
): Promise<void> {
  if (gids.length === 0) return;
  await requireSettled(
    gids.length,
    await queryRows(tx)`WITH settled AS (
      UPDATE "ShopifyVariantFact"
      SET "compatibilityProjectionState" = ${state}::"CatalogCompatibilityProjectionState",
          "updatedAt" = clock_timestamp()
      WHERE "shopId" = ${shopId} AND "shopifyGid" = ANY(${[...gids]}::text[])
      RETURNING 1
    ) SELECT count(*)::int AS "count" FROM settled`,
  );
}

export async function settleLevels(
  tx: CanonicalApplyDb,
  shopId: string,
  levels: readonly ProjectionLevelKey[],
  state: "HEALTHY" | "DEGRADED",
): Promise<void> {
  if (levels.length === 0) return;
  await requireSettled(
    levels.length,
    await queryRows(tx)`WITH settled AS (
      UPDATE "ShopifyInventoryLevelFact"
      SET "compatibilityProjectionState" = ${state}::"CatalogCompatibilityProjectionState",
          "updatedAt" = clock_timestamp()
      WHERE "shopId" = ${shopId} AND ${levelsNamed(levels)}
      RETURNING 1
    ) SELECT count(*)::int AS "count" FROM settled`,
  );
}

async function requireSettled(
  expected: number,
  rows: Array<Record<string, unknown>>,
): Promise<void> {
  if (asInt(rows[0]?.count) !== expected) {
    throw new Error("projection_state_fact_missing");
  }
}
