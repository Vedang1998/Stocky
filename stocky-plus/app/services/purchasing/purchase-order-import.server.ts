/**
 * Purchase orders from a CSV file: one row per line, grouped into orders by
 * an order reference. For shops moving from a spreadsheet or another app.
 *
 * Each order names an existing supplier and a destination by name; each line
 * a product by variant ID, barcode or SKU, with a quantity and optionally a
 * unit cost. The whole file is checked before any order is made. Orders are
 * created as drafts one by one. Each keeps the file's PO number as its
 * supplier order number and is keyed by that number and its supplier, so an
 * order already imported is reported instead of made again, whether the file
 * is the same or has changed since.
 */
import { createHash } from "node:crypto";
import { Prisma } from "@prisma/client";
import { parseCalendarDate } from "../../lib/purchasing/form-input";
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
  type ProductRef,
} from "./csv-import.server";
import { invalidInput, PurchasingError } from "./errors";
import { listLocations } from "./locations.server";
import {
  createPurchaseOrderDraft,
  MAX_LINE_UNIT_COST,
  MAX_LINES_PER_ORDER,
  MAX_ORDER_QUANTITY,
} from "./purchase-orders.server";

/** Orders accepted in one file. */
export const MAX_IMPORTED_ORDERS = 200;
const MAX_ROWS = 10_000;
const MAX_REFERENCE = 64;
const MAX_NOTES = 2000;

const COLUMN_NAMES = {
  ...PRODUCT_COLUMN_NAMES,
  order: ["po", "po number", "order", "order reference", "reference", "purchase order"],
  supplier: ["supplier", "supplier name"],
  destination: ["destination", "location", "ship to"],
  quantity: ["quantity", "qty", "ordered", "order quantity"],
  unitCost: ["unit cost", "cost"],
  ...CURRENCY_COLUMN,
  expectedOn: ["expected", "expected date", "expected on"],
  notes: ["notes", "note"],
} as const;

type Fields = {
  order: string;
  supplier: string;
  destination: string | null;
  quantity: number;
  unitCost: Prisma.Decimal | null;
  /** The currency the row gives for its cost. */
  currency: string | null;
  expectedOn: Date | null;
  notes: string | null;
};

type ImportRow = ProductRef & Fields;

type OrderGroup = {
  reference: string;
  rows: ImportRow[];
};

export type PurchaseOrderImportResult = {
  /** In file order; `reference` is the PO number in the file. */
  orders: Array<{ id: string; poNumber: string; reference: string; created: boolean }>;
  created: number;
  alreadyImported: number;
  /** Lines with no cost in the file or on file, added at zero. */
  missingCostLines: number;
  /** Says that a price column was not read; null when there is none. */
  unreadCost: string | null;
};

function parseRows(csv: string, records: string[][]): { rows: ImportRow[]; problems: string[] } {
  if (records[0]) {
    const columns = columnIndexes(records[0], COLUMN_NAMES);
    for (const [column, label] of [
      ["order", "PO number"],
      ["supplier", "Supplier"],
      ["quantity", "Quantity"],
    ] as const) {
      if (columns[column] === undefined) throw invalidInput(`The file needs a ${label} column.`);
    }
  }
  const readCost = costReader(
    csv,
    records,
    COLUMN_NAMES.unitCost,
    MAX_LINE_UNIT_COST,
    "the unit cost must be a number such as 12.50, with at most 4 decimals.",
  );
  return readProductRows(records, COLUMN_NAMES, (line, cell): Fields | string => {
    const order = cell("order");
    if (order === null) return `Row ${line}: give the PO number the line belongs to.`;
    if (order.length > MAX_REFERENCE) return `Row ${line}: the PO number is too long.`;
    const supplier = cell("supplier");
    if (supplier === null) return `Row ${line}: give the supplier.`;
    const quantityText = cell("quantity");
    const quantity =
      quantityText === null ? null : parseWholeNumber(quantityText, 1, MAX_ORDER_QUANTITY);
    if (quantity === null) {
      return `Row ${line}: the quantity must be a whole number from 1 to ${MAX_ORDER_QUANTITY.toLocaleString("en-US")}.`;
    }
    const costText = cell("unitCost");
    const unitCost = costText === null ? null : readCost(line, costText);
    if (typeof unitCost === "string") return unitCost;
    const expectedText = cell("expectedOn");
    const expectedOn = expectedText === null ? null : parseCalendarDate(expectedText);
    if (expectedText !== null && expectedOn === null) {
      return `Row ${line}: the expected date must be written as YYYY-MM-DD.`;
    }
    const notes = cell("notes");
    if ((notes?.length ?? 0) > MAX_NOTES) return `Row ${line}: the notes are too long.`;
    return {
      order,
      supplier,
      destination: cell("destination"),
      quantity,
      unitCost,
      currency: unitCost === null ? null : cell("currency"),
      expectedOn,
      notes,
    };
  });
}

