/**
 * Reads the data export Stocky emails a merchant (a ZIP of CSV files with a
 * manifest.json) into the parts ProPo can take over: suppliers, the products
 * each supplier sells with its terms, planning levels per variant and per
 * location, purchase orders, and each variant's average cost. Nothing is
 * written here; `stocky-import.server.ts` does that.
 *
 * Columns are found by their Stocky header names. A value that cannot be read
 * is reported with its file and line and left out; the rest of the file is
 * still read, so the merchant sees everything that would be skipped before
 * anything is imported.
 *
 * Merchants open the export in a spreadsheet and save it again, so columns
 * may be in any order, set apart by semicolons or tabs, with prices written
 * the local way. What such a file no longer says for sure (a shortened
 * Shopify ID, letters of another encoding) is refused rather than guessed.
 */
import { Prisma } from "@prisma/client";
import { AVERAGE_COST_SCALE } from "../../lib/purchasing/average-cost";
import { roundTo } from "../../lib/purchasing/decimal";
import { readZipEntries, ZipReadError } from "../../lib/zip.server";
import { PurchasingError } from "../purchasing/errors";
import { parseCsvRecords } from "../purchasing/csv-import.server";
import { MAX_LINES_PER_ORDER } from "../purchasing/purchase-orders.server";
import type { VariantRuleValues } from "../../lib/replenishment/rules.server";

/** Largest export file accepted, in bytes (Stocky's are a few MB). */
export const MAX_STOCKY_EXPORT_BYTES = 25_000_000;
/** Largest file read from inside the export, unpacked. */
const MAX_ENTRY_BYTES = 30_000_000;
/** The same for the purchase orders file, whose rows are about 900 bytes. */
const MAX_PURCHASE_ORDER_BYTES = 60_000_000;
const MAX_ENTRIES = 100;
/** Most suppliers and supplier products one import takes. */
const MAX_STOCKY_SUPPLIERS = 1_000;
const MAX_STOCKY_SUPPLIER_PRODUCTS = 100_000;
/** Most purchase order lines read from one export. */
const MAX_STOCKY_PURCHASE_ORDER_LINES = 60_000;
/**
 * Most rows read from each file, counting blank ones, checked while reading
 * (R251-3): a small ZIP can unpack to millions of empty lines, and every row
 * read costs memory before it can be refused. Variants and per-location
 * levels go well past any catalog the plans allow.
 */
const MAX_ROWS: Record<string, number> = {
  "suppliers.csv": MAX_STOCKY_SUPPLIERS,
  "supplier_variant_costs.csv": MAX_STOCKY_SUPPLIER_PRODUCTS,
  "product_variants.csv": 250_000,
  "min_max_available.csv": 500_000,
  "purchase_order_items.csv": MAX_STOCKY_PURCHASE_ORDER_LINES,
};
const MAX_QUANTITY = 1_000_000;
const MAX_LEAD_TIME_DAYS = 365;
/** Costs are stored with 6 digits before the decimal point; this has 7. */
const UNIT_COST_CEILING = new Prisma.Decimal("1000000");
const MAX_SUPPLIER_CODE = 255;

const MANIFEST = "manifest.json";
const SUPPLIERS = "suppliers.csv";
const SUPPLIER_PRODUCTS = "supplier_variant_costs.csv";
const VARIANTS = "product_variants.csv";
const LOCATION_LEVELS = "min_max_available.csv";
export const PURCHASE_ORDER_ITEMS = "purchase_order_items.csv";
const SUPPORTED_SCHEMA_VERSION = 1;

export class StockyExportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StockyExportError";
  }
}

/** A Stocky supplier as the export lists it; text fields are trimmed. */
export type StockySupplier = {
  stockyId: string;
  line: number;
  name: string;
  hidden: boolean;
  /** ISO code; null when Stocky says "base" (the store's currency). */
  currency: string | null;
  contactName: string | null;
  contactEmail: string | null;
  phone: string | null;
  website: string | null;
  addressLine1: string | null;
  addressLine2: string | null;
  city: string | null;
  region: string | null;
  postalCode: string | null;
  country: string | null;
  paymentTerms: string | null;
  accountNumber: string | null;
  notes: string | null;
  orderForDays: number | null;
};

export type StockySupplierProduct = {
  supplierStockyId: string;
  variantGid: string;
  supplierCode: string | null;
  cost: Prisma.Decimal | null;
  moq: number | null;
  packSize: number | null;
};

export type StockyLevels = {
  variantGid: string;
  changes: Partial<VariantRuleValues>;
};

export type StockyLocationLevels = StockyLevels & { locationGid: string };

/** A variant's average cost in Stocky, in the store's currency. */
export type StockyAverageCost = { variantGid: string; cost: Prisma.Decimal };

