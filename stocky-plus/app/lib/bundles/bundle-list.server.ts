/**
 * The mapped bundles, a page at a time: a store can map thousands of them,
 * and the page draws a table for each.
 */
import type { Prisma } from "@prisma/client";
import type { TenantDb } from "../../tenant/tenant-db.server";
import { likeLiteral } from "../like-literal";

export const BUNDLE_PAGE_SIZE = 25;

/** Most variants one query names, well under PostgreSQL's parameter limit. */
const LOOKUP_CHUNK = 5_000;

export interface BundleComponent {
  id: string;
  bundleVariantId: string;
  componentVariantId: string;
  quantity: Prisma.Decimal;
}

export interface NamedVariant {
  shopifyVariantId: string;
  title: string;
}

export interface BundleList {
  /** Every component of the page's bundles, bundle by bundle. */
  components: BundleComponent[];
  /** Names of the variants those components name, where the catalog has one. */
  variants: NamedVariant[];
  page: number;
  hasNextPage: boolean;
}

/**
 * The bundles a search finds: the text is part of the name, SKU or barcode
 * of the bundle itself or of one of its components. The catalog is asked only
 * about variants that are mapped, so a broad word is not cut short by all the
 * other items it matches.
 */
async function searchBundleIds(db: TenantDb, search: string): Promise<string[]> {
  const mapped = (await db.bomComponent.findMany({
    select: { bundleVariantId: true, componentVariantId: true },
  })) as Array<Pick<BundleComponent, "bundleVariantId" | "componentVariantId">>;
  const mappedIds = [
    ...new Set(mapped.flatMap((row) => [row.bundleVariantId, row.componentVariantId])),
  ];

  const contains = { contains: likeLiteral(search), mode: "insensitive" } as const;
  const found = new Set<string>();
  for (let start = 0; start < mappedIds.length; start += LOOKUP_CHUNK) {
    const rows = (await db.shopifyVariantFact.findMany({
      where: {
        shopifyGid: { in: mappedIds.slice(start, start + LOOKUP_CHUNK) },
        OR: [{ displayName: contains }, { sku: contains }, { barcode: contains }],
      },
      select: { shopifyGid: true },
    })) as Array<{ shopifyGid: string }>;
    for (const row of rows) found.add(row.shopifyGid);
  }
  return [
    ...new Set(
      mapped
        .filter((row) => found.has(row.bundleVariantId) || found.has(row.componentVariantId))
        .map((row) => row.bundleVariantId),
    ),
  ].sort();
}

/** The bundle variants of one page, and one more when there is a next page. */
async function pageOfBundleIds(
  db: TenantDb,
  search: string,
  page: number,
): Promise<string[]> {
  const skip = (page - 1) * BUNDLE_PAGE_SIZE;
  if (search) {
    return (await searchBundleIds(db, search)).slice(skip, skip + BUNDLE_PAGE_SIZE + 1);
  }
  const groups = (await db.bomComponent.groupBy({
    by: ["bundleVariantId"],
    orderBy: { bundleVariantId: "asc" },
    skip,
    take: BUNDLE_PAGE_SIZE + 1,
  })) as Array<{ bundleVariantId: string }>;
  return groups.map((group) => group.bundleVariantId);
}

async function readNames(
  db: TenantDb,
  variantIds: readonly string[],
): Promise<NamedVariant[]> {
  if (variantIds.length === 0) return [];
  const [cached, facts] = await Promise.all([
    db.shopifyVariantCache.findMany({
      where: { shopifyVariantId: { in: variantIds } },
      select: { shopifyVariantId: true, title: true },
    }) as Promise<NamedVariant[]>,
    db.shopifyVariantFact.findMany({
      where: { shopifyGid: { in: variantIds } },
      select: { shopifyGid: true, displayName: true },
    }) as Promise<Array<{ shopifyGid: string; displayName: string | null }>>,
  ]);
  const fullNames = new Map(facts.map((fact) => [fact.shopifyGid, fact.displayName]));
  return cached.map(({ shopifyVariantId, title }) => ({
    shopifyVariantId,
    title: fullNames.get(shopifyVariantId) || title,
  }));
}

export async function listBundles(
  db: TenantDb,
  {
    bundleVariantId,
    search,
    page,
  }: {
    /** Only this bundle, whatever the search and the page say. */
    bundleVariantId?: string | null;
    search: string;
    page: number;
  },
): Promise<BundleList> {
  const ids = bundleVariantId
    ? [bundleVariantId]
    : await pageOfBundleIds(db, search, page);
  const shown = ids.slice(0, BUNDLE_PAGE_SIZE);
  const components =
    shown.length === 0
      ? []
      : ((await db.bomComponent.findMany({
          where: { bundleVariantId: { in: shown } },
          orderBy: [{ bundleVariantId: "asc" }, { componentVariantId: "asc" }],
          select: {
            id: true,
            bundleVariantId: true,
            componentVariantId: true,
            quantity: true,
          },
        })) as BundleComponent[]);
  return {
    components,
    variants: await readNames(db, [
      ...new Set(components.flatMap((c) => [c.bundleVariantId, c.componentVariantId])),
    ]),
    page,
    hasNextPage: ids.length > BUNDLE_PAGE_SIZE,
  };
}