function lower(text: string): string {
  return text.toLocaleLowerCase("en-US");
}

/** Order-wide fields, with how a difference reads and whether letter case counts when rows are compared. */
const ORDER_FIELDS = [
  ["supplier", "a different supplier", false],
  ["destination", "a different destination", false],
  ["expectedOn", "a different expected date", true],
  ["notes", "different notes", true],
] as const;

function comparable(value: string | Date, caseMatters: boolean): string | number {
  if (value instanceof Date) return value.getTime();
  return caseMatters ? value : lower(value);
}

/** An imported order as the merchant reads it: ProPo's number, then the file's. */
export function orderLabel(order: { poNumber: string; reference: string }): string {
  return `${order.poNumber} (${order.reference})`;
}

/**
 * Rows grouped by PO number, ignoring letter case, in the order each number
 * first appears. Rows of one order must agree on its order-wide fields.
 */
function groupOrders(rows: ImportRow[], problems: string[]): OrderGroup[] {
  const groups = new Map<string, OrderGroup>();
  for (const row of rows) {
    const key = lower(row.order);
    const group = groups.get(key) ?? { reference: row.order, rows: [] };
    for (const [field, difference, caseMatters] of ORDER_FIELDS) {
      const value = row[field];
      const first = group.rows.find((earlier) => earlier[field] !== null);
      if (
        value !== null &&
        first &&
        comparable(value, caseMatters) !== comparable(first[field]!, caseMatters)
      ) {
        problems.push(
          `Row ${row.line}: PO ${group.reference} has ${difference} from row ${first.line}.`,
        );
      }
    }
    group.rows.push(row);
    groups.set(key, group);
  }
  for (const group of groups.values()) {
    if (group.rows.length > MAX_LINES_PER_ORDER) {
      problems.push(`PO ${group.reference} has more than ${MAX_LINES_PER_ORDER} lines.`);
    }
  }
  return [...groups.values()];
}

/** Active suppliers by lower-cased name. */
async function suppliersByName(
  db: TenantDb,
  names: string[],
): Promise<Map<string, { id: string; currency: string }>> {
  const rows: Array<{ id: string; name: string; currency: string }> = await db.supplier.findMany({
    where: { status: "ACTIVE", name: { in: names, mode: "insensitive" } },
    select: { id: true, name: true, currency: true },
  });
  return new Map(rows.map((row) => [lower(row.name), row]));
}

/** The first non-empty value of a field across an order's rows. */
function firstOf<K extends "destination" | "expectedOn" | "notes">(
  group: OrderGroup,
  field: K,
): ImportRow[K] | null {
  return group.rows.find((row) => row[field] !== null)?.[field] ?? null;
}

/**
 * Check every row of a purchase orders file, then create one draft per PO
 * number. Returns the drafts in file order.
 */