/** What happened to a purchase order line in Stocky. */
export type StockyLineStatus = "delivered" | "not delivered" | "rejected";

export type StockyPurchaseOrderLine = {
  line: number;
  variantGid: string;
  productTitle: string | null;
  variantTitle: string | null;
  sku: string | null;
  barcode: string | null;
  supplierCode: string | null;
  status: StockyLineStatus;
  orderedQty: number;
  /** Units Stocky took into stock: the expected quantity of a delivered line. */
  receivedQty: number;
  /** Units no longer coming: rejected, or taken off the expected quantity. */
  cancelledQty: number;
  /** Cost per unit in the order's currency; null when Stocky has none, or 0. */
  unitCost: Prisma.Decimal | null;
  taxRatePercent: Prisma.Decimal | null;
  receivedAt: Date | null;
  note: string | null;
};

export type StockyPurchaseOrder = {
  stockyId: string;
  /** Line of the order's first row in the file. */
  line: number;
  /** Stocky's order number, or the number the merchant typed over it. */
  number: string;
  /** Set for an order to a Stocky supplier; null for an order to a vendor. */
  supplierStockyId: string | null;
  /** The vendor an order without a supplier was made out to. */
  vendorName: string | null;
  archived: boolean;
  /** When the order was made in Stocky, or the closest date the export has. */
  createdAt: Date | null;
  orderedAt: Date | null;
  issuedOn: string | null;
  expectedOn: string | null;
  shipOn: string | null;
  cancelOn: string | null;
  invoiceOn: string | null;
  paymentDueOn: string | null;
  supplierOrderNumber: string | null;
  invoiceNumber: string | null;
  shipping: Prisma.Decimal | null;
  /** Signed: below zero is a discount. */
  adjustments: Prisma.Decimal | null;
  notes: string | null;
  receiveLocationGid: string | null;
  lines: StockyPurchaseOrderLine[];
};

export type StockyProblem = { file: string; line: number; message: string };

export type StockyExport = {
  generatedAt: string | null;
  suppliers: StockySupplier[];
  supplierProducts: StockySupplierProduct[];
  variantLevels: StockyLevels[];
  locationLevels: StockyLocationLevels[];
  averageCosts: StockyAverageCost[];
  purchaseOrders: StockyPurchaseOrder[];
  /** Purchase orders deleted in Stocky, left out. */
  deletedPurchaseOrders: number;
  problems: StockyProblem[];
};

type Row = {
  line: number;
  /** The file's decimals use commas. */
  decimalComma: boolean;
  /** Nothing in the file says whether its decimals use points or commas. */
  eitherDecimal: boolean;
  get(column: string): string;
};

/** A header cell without what a spreadsheet or a typist may change about it. */
function heading(cell: string): string {
  return cell.trim().toLowerCase().replace(/\s+/g, " ");
}

