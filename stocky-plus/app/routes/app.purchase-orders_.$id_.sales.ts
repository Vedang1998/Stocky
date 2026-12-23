import type {
  ClientLoaderFunctionArgs,
  LoaderFunctionArgs,
} from "react-router";
import type { LineSalesRead } from "../lib/purchasing/line-numbers";
import { PurchasingError } from "../services/purchasing/errors";
import { loadLineSales } from "../services/purchasing/line-insights.server";
import { readShopProfile } from "../services/purchasing/shop-profile.server";
import { readShopReportingProfile } from "../tenant/bootstrap.server";
import { requireAdminTenant } from "../tenant/require-admin-tenant.server";

/**
 * Resource route: recent sales of the products on a purchase order. The order
 * page asks for them once it is open. Ninety days of orders can take longer
 * than a page response may (`streamTimeout` in entry.server.tsx), and a change
 * to the order does not change them.
 */
export const loader = async ({ request, params }: LoaderFunctionArgs) => {
  const { admin, tenant, db } = await requireAdminTenant({ request, params });
  const { ianaTimezone, installedAt } = await readShopReportingProfile(tenant);
  return loadLineSales(db, params.id ?? "", {
    // Stored with the first order sync; until then, ask Shopify.
    timeZone: ianaTimezone ?? (await readShopProfile(admin)).ianaTimezone,
    installedAt,
  }).catch((error: unknown) => {
    if (error instanceof PurchasingError && error.code === "not_found") {
      throw new Response("Purchase order not found", { status: 404 });
    }
    throw error;
  });
};

/** A failed read is an answer, so that it never replaces the order page. */
export async function clientLoader({
  serverLoader,
}: ClientLoaderFunctionArgs): Promise<LineSalesRead | "failed"> {
  try {
    return await serverLoader<typeof loader>();
  } catch (error) {
    console.error("Recent sales not read", error);
    return "failed";
  }
}

/** A save on the order page asks again itself when a product was added. */
export const shouldRevalidate = () => false;
