import type { LoaderFunctionArgs } from "react-router";
import { searchLiveVariants } from "../services/barcode-lookup.server";
import { requireAdminTenant } from "../tenant/require-admin-tenant.server";

/** An item the Adjustments page can add to its list, as the browser sees it. */
export type AdjustmentSearchItem = {
  variantGid: string;
  displayName: string;
  sku: string | null;
  barcode: string | null;
};

/**
 * Resource route for the Adjustments page: live products of the signed-in
 * shop whose name, SKU or barcode contains the typed text. It only finds
 * items; the adjustment itself still resolves each line on the server.
 */
export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { db } = await requireAdminTenant({ request });
  const query = new URL(request.url).searchParams.get("q") ?? "";
  const { variants, truncated } = await searchLiveVariants(db, query);
  return {
    items: variants.map(
      ({ variantGid, displayName, sku, barcode }): AdjustmentSearchItem => ({
        variantGid,
        displayName,
        sku,
        barcode,
      }),
    ),
    truncated,
  };
};
