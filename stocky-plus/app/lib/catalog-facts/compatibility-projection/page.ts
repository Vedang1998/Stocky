/**
 * Projects a whole page of canonical rows inside the caller's transaction.
 *
 * A row that cannot be projected is reported on its own, so one bad fact never
 * holds back the rest of its page. The caller holds the row locks and records
 * the outcome on the facts in the same transaction.
 */
import type { Prisma } from "@prisma/client";
import type { TenantDb } from "../../../tenant/tenant-db.server";
import type { ProjectionLevelKey as LevelKey } from "../apply/projection-queue";
import { queryRows, type CanonicalApplyDb } from "../apply/sql";
import { classifyProjectionFailure } from "./errors";
import {
  mapVariantToLegacyCache,
  requireKnownInventoryLevel,
} from "./mapping";
import {
  coerceCanonicalInventoryLevel,
  coerceCanonicalVariant,
} from "./project";
import type {
  CompatibilityProjectionFailure,
  LegacyVariantCacheFields,
} from "./types";

export type ProjectedPage<Key> = {
  projected: Key[];
  failed: Array<{ key: Key; failure: CompatibilityProjectionFailure }>;
};

export async function projectVariantPage(
  tx: TenantDb,
  variantGids: readonly string[],
): Promise<ProjectedPage<string>> {
  const rows = await readVariants(tx, variantGids);

  const page: ProjectedPage<string> = { projected: [], failed: [] };
  const live: LegacyVariantCacheFields[] = [];
  const gone: string[] = [];
  for (const row of rows) {
    try {
      const plan = mapVariantToLegacyCache(coerceCanonicalVariant(row));
      if (plan.action === "upsert") live.push(plan.fields);
      else gone.push(plan.shopifyVariantId);
      page.projected.push(row.shopifyGid);
    } catch (error) {
      page.failed.push({
        key: row.shopifyGid,
        failure: classifyProjectionFailure(error),
      });
    }
  }
  if (live.length > 0) await upsertVariantCacheRows(tx, live);
  if (gone.length > 0) {
    await tx.shopifyVariantCache.deleteMany({
      where: { shopifyVariantId: { in: gone } },
    });
  }
  return page;
}

/** Checks the levels only: nothing outside the canonical rows holds stock. */
export async function projectInventoryLevelPage(
  tx: TenantDb,
  levels: readonly LevelKey[],
): Promise<ProjectedPage<LevelKey>> {
  const rows = await readLevels(tx, levels);
  const page: ProjectedPage<LevelKey> = { projected: [], failed: [] };
  for (const row of rows) {
    const key = {
      inventoryItemGid: row.inventoryItemGid,
      locationGid: row.locationGid,
    };
    try {
      requireKnownInventoryLevel(coerceCanonicalInventoryLevel(row));
      page.projected.push(key);
    } catch (error) {
      page.failed.push({ key, failure: classifyProjectionFailure(error) });
    }
  }
  return page;
}

// Relations are read a table at a time and joined below. An `include` makes the
// tenant client confirm the owner of every related row with a query of its own.
type GidRow = { shopifyGid: string };

function byGid<Row extends GidRow>(rows: readonly Row[]): Map<string, Row> {
  return new Map(rows.map((row) => [row.shopifyGid, row]));
}

function known(gids: ReadonlyArray<string | null>): string[] {
  return [...new Set(gids.filter((gid): gid is string => gid != null))];
}

async function readVariants(tx: TenantDb, variantGids: readonly string[]) {
  const variants = (await tx.shopifyVariantFact.findMany({
    where: { shopifyGid: { in: [...variantGids] } },
  })) as Array<GidRow & { shopifyProductGid: string }>;
  const products = byGid(
    (await tx.shopifyProductFact.findMany({
      where: {
        shopifyGid: { in: known(variants.map((v) => v.shopifyProductGid)) },
      },
    })) as GidRow[],
  );
  const items = (await tx.shopifyInventoryItemFact.findMany({
    where: { shopifyVariantGid: { in: [...variantGids] } },
  })) as Array<{ shopifyVariantGid: string }>;
  const itemsByVariant = new Map<string, unknown[]>();
  for (const item of items) {
    const siblings = itemsByVariant.get(item.shopifyVariantGid) ?? [];
    siblings.push(item);
    itemsByVariant.set(item.shopifyVariantGid, siblings);
  }
  return variants.map((variant) => ({
    ...variant,
    product: products.get(variant.shopifyProductGid) ?? null,
    inventoryItems: itemsByVariant.get(variant.shopifyGid) ?? [],
  }));
}

