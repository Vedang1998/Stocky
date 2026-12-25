import type { LoaderFunctionArgs } from "react-router";
import { csvDownloadResponse } from "../lib/csv.server";
import { readShopTimeZone } from "../services/inventory-writes/shop-clock.server";
import { shopDay } from "../services/inventory-writes/shop-time";
import {
  exportSupplierProducts,
  exportSuppliers,
} from "../services/purchasing/supplier-export.server";
import { requireAdminTenant } from "../tenant/require-admin-tenant.server";

/**
 * Resource route: the suppliers as CSV, or with `file=products` what they
 * supply, of one `supplier` or of all. Like every download it needs no plan,
 * so a merchant who leaves can take the records along.
 */
export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { db, tenant } = await requireAdminTenant({ request });
  const params = new URL(request.url).searchParams;
  const products = params.get("file") === "products";

  const [{ csv, truncated }, timeZone] = await Promise.all([
    products ? exportSupplierProducts(db, params.get("supplier")) : exportSuppliers(db),
    readShopTimeZone(tenant),
  ]);
  const response = csvDownloadResponse(
    csv,
    `${products ? "supplier-products" : "suppliers"}-${shopDay(new Date(), timeZone)}.csv`,
  );
  if (truncated) response.headers.set("X-Report-Truncated", "true");
  return response;
};
