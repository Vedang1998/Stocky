/**
 * Lines for a purchase order from a CSV file: one row per product, found by
 * variant ID, barcode or SKU, with a quantity and optionally a unit cost.
 * The whole file is checked before anything is added, so a file with any bad
 * row adds nothing. The lines CSV this app exports can be imported as is.
 */
import { Prisma } from "@prisma/client";
import type { TenantDb } from "../../tenant/tenant-db.server";
import type { AdminGraphQLClient } from "../shopify-gql.server";
import type { PurchasingActor } from "./actor.server";
import {
  columnIndexes,
  matchVariants,
  parseUnitCost,
  parseWholeNumber,
  problemMessage,
  PRODUCT_COLUMN_NAMES,
  readCsvRecords,
  readProductRows,
  type ProductRef,
} from "./csv-import.server";
import { invalidInput } from "./errors";
import {
  addPurchaseOrderLines,
  MAX_LINE_UNIT_COST,
  MAX_LINES_PER_ORDER,
  MAX_ORDER_QUANTITY,
  type DraftLineInput,
} from "./purchase-orders.server";

const COLUMN_NAMES = {
  ...PRODUCT_COLUMN_NAMES,
  quantity: ["quantity", "qty", "ordered", "order quantity"],
  unitCost: ["unit cost", "cost"],
} as const;


type ImportRow = ProductRef & {
  quantity: number;
  unitCost: Prisma.Decimal | null;
};

export type LineImportResult = {
  rows: number;
  added: number;
  merged: number;
  missingCostVariantGids: string[];
};

function parseRows(records: string[][]): {
  rows: ImportRow[];
  problems: string[];
} {
  if (records[0] && columnIndexes(records[0], COLUMN_NAMES).quantity === undefined) {
    throw invalidInput("The file needs a Quantity column.");
  }
  return readProductRows(records, COLUMN_NAMES, (line, cell) => {
    const quantityText = cell("quantity");
    const quantity =
      quantityText === null ? null : parseWholeNumber(quantityText, 1, MAX_ORDER_QUANTITY);
    if (quantity === null) {
      return `Row ${line}: the quantity must be a whole number from 1 to ${MAX_ORDER_QUANTITY.toLocaleString("en-US")}.`;
    }
    const costText = cell("unitCost");
    if (costText === null) return { quantity, unitCost: null };
    if (!/^\d{1,6}(?:\.\d{1,4})?$/.test(costText)) {
      return `Row ${line}: the unit cost must be a number such as 12.50, with at most 4 decimals.`;
    }
    const unitCost = parseUnitCost(costText, MAX_LINE_UNIT_COST);
    if (unitCost === null) return `Row ${line}: the unit cost is too large.`;
    return { quantity, unitCost };
  });
}

/**
 * Check every row of a lines file, then add them to the purchase order in one
 * step at the version the merchant saw.
 */
export async function importPurchaseOrderLines(
  db: TenantDb,
  actor: PurchasingActor,
  purchaseOrderId: string,
  expectedVersion: number,
  csv: string,
  options: { admin?: AdminGraphQLClient } = {},
): Promise<LineImportResult> {
  const { rows, problems } = parseRows(readCsvRecords(csv));
  if (problems.length > 0) throw invalidInput(problemMessage(problems));
  if (rows.length === 0) throw invalidInput("The file has no rows to import.");
  if (rows.length > MAX_LINES_PER_ORDER) {
    throw invalidInput(`A file can have at most ${MAX_LINES_PER_ORDER} rows.`);
  }

  const variants = await matchVariants(db, rows, problems, options);
  if (problems.length > 0) throw invalidInput(problemMessage(problems));
  const lines: DraftLineInput[] = rows.map((row) => ({
    variantGid: variants.get(row.line)!,
    quantity: row.quantity,
    unitCost: row.unitCost,
  }));

  const result = await addPurchaseOrderLines(
    db,
    actor,
    purchaseOrderId,
    expectedVersion,
    lines,
    options,
  );
  return { rows: rows.length, ...result };
}
