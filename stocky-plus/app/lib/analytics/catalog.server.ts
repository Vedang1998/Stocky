/**
 * Current-catalog lookups for reports, from canonical PR5 catalog facts.
 *
 * Only LIVE facts are returned. Identity is always the Shopify GID; SKU,
 * barcode and titles are attributes, never join keys.
 */
import { Prisma } from "@prisma/client";
import type { TenantDb } from "../../tenant/tenant-db.server";
import { toDecimalOrNull, type Decimal } from "./money";
import { localDateOf, type LocalDate } from "./shop-calendar";
import { readShopRows } from "./tenant-read.server";

const PAGE_SIZE = 10_000;

export type CatalogVariant = {
  variantGid: string;
  productGid: string;
  productTitle: string;
  variantTitle: string;
  displayName: string | null;
  sku: string | null;
  barcode: string | null;
  vendor: string | null;
  productType: string | null;
  productStatus: string;
  priceAmount: Decimal;
  priceCurrencyCode: string;
  /** Shop-local creation date; null when Shopify did not report one. */
  createdLocalDate: LocalDate | null;
  inventoryItemGid: string | null;
  tracked: boolean | null;
  /** Shopify unit cost (`InventoryItem.unitCost`); null when absent or unreadable. */
  unitCost: Decimal | null;
  unitCostCurrencyCode: string | null;
  /** Why `unitCost` is null, from `CatalogUnitCostAccess`. */
  unitCostAccess: string | null;
  /** When Shopify last changed the variant; null when it did not say. */
  shopifyUpdatedAt?: Date | null;
  /** The product's featured image; null when it has none. */
  imageUrl?: string | null;
};

type CatalogRow = {
  variantGid: string;
  productGid: string;
  productTitle: string;
  variantTitle: string;
  displayName: string | null;
  sku: string | null;
  barcode: string | null;
  vendor: string | null;
  productType: string | null;
  productStatus: string;
  priceAmount: Decimal;
  priceCurrencyCode: string;
  shopifyCreatedAt: Date | null;
  shopifyUpdatedAt: Date | null;
  inventoryItemGid: string | null;
  tracked: boolean | null;
  unitCost: Decimal | null;
  unitCostCurrencyCode: string | null;
  unitCostAccess: string | null;
  imageUrl: string | null;
};

/** The LIVE variants after `afterGid`, limited to `variantGids` when given. */
function readCatalogPage(
  db: TenantDb,
  afterGid: string,
  variantGids: readonly string[] | null,
): Promise<CatalogRow[]> {
  const only = variantGids
    ? Prisma.sql`AND variant."shopifyGid" = ANY(${variantGids}::text[])`
    : Prisma.empty;
  return readShopRows<CatalogRow>(
    db,
    (reader, shopId) => reader.$queryRaw`
      SELECT
        variant."shopifyGid" AS "variantGid",
        variant."shopifyProductGid" AS "productGid",
        product."title" AS "productTitle",
        variant."title" AS "variantTitle",
        variant."displayName",
        variant."sku",
        variant."barcode",
        product."vendor",
        product."productType",
        product."status"::text AS "productStatus",
        variant."priceAmount",
        variant."currencyCode" AS "priceCurrencyCode",
        variant."shopifyCreatedAt",
        variant."shopifyUpdatedAt",
        item."shopifyGid" AS "inventoryItemGid",
        item."tracked",
        item."unitCostAmount" AS "unitCost",
        item."unitCostCurrencyCode",
        item."unitCostAccess"::text AS "unitCostAccess",
        product."featuredMediaUrl" AS "imageUrl"
      FROM "ShopifyVariantFact" variant
      JOIN "ShopifyProductFact" product
        ON product."shopId" = variant."shopId"
       AND product."shopifyGid" = variant."shopifyProductGid"
       AND product."existenceState" = 'LIVE'
      LEFT JOIN "ShopifyInventoryItemFact" item
        ON item."shopId" = variant."shopId"
       AND item."shopifyVariantGid" = variant."shopifyGid"
       AND item."existenceState" = 'LIVE'
      WHERE variant."shopId" = ${shopId}
        AND variant."existenceState" = 'LIVE'
        AND variant."shopifyGid" > ${afterGid}
        ${only}
      ORDER BY variant."shopifyGid", item."shopifyGid"
      LIMIT ${PAGE_SIZE}
    `,
  );
}

/**
 * LIVE variants with their product and inventory-item attributes, sorted by
 * variant GID. Pass `variantGids` to restrict the lookup; omit it to load the
 * whole catalog. Variants whose product fact is not LIVE are omitted.
 */
export async function loadCatalogVariants(
  db: TenantDb,
  input: { timeZone: string; variantGids?: readonly string[] },
): Promise<CatalogVariant[]> {
  const wanted = input.variantGids ? [...new Set(input.variantGids)] : null;
  if (wanted?.length === 0) return [];

  const variants = new Map<string, CatalogVariant>();
  let afterGid = "";
  for (;;) {
    const page = await readCatalogPage(db, afterGid, wanted);
    for (const { shopifyCreatedAt, unitCost, ...row } of page) {
      // Should the facts ever hold two live items for one variant, the first
      // is taken, the same one every time.
      if (variants.has(row.variantGid)) continue;
      variants.set(row.variantGid, {
        ...row,
        createdLocalDate: shopifyCreatedAt
          ? localDateOf(shopifyCreatedAt, input.timeZone)
          : null,
        unitCost: toDecimalOrNull(unitCost),
      });
    }
    if (page.length < PAGE_SIZE) break;
    afterGid = page[page.length - 1].variantGid;
  }
  return [...variants.values()].sort((a, b) =>
    a.variantGid < b.variantGid ? -1 : a.variantGid > b.variantGid ? 1 : 0,
  );
}

/**
 * "Product - Variant", as Shopify's own `displayName` writes it; the default
 * single variant shows the product only.
 */
export function variantLabel(variant: {
  productTitle: string;
  variantTitle: string;
}): string {
  if (!variant.variantTitle || variant.variantTitle === "Default Title") {
    return variant.productTitle;
  }
  return `${variant.productTitle} - ${variant.variantTitle}`;
}
