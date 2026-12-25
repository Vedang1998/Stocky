/**
 * A supplier's catalog from a CSV file: one row per product, found by
 * variant ID, barcode or SKU, with the supplier's terms for it (supplier SKU,
 * cost, pack size, minimum order, lead time, order unit, preferred).
 *
 * For shops that have no Stocky export to import. The whole file is checked
 * before anything changes. A column the file leaves out, or a blank cell,
 * keeps the product's current value (or the default for a new product), so a
 * price list with only SKU and cost updates costs and nothing else.
 */
import { Prisma } from "@prisma/client";
import type { TenantDb } from "../../tenant/tenant-db.server";
import type { AdminGraphQLClient } from "../shopify-gql.server";
import type { PurchasingActor } from "./actor.server";
import {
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
import { invalidInput } from "./errors";
import { recordPurchasingEvent } from "./events.server";
import {
  MAX_LEAD_TIME_DAYS,
  MAX_QUANTITY,
  MAX_UNIT_COST,
  lockActiveSupplier,
  requireActiveSupplier,
} from "./suppliers.server";
import { chunk } from "./variants.server";

/** Rows accepted in one file. */
export const MAX_CATALOG_ROWS = 10_000;
const CHUNK = 1000;
/** Up to 10,000 rows are written in one transaction. */
const IMPORT_TRANSACTION = { timeout: 60_000, maxWait: 10_000 };

const COLUMN_NAMES = {
  ...PRODUCT_COLUMN_NAMES,
  vendorSku: ["supplier sku", "vendor sku", "supplier code", "supplier product code"],
  supplierCost: ["cost", "unit cost", "supplier cost", "cost price"],
  packSize: ["pack size", "case size", "case quantity", "pack"],
  moq: ["minimum order", "minimum order quantity", "moq", "min order"],
  leadTimeDaysOverride: ["lead time", "lead time days", "lead time (days)"],
  orderUnit: ["order unit", "unit"],
  isPreferred: ["preferred", "preferred supplier"],
  supplier: ["supplier"],
  ...CURRENCY_COLUMN,
} as const;

type Column = keyof typeof COLUMN_NAMES;
type TermColumn = Exclude<Column, keyof typeof PRODUCT_COLUMN_NAMES | "supplier" | "currency">;
const TERM_COLUMNS: TermColumn[] = [
  "vendorSku",
  "supplierCost",
  "packSize",
  "moq",
  "leadTimeDaysOverride",
  "orderUnit",
  "isPreferred",
];

/** The terms a row sets; a term the row leaves blank is absent. */
type Terms = {
  vendorSku?: string;
  supplierCost?: Prisma.Decimal;
  packSize?: number;
  moq?: number;
  leadTimeDaysOverride?: number;
  orderUnit?: string;
  isPreferred?: boolean;
};

/** `supplierName` and `currency` are what the row gives for them. */
type CatalogRow = ProductRef & { terms: Terms; supplierName: string | null; currency: string | null };

export type SupplierCatalogImportResult = {
  rows: number;
  added: number;
  updated: number;
  unchanged: number;
  /** Says that a price column was not read; null when there is none. */
  unreadCost: string | null;
};

const YES = new Set(["yes", "y", "true", "1"]);
const NO = new Set(["no", "n", "false", "0"]);

/** The row's terms, or the first problem with them. */
function readTerms(
  line: number,
  cell: (column: TermColumn) => string | null,
  readCost: ReturnType<typeof costReader>,
): Terms | string {
  const terms: Terms = {};
  const vendorSku = cell("vendorSku");
  if (vendorSku !== null) {
    if (vendorSku.length > 255) return `Row ${line}: the supplier SKU is too long.`;
    terms.vendorSku = vendorSku;
  }
  const cost = cell("supplierCost");
  if (cost !== null) {
    const value = readCost(line, cost);
    if (typeof value === "string") return value;
    terms.supplierCost = value;
  }
  for (const [column, label] of [
    ["packSize", "pack size"],
    ["moq", "minimum order"],
  ] as const) {
    const text = cell(column);
    if (text === null) continue;
    const value = parseWholeNumber(text, 1, MAX_QUANTITY);
    if (value === null) {
      return `Row ${line}: the ${label} must be a whole number from 1 to ${MAX_QUANTITY.toLocaleString("en-US")}.`;
    }
    terms[column] = value;
  }
  const leadTime = cell("leadTimeDaysOverride");
  if (leadTime !== null) {
    const value = parseWholeNumber(leadTime, 0, MAX_LEAD_TIME_DAYS);
    if (value === null) {
      return `Row ${line}: the lead time must be a whole number of days from 0 to ${MAX_LEAD_TIME_DAYS}.`;
    }
    terms.leadTimeDaysOverride = value;
  }
  const orderUnit = cell("orderUnit");
  if (orderUnit !== null) {
    if (orderUnit.length > 64) return `Row ${line}: the order unit is too long.`;
    terms.orderUnit = orderUnit;
  }
  const preferred = cell("isPreferred")?.toLowerCase() ?? null;
  if (preferred !== null) {
    if (!YES.has(preferred) && !NO.has(preferred)) {
      return `Row ${line}: Preferred must be yes or no.`;
    }
    terms.isPreferred = YES.has(preferred);
  }
  return terms;
}

function parseRows(csv: string): { rows: CatalogRow[]; problems: string[] } {
  const records = readCsvRecords(csv);
  const readCost = costReader(
    csv,
    records,
    COLUMN_NAMES.supplierCost,
    MAX_UNIT_COST,
    `the cost must be a number from 0 to ${MAX_UNIT_COST.toLocaleString("en-US")}, such as 12.50, with at most 4 decimals.`,
  );
  return readProductRows(records, COLUMN_NAMES, (line, cell) => {
    const terms = readTerms(line, cell, readCost);
    if (typeof terms === "string") return terms;
    return { terms, supplierName: cell("supplier"), currency: terms.supplierCost ? cell("currency") : null };
  });
}

type ExistingTerms = {
  id: string;
  shopifyVariantId: string;
  vendorSku: string | null;
  supplierCost: Prisma.Decimal | null;
  packSize: number;
  moq: number;
  leadTimeDaysOverride: number | null;
  orderUnit: string | null;
  isPreferred: boolean;
};

/** The terms that differ from what the supplier product already has. */
function changedTerms(current: ExistingTerms, terms: Terms): Terms {
  const changed: Terms = {};
  for (const column of TERM_COLUMNS) {
    const value = terms[column];
    if (value === undefined) continue;
    const before = current[column];
    const same =
      value instanceof Prisma.Decimal
        ? before instanceof Prisma.Decimal && before.equals(value)
        : before === value;
    if (!same) Object.assign(changed, { [column]: value });
  }
  return changed;
}

/**
 * Check every row of a supplier catalog file, then add or update the
 * supplier's products in one step.
 */
export async function importSupplierCatalog(
  db: TenantDb,
  actor: PurchasingActor,
  supplierId: string,
  csv: string,
  options: { admin?: AdminGraphQLClient } = {},
): Promise<SupplierCatalogImportResult> {
  const { rows, problems } = parseRows(csv);
  if (problems.length > 0) throw invalidInput(problemMessage(problems));
  if (rows.length === 0) throw invalidInput("The file has no rows to import.");
  if (rows.length > MAX_CATALOG_ROWS) {
    throw invalidInput(
      `A file can have at most ${MAX_CATALOG_ROWS.toLocaleString("en-US")} rows. Split it and import each part.`,
    );
  }

  // Our own file of every supplier's products would add them all to this one.
  if (new Set(rows.flatMap((row) => row.supplierName?.toLowerCase() ?? [])).size > 1) {
    throw invalidInput(
      "The file has the products of more than one supplier. Keep only this supplier's rows and try again.",
    );
  }

  // An unknown or archived supplier is reported before the product lookup.
  const { currency } = await requireActiveSupplier(db, supplierId);
  problems.push(...rows.flatMap((row) => currencyProblem(row, currency) ?? []));
  const variants = await matchVariants(db, rows, problems, options);
  const lineOf = new Map<string, number>();
  for (const row of rows) {
    const variantGid = variants.get(row.line);
    if (variantGid === undefined) continue;
    const earlier = lineOf.get(variantGid);
    if (earlier !== undefined) {
      problems.push(`Row ${row.line}: the same product as row ${earlier}.`);
    } else {
      lineOf.set(variantGid, row.line);
    }
  }
  if (problems.length > 0) throw invalidInput(problemMessage(problems));

  const byVariant = new Map(rows.map((row) => [variants.get(row.line)!, row.terms]));
  const variantGids = [...byVariant.keys()];

  return db.$transaction(async (tx) => {
    await lockActiveSupplier(tx, supplierId);
    const existing: ExistingTerms[] = [];
    for (const part of chunk(variantGids, CHUNK)) {
      existing.push(
        ...(await tx.supplierSkuMapping.findMany({
          where: { supplierId, shopifyVariantId: { in: part } },
          select: {
            id: true,
            shopifyVariantId: true,
            vendorSku: true,
            supplierCost: true,
            packSize: true,
            moq: true,
            leadTimeDaysOverride: true,
            orderUnit: true,
            isPreferred: true,
          },
        })),
      );
    }
    const linked = new Map(existing.map((mapping) => [mapping.shopifyVariantId, mapping]));

    // Products whose changes are the same (a price list moving one cost, a
    // new pack size for a range) are updated together.
    const sameChanges = new Map<string, { changed: Terms; ids: string[] }>();
    for (const mapping of existing) {
      const changed = changedTerms(mapping, byVariant.get(mapping.shopifyVariantId)!);
      if (Object.keys(changed).length === 0) continue;
      const key = JSON.stringify(changed);
      const group = sameChanges.get(key) ?? { changed, ids: [] };
      group.ids.push(mapping.id);
      sameChanges.set(key, group);
    }
    let updated = 0;
    for (const { changed, ids } of sameChanges.values()) {
      for (const part of chunk(ids, CHUNK)) {
        await tx.supplierSkuMapping.updateMany({ where: { id: { in: part } }, data: changed });
      }
      updated += ids.length;
    }

    let added = 0;
    const creates = variantGids
      .filter((gid) => !linked.has(gid))
      .map((gid) => ({ supplierId, shopifyVariantId: gid, ...byVariant.get(gid)! }));
    for (const part of chunk(creates, CHUNK)) {
      added += (await tx.supplierSkuMapping.createMany({ data: part, skipDuplicates: true }))
        .count;
    }

    // A product has one preferred supplier: marking this one moves the mark.
    const preferred = variantGids.filter((gid) => byVariant.get(gid)!.isPreferred === true);
    for (const part of chunk(preferred, CHUNK)) {
      await tx.supplierSkuMapping.updateMany({
        where: {
          shopifyVariantId: { in: part },
          isPreferred: true,
          supplierId: { not: supplierId },
        },
        data: { isPreferred: false },
      });
    }

    await recordPurchasingEvent(tx, {
      subjectType: "SUPPLIER",
      subjectId: supplierId,
      action: "supplier.catalog_imported",
      actor,
      details: { rows: rows.length, added, updated },
    });
    return {
      rows: rows.length,
      added,
      updated,
      unchanged: rows.length - added - updated,
      unreadCost: unreadCostNotice(
        csv,
        COLUMN_NAMES.supplierCost,
        "If it is what you pay, name it Cost and import the file again.",
      ),
    };
  }, IMPORT_TRANSACTION);
}
