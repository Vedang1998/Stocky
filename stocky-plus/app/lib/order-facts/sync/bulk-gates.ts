/**
 * The two checks an order export must pass before it is released: Shopify's
 * Admin schema, and Shopify's bulk operation rules. For tests only, because
 * the schema file comes from `npm run graphql-codegen` and is not deployed.
 */
import { evaluateBulkOperationRules } from "../admin-read/bulk-operation-rules";
import {
  loadGeneratedAdmin202607Schema,
  validateQueryAgainstAdminSchema,
} from "../admin-read/bulk-query-schema";

/** Why Shopify would refuse this bulk query; empty when it would not. */
export function orderFactsBulkProblems(innerQuery: string): string[] {
  const { schema } = loadGeneratedAdmin202607Schema();
  const invalid = validateQueryAgainstAdminSchema(schema, innerQuery).map(
    (error) => error.message,
  );
  const rules = evaluateBulkOperationRules(schema, innerQuery);
  if (rules.eligible) return invalid;
  return [...invalid, ...rules.reasons];
}
