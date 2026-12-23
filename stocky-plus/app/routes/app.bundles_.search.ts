import type { LoaderFunctionArgs } from "react-router";
import { searchLiveVariants } from "../services/barcode-lookup.server";
import { requireAdminTenant } from "../tenant/require-admin-tenant.server";

/** A variant the Bundles page can pick, as the browser sees it. */
export type BundleVariantChoice = {
  variantGid: string;
  displayName: string;
  sku: string | null;
  barcode: string | null;
};

/**
 * Resource route for the Bundles page: live variants of the signed-in shop
 * whose name, SKU or barcode contains the typed text, wherever they sit in
 * the catalog. It only finds variants; adding a component still checks the
 * chosen variant against the shop's synced catalog on the server.
 */
export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { db } = await requireAdminTenant({ request });
  const query = new URL(request.url).searchParams.get("q") ?? "";
  const { variants, truncated } = await searchLiveVariants(db, query);
  const items: BundleVariantChoice[] = variants.map(
    ({ variantGid, displayName, sku, barcode }) => ({
      variantGid,
      displayName,
      sku,
      barcode,
    }),
  );
  return { items, truncated };
};
