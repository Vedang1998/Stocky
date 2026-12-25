/**
 * Whether a Stocky export looks like it is from another store. Shopify's IDs
 * are never shared between stores, so an export that names products of which
 * ProPo knows none here is from another store, or ProPo has not read this
 * store's products yet. Either way, importing it adds suppliers and purchase
 * orders without a single product they belong to.
 */
import type { TenantDb } from "../../tenant/tenant-db.server";
import type { StockyExport } from "./stocky-export.server";

const LOOKUP_CHUNK = 500;

type ProductRows = Pick<
  StockyExport,
  "supplierProducts" | "variantLevels" | "locationLevels" | "averageCosts"
>;

/**
 * How many products the export names when ProPo knows none of them in this
 * store, deleted ones included; 0 when it knows one. Purchase orders are not
 * asked: old ones name products that are long gone.
 */
export async function countUnknownProducts(db: TenantDb, data: ProductRows): Promise<number> {
  const named = [
    ...new Set(
      [data.supplierProducts, data.variantLevels, data.locationLevels, data.averageCosts].flatMap(
        (rows) => rows.map((row) => row.variantGid),
      ),
    ),
  ];
  for (let i = 0; i < named.length; i += LOOKUP_CHUNK) {
    const known = await db.shopifyVariantFact.findFirst({
      where: { shopifyGid: { in: named.slice(i, i + LOOKUP_CHUNK) } },
      select: { shopifyGid: true },
    });
    if (known) return 0;
  }
  return named.length;
}