/** What sets the file's columns apart: the separator that brings out a known one. */
function separatorOf(text: string, column: string): string {
  const header = /^[^\r\n]*/.exec(text)![0].replace(/"/g, "");
  const names = (separator: string) => header.split(separator).map(heading);
  return [",", ";", "\t"].find((separator) => names(separator).includes(heading(column))) ?? ",";
}

/**
 * Rows of a file by column name. Blank rows are passed over. A row with more
 * values than there are columns has its values under the wrong names, so it is
 * listed and left out. A column of `optional` that is missing reads as blank.
 */
function rowsOf(
  file: string,
  text: string,
  problems: StockyProblem[],
  columns: readonly string[],
  optional: readonly string[] = [],
): Row[] {
  const separator = separatorOf(text, columns[0]!);
  let records: string[][];
  try {
    records = parseCsvRecords(text, MAX_ROWS[file], separator);
  } catch (error) {
    if (error instanceof PurchasingError) throw new StockyExportError(`${file}: ${error.message}`);
    throw error;
  }
  const header = (records[0] ?? []).map(heading);
  const indexes = new Map(
    [...columns, ...optional].map((column) => [column, header.indexOf(heading(column))]),
  );
  const missing = columns.filter((column) => indexes.get(column) === -1);
  if (missing.length > 0) {
    const named = missing.slice(0, 3).map((column) => `"${column}"`).join(", ");
    const more = missing.length > 3 ? ` and ${missing.length - 3} more` : "";
    throw new StockyExportError(
      `${file} has no ${named}${more} column${missing.length === 1 ? "" : "s"}. Upload the export as Stocky sent it.`,
    );
  }
  // Semicolons are what a spreadsheet writes where the comma is the decimal
  // sign. It writes tabs either way, so there the prices have to tell.
  const tabs = separator === "\t";
  const decimalComma =
    separator === ";" ||
    (tabs && records.some((record) => record.some((cell) => /^-?\d+,\d{1,2}$/.test(cell.trim()))));
  const rows: Row[] = [];
  for (let i = 1; i < records.length; i++) {
    const record = records[i]!;
    if (record.every((cell) => cell.trim() === "")) continue;
    if (record.slice(header.length).some((cell) => cell.trim() !== "")) {
      problems.push({
        file,
        line: i + 1,
        message: "This line has more values than the file has columns, so it was left out.",
      });
      continue;
    }
    rows.push({
      line: i + 1,
      decimalComma,
      eitherDecimal: tabs && !decimalComma,
      get: (column) => (record[indexes.get(column)!] ?? "").trim(),
    });
  }
  return rows;
}

/**
 * A price the way a spreadsheet may write it ("$1,234.50", "1.234,50",
 * "4,50") as plain digits and a point; null when it can be read two ways, as
 * "1,234" can. Text that is no price is returned as it is.
 */
function plainPrice(value: string, decimalComma: boolean): string | null {
  const text = value.replace(/^[$€£]\s?|\s?[$€£]$/g, "");
  if (/^\d{1,3}(?:,\d{3})+\.\d+$/.test(text)) return text.replace(/,/g, "");
  if (/^\d{1,3}(?:\.\d{3})+,\d+$/.test(text)) return text.replace(/\./g, "").replace(",", ".");
  if (/^\d+,(?:\d{1,2}|\d{4,})$/.test(text)) return text.replace(",", ".");
  // A point is Stocky's own decimal sign, unless the file has decimal commas.
  const ambiguous = decimalComma ? /^\d{1,3}[.,]\d{3}$/ : /^\d{1,3},\d{3}$/;
  return ambiguous.test(text) ? null : text;
}

/** A whole number; Stocky writes some as "12.0", spreadsheets some as "1,000". Null for anything else. */
function wholeNumber(value: string, row: Row): number | null {
  if (row.eitherDecimal && /^[1-9]\d{0,2}\.000$/.test(value)) return null;
  const thousands = row.decimalComma ? /^\d{1,3}(?:\.\d{3})+$/ : /^\d{1,3}(?:,\d{3})+$/;
  const plain = thousands.test(value) ? value.replace(/[.,]/g, "") : value;
  const match = /^(\d{1,9})(?:[.,]0+)?$/.exec(plain);
  return match ? Number(match[1]) : null;
}

/** TRUE and FALSE as spreadsheets write them in other languages. */
const TRUE_WORDS = new Set(
  "true wahr vrai verdadero verdadeiro vero waar sant sann sand tosi prawda pravda igaz doğru".split(" "),
);
const FALSE_WORDS = new Set(
  "false falsch faux falso onwaar falskt usann falsk epätosi fałsz nepravda hamis yanlış yanliş".split(" "),
);

/** A long number the way a spreadsheet shortens it: 1.23E+11. */
const SHORTENED_NUMBER = /^\d(?:[.,]\d+)?E\+?\d+$/i;

class Reader {
  constructor(
    private readonly file: string,
    private readonly problems: StockyProblem[],
  ) {}

  problem(line: number, message: string): null {
    this.problems.push({ file: this.file, line, message });
    return null;
  }

  text(row: Row, column: string): string | null {
    const value = row.get(column);
    return value === "" ? null : value;
  }

  /** Stocky writes "true" and "false"; spreadsheets put them in capitals, or in the merchant's language. */
  flag(row: Row, column: string): boolean {
    const value = row.get(column).toLowerCase();
    if (TRUE_WORDS.has(value)) return true;
    if (value !== "" && !FALSE_WORDS.has(value)) {
      this.problem(row.line, `${column} "${row.get(column)}" is neither true nor false. It was read as false.`);
    }
    return false;
  }

  /**
   * A product code to order or scan by. One a spreadsheet shortened is left
   * out: the supplier would be sent a code that stands for nothing.
   */
  code(row: Row, column: string, max: number): string | null {
    const value = row.get(column);
    // 1E10 can be a real code; a spreadsheet writes the plus sign.
    if (SHORTENED_NUMBER.test(value) && value.includes("+")) {
      return this.problem(row.line, `${column} "${value}" was shortened by a spreadsheet, so it was left empty.`);
    }
    return this.clipped(row, column, max);
  }

  quantity(row: Row, column: string, min: number, max: number): number | null {
    const value = row.get(column);
    if (value === "") return null;
    const number = wholeNumber(value, row);
    if (number === null || number < min || number > max) {
      return this.problem(row.line, `${column} "${value}" is not a whole number from ${min} to ${max}.`);
    }
    return number;
  }

  cost(row: Row, column: string): Prisma.Decimal | null {
    const value = row.get(column);
    if (value === "") return null;
    const plain = plainPrice(value, row.decimalComma);
    if (plain === null || !/^\d{1,9}(?:\.\d{1,4})?$/.test(plain) || new Prisma.Decimal(plain).gte(UNIT_COST_CEILING)) {
      return this.problem(row.line, `${column} "${value}" is not a cost this app can store.`);
    }
    return new Prisma.Decimal(plain);
  }

  /** A calculated cost, which can have any number of decimals; six are kept. */
  averageCost(row: Row, column: string): Prisma.Decimal | null {
    const plain = plainPrice(row.get(column), row.decimalComma);
    const match = /^(\d{1,9}\.\d{4})\d{1,26}$/.exec(plain ?? "");
    if (!match) return this.cost(row, column);
    const fourDecimals = this.cost({ ...row, get: () => match[1]! }, column);
    return fourDecimals && roundTo(new Prisma.Decimal(match[0]), AVERAGE_COST_SCALE);
  }

  /** A cost that may be below zero, such as an adjustment. */
  signedCost(row: Row, column: string): Prisma.Decimal | null {
    const value = row.get(column);
    if (!value.startsWith("-")) return this.cost(row, column);
    const amount = this.cost({ ...row, get: () => value.slice(1) }, column);
    return amount?.negated() ?? null;
  }

  /**
   * A calendar date, written YYYY-MM-DD. Any other way round is left out:
   * 5/1/2026 is a day in May to some and in January to others.
   */
  date(row: Row, column: string): string | null {
    const value = row.get(column);
    if (value === "") return null;
    const date = /^\d{4}-\d{2}-\d{2}$/.test(value) ? new Date(`${value}T00:00:00Z`) : null;
    if (!date || Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
      return this.problem(row.line, `${column} "${value}" is not a date written like 2026-05-31, so it was left empty.`);
    }
    return value;
  }

  /** A moment with its UTC offset, as Stocky writes them. */
  moment(row: Row, column: string): Date | null {
    const value = row.get(column);
    if (value === "") return null;
    const moment = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(value)
      ? new Date(value)
      : null;
    if (!moment || Number.isNaN(moment.getTime())) {
      return this.problem(row.line, `${column} "${value}" is not a date and time as Stocky writes them, so it was left empty.`);
    }
    return moment;
  }

  /** Text cut to the length ProPo stores. */
  clipped(row: Row, column: string, max: number): string | null {
    return this.text(row, column)?.slice(0, max) ?? null;
  }

  gid(row: Row, column: string, type: "ProductVariant" | "Location"): string | null {
    const value = row.get(column);
    if (SHORTENED_NUMBER.test(value)) {
      throw new StockyExportError(
        `${this.file} was saved from a spreadsheet that shortened its Shopify IDs (line ${row.line} says ${value}), so ProPo can't tell what they stand for. Upload the export as Stocky sent it.`,
      );
    }
    if (!/^\d{1,20}$/.test(value)) {
      return this.problem(row.line, `${column} "${value}" is not a Shopify ID.`);
    }
    return `gid://shopify/${type}/${value}`;
  }
}

function readSuppliers(text: string, problems: StockyProblem[]): StockySupplier[] {
  const reader = new Reader(SUPPLIERS, problems);
  const suppliers: StockySupplier[] = [];
  const seen = new Set<string>();
  for (const row of rowsOf(SUPPLIERS, text, problems, [
    "Supplier ID", "Name", "Hidden", "Currency", "Contact name", "Contact email", "Phone",
    "Website", "Address 1", "Address 2", "City", "Province", "Zip", "Country",
    "Payment terms", "Account number", "Notes", "Order for days",
  ])) {
    const stockyId = row.get("Supplier ID");
    const name = reader.text(row, "Name");
    if (!stockyId || !name) {
      reader.problem(row.line, "The supplier has no ID or no name.");
      continue;
    }
    if (/[\r\n]/.test(name)) {
      // A quote mark too many or too few runs this line into the next ones.
      reader.problem(
        row.line,
        "The supplier's name runs over several lines, so this supplier was left out, and any supplier on those lines too. Look for a stray quote mark (\") in the file.",
      );
      continue;
    }
    if (seen.has(stockyId)) {
      reader.problem(row.line, `${name}: supplier ID ${stockyId} is already on a line above, so this line was left out.`);
      continue;
    }
    seen.add(stockyId);
    const currency = row.get("Currency").toUpperCase();
    suppliers.push({
      stockyId,
      line: row.line,
      name,
      hidden: reader.flag(row, "Hidden"),
      currency: currency === "" || currency === "BASE" ? null : currency,
      contactName: reader.text(row, "Contact name"),
      contactEmail: reader.text(row, "Contact email"),
      phone: reader.text(row, "Phone"),
      website: reader.text(row, "Website"),
      addressLine1: reader.text(row, "Address 1"),
      addressLine2: reader.text(row, "Address 2"),
      city: reader.text(row, "City"),
      region: reader.text(row, "Province"),
      postalCode: reader.text(row, "Zip"),
      country: reader.text(row, "Country"),
      paymentTerms: reader.text(row, "Payment terms"),
      accountNumber: reader.text(row, "Account number"),
      notes: reader.text(row, "Notes"),
      orderForDays: reader.quantity(row, "Order for days", 0, MAX_LEAD_TIME_DAYS),
    });
  }
  if (suppliers.length > MAX_STOCKY_SUPPLIERS) {
    throw new StockyExportError(`The export has more than ${MAX_STOCKY_SUPPLIERS} suppliers.`);
  }
  return suppliers;
}

function readSupplierProducts(
  text: string,
  suppliers: readonly StockySupplier[],
  problems: StockyProblem[],
): StockySupplierProduct[] {
  const reader = new Reader(SUPPLIER_PRODUCTS, problems);
  const currencyOf = new Map(suppliers.map((supplier) => [supplier.stockyId, supplier.currency]));
  const products: StockySupplierProduct[] = [];
  const seen = new Set<string>();
  for (const row of rowsOf(SUPPLIER_PRODUCTS, text, problems, [
    "Supplier ID", "Variant Shopify ID", "Supplier code", "Base cost price",
    "Local cost price", "Minimum order", "Pack size",
  ])) {
    const supplierStockyId = row.get("Supplier ID");
    if (!currencyOf.has(supplierStockyId)) {
      reader.problem(row.line, `Supplier ${supplierStockyId || "(none)"} is not in ${SUPPLIERS}.`);
      continue;
    }
    const variantGid = reader.gid(row, "Variant Shopify ID", "ProductVariant");
    if (!variantGid) continue;
    const key = `${supplierStockyId} ${variantGid}`;
    if (seen.has(key)) {
      reader.problem(row.line, `Supplier ${supplierStockyId} has this product on a line above too. This line's terms are used.`);
    }
    seen.add(key);
    if (row.get("Supplier code").length > MAX_SUPPLIER_CODE) {
      reader.problem(row.line, `Supplier code is longer than ${MAX_SUPPLIER_CODE} characters.`);
      continue;
    }
    // A supplier in another currency is priced in its own (local) currency
    // only: the base price is in the store's currency (R251-5).
    const ownCurrency = currencyOf.get(supplierStockyId);
    const cost = ownCurrency
      ? reader.cost(row, "Local cost price")
      : reader.cost(row, "Base cost price");
    if (ownCurrency && row.get("Local cost price") === "" && row.get("Base cost price") !== "") {
      reader.problem(row.line, `No Local cost price in ${ownCurrency}, so the cost was left empty.`);
    }
    products.push({
      supplierStockyId,
      variantGid,
      supplierCode: reader.code(row, "Supplier code", MAX_SUPPLIER_CODE),
      cost,
      moq: reader.quantity(row, "Minimum order", 1, MAX_QUANTITY),
      packSize: reader.quantity(row, "Pack size", 1, MAX_QUANTITY),
    });
  }
  if (products.length > MAX_STOCKY_SUPPLIER_PRODUCTS) {
    throw new StockyExportError(
      `The export has more than ${MAX_STOCKY_SUPPLIER_PRODUCTS} supplier products.`,
    );
  }
  return products;
}

/** The levels that have a value, or null when none has. */
function levelsSet(changes: Partial<VariantRuleValues>): Partial<VariantRuleValues> | null {
  const set = Object.entries(changes).filter(([, value]) => value !== null && value !== undefined);
  return set.length > 0 ? Object.fromEntries(set) : null;
}

/**
 * Each variant's planning levels and average cost. Stocky leaves the average
 * blank, or writes 0, for a variant it has no cost for; those are left out.
 */
function readVariants(
  text: string,
  problems: StockyProblem[],
): { levels: StockyLevels[]; averageCosts: StockyAverageCost[] } {
  const reader = new Reader(VARIANTS, problems);
  const levels: StockyLevels[] = [];
  const averageCosts: StockyAverageCost[] = [];
  for (const row of rowsOf(VARIANTS, text, problems, [
    "Variant Shopify ID", "Minimum stock", "Shelf limit", "Manual reorder point", "Lead time",
  ], ["Average cost"])) {
    const changes = levelsSet({
      minimumQuantity: reader.quantity(row, "Minimum stock", 0, MAX_QUANTITY),
      shelfLimitQuantity: reader.quantity(row, "Shelf limit", 0, MAX_QUANTITY),
      reorderPointQuantity: reader.quantity(row, "Manual reorder point", 0, MAX_QUANTITY),
      leadTimeDays: reader.quantity(row, "Lead time", 0, MAX_LEAD_TIME_DAYS),
    });
    const cost = reader.averageCost(row, "Average cost");
    const average = cost?.gt(0) ? cost : null;
    if (!changes && !average) continue;
    const variantGid = reader.gid(row, "Variant Shopify ID", "ProductVariant");
    if (!variantGid) continue;
    if (changes) levels.push({ variantGid, changes });
    if (average) averageCosts.push({ variantGid, cost: average });
  }
  return { levels, averageCosts };
}

function readLocationLevels(text: string, problems: StockyProblem[]): StockyLocationLevels[] {
  const reader = new Reader(LOCATION_LEVELS, problems);
  const levels: StockyLocationLevels[] = [];
  for (const row of rowsOf(LOCATION_LEVELS, text, problems, [
    "Location Shopify ID", "Variant Shopify ID", "Minimum stock", "Maximum stock",
  ])) {
    const changes = levelsSet({
      minimumQuantity: reader.quantity(row, "Minimum stock", 0, MAX_QUANTITY),
      shelfLimitQuantity: reader.quantity(row, "Maximum stock", 0, MAX_QUANTITY),
    });
    if (!changes) continue;
    const locationGid = reader.gid(row, "Location Shopify ID", "Location");
    const variantGid = reader.gid(row, "Variant Shopify ID", "ProductVariant");
    if (locationGid && variantGid) {
      levels.push({ locationGid, variantGid, changes });
    }
  }
  return levels;
}

const LINE_STATUSES: readonly StockyLineStatus[] = ["delivered", "not delivered", "rejected"];

function readPurchaseOrderLine(reader: Reader, row: Row): StockyPurchaseOrderLine | null {
  const status = row.get("Status").toLowerCase() as StockyLineStatus;
  if (!LINE_STATUSES.includes(status)) {
    return reader.problem(
      row.line,
      `Purchase order ${purchaseOrderNumber(row)}: a line was left out because this app does not know its status "${row.get("Status")}".`,
    );
  }
  const orderedQty = reader.quantity(row, "Quantity ordered", 0, MAX_QUANTITY);
  if (orderedQty && row.get("Variant Shopify ID") === "") {
    return reader.problem(
      row.line,
      `Purchase order ${purchaseOrderNumber(row)}: a line with no Shopify product was left out, so the order's total is lower than in Stocky.`,
    );
  }
  const variantGid = reader.gid(row, "Variant Shopify ID", "ProductVariant");
  // A line with nothing ordered records nothing.
  if (!variantGid || !orderedQty) return null;
  const expected = Math.min(
    orderedQty,
    reader.quantity(row, "Expected quantity", 0, MAX_QUANTITY) ?? orderedQty,
  );
  // Stocky's own exports leave this empty or 0 on a line still to come.
  const delivered = wholeNumber(row.get("Quantity delivered"), row) ?? Number(row.get("Quantity delivered"));
  if (status === "not delivered" && delivered > 0) {
    reader.problem(
      row.line,
      `Purchase order ${purchaseOrderNumber(row)}: Stocky says ${delivered} of ${orderedQty} units arrived on a line it calls not delivered. All ${expected} came in as still to come, so check this order.`,
    );
  }
  const unitCost = reader.cost(row, "Cost price locked");
  const taxRate = reader.cost(row, "Item tax rate");
  return {
    line: row.line,
    variantGid,
    productTitle: reader.clipped(row, "Product title", 512),
    variantTitle: reader.clipped(row, "Variant title", 512),
    sku: reader.code(row, "Variant SKU", 255),
    barcode: reader.code(row, "Variant barcode", 255),
    supplierCode: reader.code(row, "Variant supplier code", 255),
    status,
    orderedQty,
    receivedQty: status === "delivered" ? expected : 0,
    cancelledQty: status === "rejected" ? orderedQty : orderedQty - expected,
    unitCost: unitCost?.isZero() ? null : unitCost,
    taxRatePercent: taxRate && taxRate.lte(100) ? taxRate : null,
    receivedAt: reader.moment(row, "Received at"),
    note: reader.clipped(row, "Notes", 1000),
  };
}

function purchaseOrderNumber(row: Row): string {
  return (row.get("Purchase order override number") || row.get("Purchase order number")).slice(0, 64);
}

/**
 * One purchase order per Stocky order ID, from its line rows. An order
 * deleted in Stocky is counted and left out; one with more lines than a ProPo
 * order can have, or with none to bring over, is listed and left out.
 */
function readPurchaseOrders(
  text: string,
  suppliers: readonly StockySupplier[],
  problems: StockyProblem[],
): { orders: StockyPurchaseOrder[]; deleted: number } {
  const reader = new Reader(PURCHASE_ORDER_ITEMS, problems);
  const currencyOf = new Map(suppliers.map((supplier) => [supplier.stockyId, supplier.currency]));
  const orders = new Map<string, StockyPurchaseOrder>();
  const refused = new Set<string>();
  const deleted = new Set<string>();
  for (const row of rowsOf(PURCHASE_ORDER_ITEMS, text, problems, [
    "Purchase order ID", "Purchase order number", "Purchase order override number",
    "Purchase order deleted at", "Purchase order archived", "Purchase order created at",
    "Supplier ID", "Supplier name", "Vendor name",
    "Supplier order number", "Invoice number", "Invoice date", "Purchase order date",
    "Ordered at", "Expected on", "Ship on", "Cancel on", "Payment due on", "Shipping",
    "Shipping local", "Adjustments", "Adjustments local", "Receive location Shopify ID",
    "Purchase order comment", "Variant Shopify ID", "Product title", "Variant title",
    "Variant SKU", "Variant barcode", "Variant supplier code", "Quantity ordered",
    "Expected quantity", "Status", "Received at", "Cost price locked", "Item tax rate", "Notes",
  ], ["Quantity delivered"])) {
    const stockyId = row.get("Purchase order ID");
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(stockyId)) {
      reader.problem(row.line, `Purchase order ID "${stockyId.slice(0, 64)}" is not one this app can read.`);
      continue;
    }
    if (row.get("Purchase order deleted at") !== "") {
      deleted.add(stockyId);
      continue;
    }
    if (refused.has(stockyId)) continue;
    let order = orders.get(stockyId);
    if (!order) {
      order = readPurchaseOrderHeader(reader, row, stockyId, currencyOf) ?? undefined;
      if (!order) {
        refused.add(stockyId);
        continue;
      }
      orders.set(stockyId, order);
    }
    const line = readPurchaseOrderLine(reader, row);
    if (line) order.lines.push(line);
  }
  const readable = [...orders.values()].filter((order) => {
    if (order.lines.length > MAX_LINES_PER_ORDER) {
      reader.problem(
        order.line,
        `Purchase order ${order.number} was left out because it has more than ${MAX_LINES_PER_ORDER.toLocaleString("en-US")} lines.`,
      );
      return false;
    }
    if (order.lines.length === 0) {
      reader.problem(
        order.line,
        `Purchase order ${order.number} was left out because it has no line with units ordered that this app can read.`,
      );
      return false;
    }
    return true;
  });
  return { orders: readable, deleted: deleted.size };
}

