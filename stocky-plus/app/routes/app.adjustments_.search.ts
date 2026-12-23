import type { LoaderFunctionArgs } from "react-router";
import { searchLiveVariants } from "../services/barcode-lookup.server";
import {
  variantsMatchingCode,
  type CatalogVariant,
} from "../services/inventory-writes/variant-items.server";
import type { TenantDb } from "../tenant/tenant-db.server";
import { requireAdminTenant } from "../tenant/require-admin-tenant.server";

/** An item the Adjustments page can add to its list, as the browser sees it. */
export type AdjustmentSearchItem = {
  variantGid: string;
  /**
   * What the Items line holds for this product: its SKU or barcode when that
   * names only this variant in the shop, otherwise its variant ID.
   */
  code: string;
  displayName: string;
  variantTitle: string;
  sku: string | null;
  barcode: string | null;
};

/** A code that survives being typed as a line: not empty, no edge spaces, no separators. */
const usable = (code: string | null): code is string =>
  code !== null && code !== "" && code === code.trim() && !/[\t,;\n]/.test(code);

/**
 * The most rows one search reads to check its codes. A placeholder SKU or
 * barcode that thousands of variants share would otherwise be read in full on
 * every search. Well above the 40 codes a search can offer.
 */
const MAX_CODE_ROWS = 100;

/**
 * Every variant any of `codes` names, or null when there are more than
 * MAX_CODE_ROWS. A search that finds too many cannot say a code names only
 * one variant, so it falls back to variant IDs, which always do.
 */
async function variantsNamedBy(
  db: TenantDb,
  codes: readonly string[],
): Promise<CatalogVariant[] | null> {
  const wanted = [...new Set(codes)];
  const rows = (await db.shopifyVariantCache.findMany({
    where: {
      OR: [
        { sku: { in: wanted } },
        { barcode: { in: wanted } },
        { shopifyVariantId: { in: wanted } },
      ],
    },
    select: {
      shopifyVariantId: true,
      title: true,
      sku: true,
      barcode: true,
      inventoryItemId: true,
    },
    take: MAX_CODE_ROWS + 1,
  })) as CatalogVariant[];
  return rows.length > MAX_CODE_ROWS ? null : rows;
}

/**
 * Resource route for the Adjustments page: live products of the signed-in
 * shop whose name, SKU or barcode contains the typed text. It only finds
 * items; the adjustment itself still resolves each line on the server.
 */
export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { db } = await requireAdminTenant({ request });
  const query = new URL(request.url).searchParams.get("q") ?? "";
  const { variants, truncated } = await searchLiveVariants(db, query);
  const candidates = variants.flatMap(({ sku, barcode }) =>
    [sku, barcode].filter((code): code is string => usable(code)),
  );
  const catalog =
    candidates.length > 0 ? await variantsNamedBy(db, candidates) : [];
  const items = variants.map(
    ({ variantGid, displayName, variantTitle, sku, barcode }): AdjustmentSearchItem => {
      const unique = [sku, barcode].find(
        (code): code is string =>
          catalog !== null &&
          usable(code) &&
          variantsMatchingCode(catalog, code).length === 1 &&
          variantsMatchingCode(catalog, code)[0].shopifyVariantId === variantGid,
      );
      return {
        variantGid,
        code: unique ?? variantGid,
        displayName,
        variantTitle,
        sku,
        barcode,
      };
    },
  );
  return { items, truncated };
};
