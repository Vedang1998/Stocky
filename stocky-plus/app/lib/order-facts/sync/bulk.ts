import type { CatalogAdminReadClient } from "../../catalog-facts/admin-read";
import { submitCatalogFactBulkOperation } from "../../catalog-facts/ingest/bulk-operation-submitter";
import { ORDER_FACTS_D_BULK_A_ORDERS_LINES } from "./bulk-a-query";

/**
 * Starts Shopify's export of orders and their lines, through the audited
 * catalog submitter.
 *
 * It takes no query: the only text it can send is the one below. The unit
 * tests check that text against Shopify's schema and bulk rules
 * (`bulk-gates.ts`), so an invalid export cannot be released. The check does
 * not run here because the schema is a generated file that the deployed app
 * does not have.
 */
export async function submitOrderFactsBulkA(
  admin: CatalogAdminReadClient,
): Promise<{ id: string; status: string }> {
  return submitCatalogFactBulkOperation(
    admin,
    ORDER_FACTS_D_BULK_A_ORDERS_LINES,
  );
}