function readPurchaseOrderHeader(
  reader: Reader,
  row: Row,
  stockyId: string,
  currencyOf: ReadonlyMap<string, string | null>,
): StockyPurchaseOrder | null {
  const supplierStockyId = row.get("Supplier ID") || null;
  if (supplierStockyId !== null && !currencyOf.has(supplierStockyId)) {
    return reader.problem(row.line, `Supplier ${supplierStockyId} is not in ${SUPPLIERS}.`);
  }
  const number = purchaseOrderNumber(row);
  const vendorName =
    supplierStockyId === null
      ? (reader.clipped(row, "Vendor name", 255) ?? reader.clipped(row, "Supplier name", 255))
      : null;
  if (!number || (supplierStockyId === null && vendorName === null)) {
    return reader.problem(row.line, "The purchase order has no number, or no supplier or vendor.");
  }
  // An order to a supplier in its own currency carries its local amounts.
  const ownCurrency = supplierStockyId === null ? null : currencyOf.get(supplierStockyId)!;
  if (ownCurrency !== null && !/^[A-Z]{3}$/.test(ownCurrency)) {
    return reader.problem(
      row.line,
      `Purchase order ${number} was left out because its currency "${ownCurrency}" is not a 3-letter code.`,
    );
  }
  const local = ownCurrency !== null;
  const orderedAt = reader.moment(row, "Ordered at");
  if (!orderedAt && row.get("Ordered at") !== "") {
    reader.problem(
      row.line,
      `Purchase order ${number} lost its order date. If none of it has arrived it is added as a draft, which does not count as incoming stock.`,
    );
  }
  const issuedOn = reader.date(row, "Purchase order date");
  return {
    stockyId,
    line: row.line,
    number,
    supplierStockyId,
    vendorName,
    archived: reader.flag(row, "Purchase order archived"),
    createdAt:
      reader.moment(row, "Purchase order created at") ??
      orderedAt ??
      (issuedOn === null ? null : new Date(`${issuedOn}T00:00:00Z`)),
    orderedAt,
    issuedOn,
    expectedOn: reader.date(row, "Expected on"),
    shipOn: reader.date(row, "Ship on"),
    cancelOn: reader.date(row, "Cancel on"),
    invoiceOn: reader.date(row, "Invoice date"),
    paymentDueOn: reader.date(row, "Payment due on"),
    supplierOrderNumber: reader.clipped(row, "Supplier order number", 128),
    invoiceNumber: reader.clipped(row, "Invoice number", 128),
    shipping: reader.cost(row, local ? "Shipping local" : "Shipping"),
    adjustments: reader.signedCost(row, local ? "Adjustments local" : "Adjustments"),
    notes: reader.clipped(row, "Purchase order comment", 4000),
    receiveLocationGid: row.get("Receive location Shopify ID")
      ? reader.gid(row, "Receive location Shopify ID", "Location")
      : null,
    lines: [],
  };
}

