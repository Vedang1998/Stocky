import type { LoaderFunctionArgs } from "react-router";
import { searchLiveVariants } from "../services/barcode-lookup.server";
import {
  findVariantsByCode,
  variantsMatchingCode,
} from "../services/inventory-writes/variant-items.server";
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
    candidates.length > 0 ? await findVariantsByCode(db, candidates) : [];
  const items = variants.map(
    ({ variantGid, displayName, variantTitle, sku, barcode }): AdjustmentSearchItem => {
      const unique = [sku, barcode].find(
        (code): code is string =>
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
