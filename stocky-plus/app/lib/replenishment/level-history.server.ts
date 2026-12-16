/**
 * Reads the level history: what each bulk "Set levels" save on a worksheet
 * changed, with every variant's levels before and after. Rows are written by
 * `applyRuleChanges` and never changed afterwards.
 */
import type { TenantDb } from "../../tenant/tenant-db.server";
import { SHOP_SCOPE, type VariantRuleValues } from "./rules.server";

/** Saves listed on the history page, newest first. */
export const LEVEL_SAVES_SHOWN = 25;
/** Variants shown per page of one save. */
export const LEVEL_CHANGES_PER_PAGE = 100;

export type LevelSave = {
  batchId: string;
  savedAt: Date;
  scopeKey: string;
  /** Location name; null for shop-wide levels or a location no longer synced. */
  scopeName: string | null;
  byUserId: string | null;
  variants: number;
};

export type LevelChange = {
  variantGid: string;
  /** Product and variant name, or null when the variant left the catalog. */
  name: string | null;
  sku: string | null;
  before: VariantRuleValues;
  after: VariantRuleValues;
};

type StoredChange = {
  variantGid: string;
  beforeMinimumQuantity: number | null;
  beforeShelfLimitQuantity: number | null;
  beforeReorderPointQuantity: number | null;
  beforeSafetyStockQuantity: number | null;
  beforeLeadTimeDays: number | null;
  afterMinimumQuantity: number | null;
  afterShelfLimitQuantity: number | null;
  afterReorderPointQuantity: number | null;
  afterSafetyStockQuantity: number | null;
  afterLeadTimeDays: number | null;
};

async function scopeNames(
  db: TenantDb,
  scopeKeys: readonly string[],
): Promise<Map<string, string>> {
  const gids = [...new Set(scopeKeys)].filter((key) => key !== SHOP_SCOPE);
  if (gids.length === 0) return new Map();
  const locations: Array<{ shopifyGid: string; name: string }> =
    await db.shopifyLocationFact.findMany({
      where: { shopifyGid: { in: gids } },
      select: { shopifyGid: true, name: true },
    });
  return new Map(
    locations.map((location) => [location.shopifyGid, location.name]),
  );
}

/** The latest bulk saves, newest first, with how many variants each changed. */
export async function listLevelSaves(db: TenantDb): Promise<LevelSave[]> {
  // Every row of a save has the same scope and user, so grouping by them as
  // well as the save keeps one group per save.
  const saves = (await db.replenishmentLevelChange.groupBy({
    by: ["batchId", "scopeKey", "byUserId"],
    _count: { _all: true },
    _max: { createdAt: true },
    orderBy: [{ _max: { createdAt: "desc" } }, { batchId: "asc" }],
    take: LEVEL_SAVES_SHOWN,
  })) as Array<{
    batchId: string;
    scopeKey: string;
    byUserId: string | null;
    _count: { _all: number };
    _max: { createdAt: Date | null };
  }>;
  const names = await scopeNames(
    db,
    saves.map((save) => save.scopeKey),
  );
  return saves.map((save) => ({
    batchId: save.batchId,
    savedAt: save._max.createdAt ?? new Date(0),
    scopeKey: save.scopeKey,
    scopeName: names.get(save.scopeKey) ?? null,
    byUserId: save.byUserId,
    variants: save._count._all,
  }));
}

/**
 * One save and one page of the variants it changed, ordered by variant id so
 * the pages are stable. Null when the save is not in this shop's history.
 */
export async function getLevelSave(
  db: TenantDb,
  batchId: string,
  page: number,
): Promise<{
  save: LevelSave;
  changes: LevelChange[];
  page: number;
  pages: number;
} | null> {
  const first: {
    createdAt: Date;
    scopeKey: string;
    byUserId: string | null;
  } | null = await db.replenishmentLevelChange.findFirst({
    where: { batchId },
    select: { createdAt: true, scopeKey: true, byUserId: true },
  });
  if (!first) return null;
  const variants: number = await db.replenishmentLevelChange.count({
    where: { batchId },
  });
  // A page past the end (an edited link) shows the last page, not an empty one.
  const pages = Math.max(1, Math.ceil(variants / LEVEL_CHANGES_PER_PAGE));
  const current = Math.min(Math.max(1, page), pages);
  const pageIndex = current - 1;
  const [rows, names] = await Promise.all([
    db.replenishmentLevelChange.findMany({
      where: { batchId },
      orderBy: { variantGid: "asc" },
      skip: pageIndex * LEVEL_CHANGES_PER_PAGE,
      take: LEVEL_CHANGES_PER_PAGE,
    }) as Promise<StoredChange[]>,
    scopeNames(db, [first.scopeKey]),
  ]);
  const facts: Array<{
    shopifyGid: string;
    displayName: string | null;
    title: string;
    sku: string | null;
  }> =
    rows.length === 0
      ? []
      : await db.shopifyVariantFact.findMany({
          where: { shopifyGid: { in: rows.map((row) => row.variantGid) } },
          select: {
            shopifyGid: true,
            displayName: true,
            title: true,
            sku: true,
          },
        });
  const byGid = new Map(facts.map((fact) => [fact.shopifyGid, fact]));
  return {
    save: {
      batchId,
      savedAt: first.createdAt,
      scopeKey: first.scopeKey,
      scopeName: names.get(first.scopeKey) ?? null,
      byUserId: first.byUserId,
      variants,
    },
    page: current,
    pages,
    changes: rows.map((row) => {
      const fact = byGid.get(row.variantGid);
      return {
        variantGid: row.variantGid,
        name: fact ? (fact.displayName ?? fact.title) : null,
        sku: fact?.sku ?? null,
        before: {
          minimumQuantity: row.beforeMinimumQuantity,
          shelfLimitQuantity: row.beforeShelfLimitQuantity,
          reorderPointQuantity: row.beforeReorderPointQuantity,
          safetyStockQuantity: row.beforeSafetyStockQuantity,
          leadTimeDays: row.beforeLeadTimeDays,
        },
        after: {
          minimumQuantity: row.afterMinimumQuantity,
          shelfLimitQuantity: row.afterShelfLimitQuantity,
          reorderPointQuantity: row.afterReorderPointQuantity,
          safetyStockQuantity: row.afterSafetyStockQuantity,
          leadTimeDays: row.afterLeadTimeDays,
        },
      };
    }),
  };
}
