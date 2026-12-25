/**
 * Lines for a purchase order from a CSV file: one row per product, found by
 * variant ID, barcode or SKU, with a quantity and optionally a unit cost.
 * The whole file is checked before anything is added, so a file with any bad
 * row adds nothing. The lines CSV this app exports can be imported; its
 * discounts, taxes and notes are not read, and the result says so.
 */
import { Prisma } from "@prisma/client";
import type { TenantDb } from "../../tenant/tenant-db.server";
import type { AdminGraphQLClient } from "../shopify-gql.server";
import type { PurchasingActor } from "./actor.server";
import {
  columnIndexes,
  costReader,
  CURRENCY_COLUMN,
  currencyProblem,
  matchVariants,
  parseWholeNumber,
  problemMessage,
  PRODUCT_COLUMN_NAMES,
  readCsvRecords,
  readProductRows,
  unreadCostNotice,
  unreadLineColumnsNotice,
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
  ...CURRENCY_COLUMN,
} as const;


type ImportRow = ProductRef & {
  quantity: number;
  unitCost: Prisma.Decimal | null;
  /** The currency the row gives for its cost. */
  currency: string | null;
};

export type LineImportResult = {
  rows: number;
  added: number;
  merged: number;
  missingCostVariantGids: string[];
  /** Says that a price column was not read; null when there is none. */
  unreadCost: string | null;
  /** Says which filled discount, tax and note columns were not read; null when there are none. */
  unreadColumns: string | null;
};

function parseRows(csv: string): {
  rows: ImportRow[];
  problems: string[];
} {
  const records = readCsvRecords(csv);
  if (records[0] && columnIndexes(records[0], COLUMN_NAMES).quantity === undefined) {
    throw invalidInput("The file needs a Quantity column.");
  }
  const readCost = costReader(
    csv,
    records,
    COLUMN_NAMES.unitCost,
    MAX_LINE_UNIT_COST,
    "the unit cost must be a number such as 12.50, with at most 4 decimals.",
  );
  return readProductRows(records, COLUMN_NAMES, (line, cell) => {
    const quantityText = cell("quantity");
    const quantity =
      quantityText === null ? null : parseWholeNumber(quantityText, 1, MAX_ORDER_QUANTITY);
    if (quantity === null) {
      return `Row ${line}: the quantity must be a whole number from 1 to ${MAX_ORDER_QUANTITY.toLocaleString("en-US")}.`;
    }
    const costText = cell("unitCost");
    if (costText === null) return { quantity, unitCost: null, currency: null };
    const unitCost = readCost(line, costText);
    return typeof unitCost === "string" ? unitCost : { quantity, unitCost, currency: cell("currency") };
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
  const { rows, problems } = parseRows(csv);
  if (problems.length > 0) throw invalidInput(problemMessage(problems));
  if (rows.length === 0) throw invalidInput("The file has no rows to import.");
  if (rows.length > MAX_LINES_PER_ORDER) {
    throw invalidInput(`A file can have at most ${MAX_LINES_PER_ORDER} rows.`);
  }

  const order: { currency: string } | null = await db.purchaseOrder.findFirst({
    where: { id: purchaseOrderId },
    select: { currency: true },
  });
  // An unknown order is reported when its lines are added.
  if (order) problems.push(...rows.flatMap((row) => currencyProblem(row, order.currency) ?? []));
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
  return {
    rows: rows.length,
    ...result,
    unreadCost: unreadCostNotice(csv, COLUMN_NAMES.unitCost, "Enter the unit costs on the lines."),
    unreadColumns: unreadLineColumnsNotice(csv),
  };
}
