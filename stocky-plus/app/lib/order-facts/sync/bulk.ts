import type { CatalogAdminReadClient } from "../../catalog-facts/admin-read";
import { submitCatalogFactBulkOperation } from "../../catalog-facts/ingest/bulk-operation-submitter";
import { recentOrdersBulkAQuery } from "./bulk-a-query";

/**
 * Starts Shopify's export of the recent orders and their lines, through the
 * audited catalog submitter. `importStartedAt` decides which days are recent.
 *
 * It takes no query: only the start date in the text below can differ. The unit
 * tests check that text against Shopify's schema and bulk rules
 * (`bulk-gates.ts`), so an invalid export cannot be released. The check does
 * not run here because the schema is a generated file that the deployed app
 * does not have.
 */
export async function submitOrderFactsBulkA(
  admin: CatalogAdminReadClient,
  importStartedAt: Date,
): Promise<{ id: string; status: string }> {
  return submitCatalogFactBulkOperation(
    admin,
    recentOrdersBulkAQuery(importStartedAt),
  );
}