async function readLevels(tx: TenantDb, levels: readonly LevelKey[]) {
  const itemGids = known(levels.map((level) => level.inventoryItemGid));
  const locationGids = known(levels.map((level) => level.locationGid));
  const wanted = new Set(levels.map(levelKey));
  const rows = (
    (await tx.shopifyInventoryLevelFact.findMany({
      where: {
        inventoryItemGid: { in: itemGids },
        locationGid: { in: locationGids },
      },
    })) as LevelKey[]
  ).filter((row) => wanted.has(levelKey(row)));
  const locations = byGid(
    (await tx.shopifyLocationFact.findMany({
      where: { shopifyGid: { in: locationGids } },
    })) as GidRow[],
  );
  const items = byGid(
    (await tx.shopifyInventoryItemFact.findMany({
      where: { shopifyGid: { in: itemGids } },
    })) as Array<GidRow & { shopifyVariantGid: string | null }>,
  );
  const variants = byGid(
    (await tx.shopifyVariantFact.findMany({
      where: {
        shopifyGid: {
          in: known([...items.values()].map((item) => item.shopifyVariantGid)),
        },
      },
      select: { shopifyGid: true, existenceState: true },
    })) as GidRow[],
  );
  return rows.map((row) => {
    const item = items.get(row.inventoryItemGid);
    return {
      ...row,
      location: locations.get(row.locationGid) ?? null,
      inventoryItem: item && {
        ...item,
        variant: variants.get(item.shopifyVariantGid ?? "") ?? null,
      },
    };
  });
}

function levelKey(level: LevelKey): string {
  return `${level.inventoryItemGid}\n${level.locationGid}`;
}

async function upsertVariantCacheRows(
  tx: TenantDb,
  rows: readonly LegacyVariantCacheFields[],
): Promise<void> {
  const { shopId, myshopifyDomain: shop } = tx.authority;
  const payload = JSON.stringify(
    rows.map((row) => ({ ...row, weight: weightText(row.weight) })),
  );
  await queryRows(tx as unknown as CanonicalApplyDb)`
    INSERT INTO "ShopifyVariantCache" (
      "id", "shop", "shopId", "shopifyVariantId", "shopifyProductId", "title",
      "sku", "barcode", "imageUrl", "inventoryItemId", "weight", "weightUnit",
      "updatedAt"
    )
    SELECT
      gen_random_uuid()::text, ${shop}, ${shopId}, r."shopifyVariantId",
      r."shopifyProductId", r."title", r."sku", r."barcode", r."imageUrl",
      r."inventoryItemId", r."weight", r."weightUnit",
      clock_timestamp() AT TIME ZONE 'UTC'
    FROM jsonb_to_recordset(${payload}::jsonb) AS r(
      "shopifyVariantId" text, "shopifyProductId" text, "title" text,
      "sku" text, "barcode" text, "imageUrl" text, "inventoryItemId" text,
      "weight" numeric, "weightUnit" text
    )
    ORDER BY r."shopifyVariantId"
    ON CONFLICT ("shop", "shopifyVariantId") DO UPDATE SET
      "shopifyProductId" = EXCLUDED."shopifyProductId",
      "title" = EXCLUDED."title",
      "sku" = EXCLUDED."sku",
      "barcode" = EXCLUDED."barcode",
      "imageUrl" = EXCLUDED."imageUrl",
      "inventoryItemId" = EXCLUDED."inventoryItemId",
      "weight" = EXCLUDED."weight",
      "weightUnit" = EXCLUDED."weightUnit",
      "updatedAt" = EXCLUDED."updatedAt"`;
}

function weightText(weight: Prisma.Decimal | null): string | null {
  return weight == null ? null : weight.toFixed();
}
