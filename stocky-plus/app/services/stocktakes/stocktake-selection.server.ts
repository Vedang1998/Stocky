/**
 * Which catalog items a count of one vendor, product type, collection or tag
 * covers, and the values the new count form offers. Read from the synced
 * catalog facts; nothing is asked of Shopify.
 */
import type { TenantDb } from "../../tenant/tenant-db.server";
import {
  MAX_SELECTION_CHOICES,
  selectionLabel,
  type CountSelection,
} from "./stocktake-selection";

const LOOKUP_CHUNK = 2_000;

function chunked<T>(values: readonly T[], size = LOOKUP_CHUNK): T[][] {
  const chunks: T[][] = [];
  for (let start = 0; start < values.length; start += size) {
    chunks.push(values.slice(start, start + size));
  }
  return chunks;
}

export interface CountSelectionChoices {
  vendors: string[];
  productTypes: string[];
  collections: Array<{ id: string; title: string }>;
  /** A list was cut at `MAX_SELECTION_CHOICES`. */
  truncated: boolean;
}

/** The vendors or product types of the live products, by name. */
async function listProductValues(
  db: TenantDb,
  field: "vendor" | "productType",
): Promise<string[]> {
  const rows = (await db.shopifyProductFact.groupBy({
    by: [field],
    where: { existenceState: "LIVE", [field]: { not: null } },
    orderBy: { [field]: "asc" },
    take: MAX_SELECTION_CHOICES + 1,
  })) as Array<Record<string, string | null>>;
  // Shopify stores a product without a vendor or type as an empty text.
  return rows.flatMap((row) => (row[field] ? [row[field]] : []));
}

/** The vendors, product types and collections a count can be started for. */
export async function listCountSelectionChoices(
  db: TenantDb,
): Promise<CountSelectionChoices> {
  const [vendors, productTypes, memberships] = await Promise.all([
    listProductValues(db, "vendor"),
    listProductValues(db, "productType"),
    db.shopifyProductCollectionMembership.groupBy({
      by: ["shopifyCollectionGid", "collectionTitleSnapshot"],
      orderBy: [
        { collectionTitleSnapshot: "asc" },
        { shopifyCollectionGid: "asc" },
      ],
      take: MAX_SELECTION_CHOICES + 1,
    }) as Promise<
      Array<{ shopifyCollectionGid: string; collectionTitleSnapshot: string }>
    >,
  ]);
  // A collection renamed between two products' syncs has two titles for a while; one row is kept.
  const collections = new Map<string, string>();
  for (const row of memberships) {
    if (!collections.has(row.shopifyCollectionGid)) {
      collections.set(row.shopifyCollectionGid, row.collectionTitleSnapshot);
    }
  }
  const cut = <T>(values: T[]) => values.slice(0, MAX_SELECTION_CHOICES);
  return {
    vendors: cut(vendors),
    productTypes: cut(productTypes),
    collections: cut([...collections].map(([id, title]) => ({ id, title }))),
    truncated: [vendors, productTypes, memberships].some(
      (list) => list.length > MAX_SELECTION_CHOICES,
    ),
  };
}

export interface SelectedItems {
  /** "vendor Acme": how the selection is named to the merchant. */
  label: string;
  /** Live variants of the live products the selection covers. */
  variantIds: Set<string>;
}

async function selectedProducts(
  db: TenantDb,
  selection: CountSelection,
): Promise<{ label: string; productIds: string[] }> {
  if (selection.kind === "COLLECTION") {
    const members = (await db.shopifyProductCollectionMembership.findMany({
      where: { shopifyCollectionGid: selection.value },
      select: { shopifyProductGid: true, collectionTitleSnapshot: true },
      orderBy: { shopifyProductGid: "asc" },
    })) as Array<{
      shopifyProductGid: string;
      collectionTitleSnapshot: string;
    }>;
    const live = new Set<string>();
    for (const part of chunked(members.map((m) => m.shopifyProductGid))) {
      const rows = (await db.shopifyProductFact.findMany({
        where: { shopifyGid: { in: part }, existenceState: "LIVE" },
        select: { shopifyGid: true },
      })) as Array<{ shopifyGid: string }>;
      for (const row of rows) live.add(row.shopifyGid);
    }
    return {
      // An ID that is no collection of this shop is named as it was sent.
      label: selectionLabel(
        "COLLECTION",
        members[0]?.collectionTitleSnapshot ?? selection.value,
      ),
      productIds: [...live],
    };
  }
  const where =
    selection.kind === "VENDOR"
      ? { vendor: selection.value }
      : selection.kind === "PRODUCT_TYPE"
        ? { productType: selection.value }
        : { tags: { has: selection.value } };
  const rows = (await db.shopifyProductFact.findMany({
    where: { ...where, existenceState: "LIVE" },
    select: { shopifyGid: true },
  })) as Array<{ shopifyGid: string }>;
  return {
    label: selectionLabel(selection.kind, selection.value),
    productIds: rows.map((row) => row.shopifyGid),
  };
}

/** The variants a selection covers, in this shop's synced catalog. */
export async function findSelectedItems(
  db: TenantDb,
  selection: CountSelection,
): Promise<SelectedItems> {
  const { label, productIds } = await selectedProducts(db, selection);
  const variantIds = new Set<string>();
  for (const part of chunked(productIds)) {
    const rows = (await db.shopifyVariantFact.findMany({
      where: { shopifyProductGid: { in: part }, existenceState: "LIVE" },
      select: { shopifyGid: true },
    })) as Array<{ shopifyGid: string }>;
    for (const row of rows) variantIds.add(row.shopifyGid);
  }
  return { label, variantIds };
}