export async function importPurchaseOrders(
  db: TenantDb,
  actor: PurchasingActor,
  csv: string,
  options: { admin?: AdminGraphQLClient; today?: string | null } = {},
): Promise<PurchaseOrderImportResult> {
  const records = readCsvRecords(csv);
  // The header plus at most MAX_ROWS lines (blank ones count here).
  if (records.length > MAX_ROWS + 1) {
    throw invalidInput(`A file can have at most ${MAX_ROWS.toLocaleString("en-US")} rows.`);
  }
  const { rows, problems } = parseRows(csv, records);
  if (problems.length > 0) throw invalidInput(problemMessage(problems));
  if (rows.length === 0) throw invalidInput("The file has no rows to import.");
  const groups = groupOrders(rows, problems);
  if (groups.length > MAX_IMPORTED_ORDERS) {
    throw invalidInput(
      `A file can have at most ${MAX_IMPORTED_ORDERS} purchase orders. Split it and import each part.`,
    );
  }

  const [suppliers, locations, variants] = await Promise.all([
    suppliersByName(db, [...new Set(groups.map((group) => group.rows[0]!.supplier))]),
    listLocations(db, options.admin),
    matchVariants(db, rows, problems, options),
  ]);
  const active = locations.filter((location) => location.isActive);
  const locationByName = new Map(active.map((location) => [lower(location.name), location.gid]));

  const plans = groups.map((group) => {
    const first = group.rows[0]!;
    const supplier = suppliers.get(lower(first.supplier));
    if (supplier === undefined) {
      problems.push(
        `Row ${first.line}: no active supplier is named "${first.supplier}". Add it first, or fix the name.`,
      );
    } else {
      problems.push(...group.rows.flatMap((row) => currencyProblem(row, supplier.currency) ?? []));
    }
    const destination = firstOf(group, "destination");
    let locationGid: string | undefined;
    if (destination !== null) {
      locationGid = locationByName.get(lower(destination));
      if (locationGid === undefined) {
        problems.push(`Row ${first.line}: no active location is named "${destination}".`);
      }
    } else if (active.length === 1) {
      locationGid = active[0]!.gid;
    } else {
      problems.push(
        `Row ${first.line}: give a Destination for PO ${group.reference}; this store has ${active.length} active locations.`,
      );
    }
    const seen = new Map<string, number>();
    for (const row of group.rows) {
      const variantGid = variants.get(row.line);
      if (variantGid === undefined) continue;
      const earlier = seen.get(variantGid);
      if (earlier !== undefined) {
        problems.push(
          `Row ${row.line}: the same product as row ${earlier} on PO ${group.reference}.`,
        );
      } else {
        seen.set(variantGid, row.line);
      }
    }
    return { group, supplierId: supplier?.id, locationGid };
  });
  if (problems.length > 0) throw invalidInput(problemMessage(problems));

  const result: PurchaseOrderImportResult = {
    orders: [],
    created: 0,
    alreadyImported: 0,
    missingCostLines: 0,
    unreadCost: unreadCostNotice(csv, COLUMN_NAMES.unitCost, "Enter the unit costs on the lines."),
  };
  for (const { group, supplierId, locationGid } of plans) {
    // One order per supplier and PO number, however the file changes around it.
    const key = createHash("sha256")
      .update(`${supplierId}\n${lower(group.reference)}`)
      .digest("hex")
      .slice(0, 40);
    let draft;
    try {
      draft = await createPurchaseOrderDraft(
        db,
        actor,
        {
          supplierId: supplierId!,
          locationGid: locationGid!,
          creationKey: `file-po:${key}`,
          source: "file_import",
          supplierOrderNumber: group.reference,
          expectedOn: firstOf(group, "expectedOn"),
          notes: firstOf(group, "notes"),
          lines: group.rows.map((row) => ({
            variantGid: variants.get(row.line)!,
            quantity: row.quantity,
            unitCost: row.unitCost,
          })),
        },
        options,
      );
    } catch (error) {
      if (result.orders.length === 0 || !(error instanceof PurchasingError)) throw error;
      throw invalidInput(stoppedPartWay(result, plans.length, error.message));
    }
    result.orders.push({
      id: draft.id,
      poNumber: draft.poNumber,
      reference: group.reference,
      created: draft.created,
    });
    if (draft.created) {
      result.created++;
      result.missingCostLines += draft.missingCostVariantGids.length;
    } else {
      result.alreadyImported++;
    }
  }
  return result;
}

/** A failure once some drafts exist: say which, so none is made twice by hand. */
function stoppedPartWay(result: PurchaseOrderImportResult, total: number, reason: string): string {
  const done = result.orders.map(orderLabel).join(", ");
  return (
    `${result.orders.length} of ${total} purchase orders are in ProPo (${done}), ` +
    `then this stopped: ${reason} Fix that and import the file again to add the rest; ` +
    `the orders already in ProPo are not made again.`
  );
}