function readManifest(text: string | undefined): string | null {
  let manifest: unknown;
  try {
    manifest = text === undefined ? null : JSON.parse(text);
  } catch {
    manifest = null;
  }
  const record = manifest as { export_schema_version?: unknown; generated_at?: unknown } | null;
  if (!record || typeof record !== "object") {
    throw new StockyExportError("This is not a Stocky data export: it has no manifest.json.");
  }
  if (record.export_schema_version !== SUPPORTED_SCHEMA_VERSION) {
    throw new StockyExportError(
      "This Stocky export is in a format this app does not know yet. Contact support with the file.",
    );
  }
  return typeof record.generated_at === "string" ? record.generated_at : null;
}

/**
 * A file's text. Spreadsheets save CSV files in older encodings too, whose
 * accented letters would end up as question marks in names and notes.
 */
function decoded(file: string, bytes: Buffer): string {
  let text: string | null;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    text = null;
  }
  if (text === null || text.includes("\u0000")) {
    throw new StockyExportError(
      `Some letters in ${file} can't be read. Upload the export as Stocky sent it, or save the file as CSV UTF-8.`,
    );
  }
  return text;
}

/**
 * The purchase orders, when the export has them. They are history, so a file
 * this app cannot take (too large, say) is listed and the rest of the export
 * is still imported.
 */
function readPurchaseOrdersFile(
  zip: Buffer,
  suppliers: readonly StockySupplier[],
  problems: StockyProblem[],
): { orders: StockyPurchaseOrder[]; deleted: number } {
  try {
    const file = readZipEntries(zip, new Set([PURCHASE_ORDER_ITEMS]), {
      maxEntries: MAX_ENTRIES,
      maxEntryBytes: MAX_PURCHASE_ORDER_BYTES,
    }, MANIFEST).get(PURCHASE_ORDER_ITEMS);
    if (file) return readPurchaseOrders(decoded(PURCHASE_ORDER_ITEMS, file), suppliers, problems);
  } catch (error) {
    if (!(error instanceof ZipReadError) && !(error instanceof StockyExportError)) throw error;
    problems.push({
      file: PURCHASE_ORDER_ITEMS,
      line: 0,
      message: `No purchase orders were read. ${error.message}`,
    });
  }
  return { orders: [], deleted: 0 };
}

/** Reads a Stocky data export ZIP. Throws StockyExportError for an unusable file. */
export function readStockyExport(zip: Buffer): StockyExport {
  let files: Map<string, Buffer>;
  try {
    files = readZipEntries(
      zip,
      new Set([MANIFEST, SUPPLIERS, SUPPLIER_PRODUCTS, VARIANTS, LOCATION_LEVELS]),
      { maxEntries: MAX_ENTRIES, maxEntryBytes: MAX_ENTRY_BYTES },
      MANIFEST,
    );
  } catch (error) {
    if (error instanceof ZipReadError) throw new StockyExportError(error.message);
    throw error;
  }
  const text = (name: string): string | undefined => {
    const file = files.get(name);
    return file && decoded(name, file);
  };
  const generatedAt = readManifest(text(MANIFEST));
  for (const name of [SUPPLIERS, SUPPLIER_PRODUCTS, VARIANTS]) {
    if (!files.has(name)) {
      throw new StockyExportError(`The export has no ${name}. Upload the export as Stocky sent it.`);
    }
  }

  const problems: StockyProblem[] = [];
  const suppliers = readSuppliers(text(SUPPLIERS)!, problems);
  const supplierProducts = readSupplierProducts(text(SUPPLIER_PRODUCTS)!, suppliers, problems);
  const variants = readVariants(text(VARIANTS)!, problems);
  const locationText = text(LOCATION_LEVELS);
  const locationLevels = locationText === undefined ? [] : readLocationLevels(locationText, problems);
  const purchaseOrders = readPurchaseOrdersFile(zip, suppliers, problems);
  return {
    generatedAt,
    suppliers,
    supplierProducts,
    variantLevels: variants.levels,
    locationLevels,
    averageCosts: variants.averageCosts,
    purchaseOrders: purchaseOrders.orders,
    deletedPurchaseOrders: purchaseOrders.deleted,
    problems,
  };
}
