/**
 * Reads the data export Stocky emails a merchant (a ZIP of CSV files with a
 * manifest.json) into the parts ProPo can take over: suppliers, the products
 * each supplier sells with its terms, and planning levels per variant and per
 * location. Nothing is written here; `stocky-import.server.ts` does that.
 *
 * Columns are found by their Stocky header names. A value that cannot be read
 * is reported with its file and line and left out; the rest of the file is
 * still read, so the merchant sees everything that would be skipped before
 * anything is imported.
 */
import { Prisma } from "@prisma/client";
import { readZipEntries, ZipReadError } from "../../lib/zip.server";
import { PurchasingError } from "../purchasing/errors";
import { parseCsvRecords } from "../purchasing/line-import.server";
import type { VariantRuleValues } from "../../lib/replenishment/rules.server";

/** Largest export file accepted, in bytes (Stocky's are a few MB). */
export const MAX_STOCKY_EXPORT_BYTES = 25_000_000;
/** Largest file read from inside the export, unpacked. */
const MAX_ENTRY_BYTES = 30_000_000;
const MAX_ENTRIES = 100;
/** Most suppliers and supplier products one import takes. */
const MAX_STOCKY_SUPPLIERS = 1_000;
const MAX_STOCKY_SUPPLIER_PRODUCTS = 100_000;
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
};
const MAX_QUANTITY = 1_000_000;
const MAX_LEAD_TIME_DAYS = 365;
const MAX_UNIT_COST = new Prisma.Decimal("1000000");
const MAX_SUPPLIER_CODE = 255;

const MANIFEST = "manifest.json";
const SUPPLIERS = "suppliers.csv";
const SUPPLIER_PRODUCTS = "supplier_variant_costs.csv";
const VARIANTS = "product_variants.csv";
const LOCATION_LEVELS = "min_max_available.csv";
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

export type StockyProblem = { file: string; line: number; message: string };

export type StockyExport = {
  generatedAt: string | null;
  suppliers: StockySupplier[];
  supplierProducts: StockySupplierProduct[];
  variantLevels: StockyLevels[];
  locationLevels: StockyLocationLevels[];
  problems: StockyProblem[];
};

type Row = { line: number; get(column: string): string };

function rowsOf(file: string, text: string, columns: readonly string[]): Row[] {
  let records: string[][];
  try {
    records = parseCsvRecords(text, MAX_ROWS[file]);
  } catch (error) {
    if (error instanceof PurchasingError) throw new StockyExportError(`${file}: ${error.message}`);
    throw error;
  }
  const header = (records[0] ?? []).map((cell) => cell.trim());
  const indexes = new Map<string, number>();
  for (const column of columns) {
    const index = header.indexOf(column);
    if (index === -1) {
      throw new StockyExportError(`${file} has no "${column}" column. Upload the export as Stocky sent it.`);
    }
    indexes.set(column, index);
  }
  const rows: Row[] = [];
  for (let i = 1; i < records.length; i++) {
    const record = records[i]!;
    if (record.length === 1 && record[0]!.trim() === "") continue;
    rows.push({
      line: i + 1,
      get: (column) => (record[indexes.get(column)!] ?? "").trim(),
    });
  }
  return rows;
}

class Reader {
  readonly problems: StockyProblem[] = [];

  constructor(private readonly file: string) {}

  problem(line: number, message: string): null {
    this.problems.push({ file: this.file, line, message });
    return null;
  }

  text(row: Row, column: string): string | null {
    const value = row.get(column);
    return value === "" ? null : value;
  }

  /** Whole numbers; Stocky writes some as "12.0". */
  quantity(row: Row, column: string, min: number, max: number): number | null {
    const value = row.get(column);
    if (value === "") return null;
    const match = /^(\d{1,9})(?:\.0+)?$/.exec(value);
    const number = match ? Number(match[1]) : NaN;
    if (!Number.isSafeInteger(number) || number < min || number > max) {
      return this.problem(row.line, `${column} "${value}" is not a whole number from ${min} to ${max}.`);
    }
    return number;
  }

  cost(row: Row, column: string): Prisma.Decimal | null {
    const value = row.get(column);
    if (value === "") return null;
    if (!/^\d{1,9}(?:\.\d{1,4})?$/.test(value) || new Prisma.Decimal(value).gt(MAX_UNIT_COST)) {
      return this.problem(row.line, `${column} "${value}" is not a cost this app can store.`);
    }
    return new Prisma.Decimal(value);
  }

  gid(row: Row, column: string, type: "ProductVariant" | "Location"): string | null {
    const value = row.get(column);
    if (!/^\d{1,20}$/.test(value)) {
      return this.problem(row.line, `${column} "${value}" is not a Shopify ID.`);
    }
    return `gid://shopify/${type}/${value}`;
  }
}

function readSuppliers(text: string, problems: StockyProblem[]): StockySupplier[] {
  const reader = new Reader(SUPPLIERS);
  const suppliers: StockySupplier[] = [];
  for (const row of rowsOf(SUPPLIERS, text, [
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
    const currency = row.get("Currency").toUpperCase();
    suppliers.push({
      stockyId,
      line: row.line,
      name,
      hidden: row.get("Hidden") === "true",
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
  problems.push(...reader.problems);
  return suppliers;
}

function readSupplierProducts(
  text: string,
  suppliers: readonly StockySupplier[],
  problems: StockyProblem[],
): StockySupplierProduct[] {
  const reader = new Reader(SUPPLIER_PRODUCTS);
  const currencyOf = new Map(suppliers.map((supplier) => [supplier.stockyId, supplier.currency]));
  const products: StockySupplierProduct[] = [];
  for (const row of rowsOf(SUPPLIER_PRODUCTS, text, [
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
    const supplierCode = reader.text(row, "Supplier code");
    if (supplierCode !== null && supplierCode.length > MAX_SUPPLIER_CODE) {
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
      supplierCode,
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
  problems.push(...reader.problems);
  return products;
}

/** The levels that have a value, or null when none has. */
function levelsSet(changes: Partial<VariantRuleValues>): Partial<VariantRuleValues> | null {
  const set = Object.entries(changes).filter(([, value]) => value !== null && value !== undefined);
  return set.length > 0 ? Object.fromEntries(set) : null;
}

function readVariantLevels(text: string, problems: StockyProblem[]): StockyLevels[] {
  const reader = new Reader(VARIANTS);
  const levels: StockyLevels[] = [];
  for (const row of rowsOf(VARIANTS, text, [
    "Variant Shopify ID", "Minimum stock", "Shelf limit", "Manual reorder point", "Lead time",
  ])) {
    const changes = levelsSet({
      minimumQuantity: reader.quantity(row, "Minimum stock", 0, MAX_QUANTITY),
      shelfLimitQuantity: reader.quantity(row, "Shelf limit", 0, MAX_QUANTITY),
      reorderPointQuantity: reader.quantity(row, "Manual reorder point", 0, MAX_QUANTITY),
      leadTimeDays: reader.quantity(row, "Lead time", 0, MAX_LEAD_TIME_DAYS),
    });
    if (!changes) continue;
    const variantGid = reader.gid(row, "Variant Shopify ID", "ProductVariant");
    if (variantGid) levels.push({ variantGid, changes });
  }
  problems.push(...reader.problems);
  return levels;
}

function readLocationLevels(text: string, problems: StockyProblem[]): StockyLocationLevels[] {
  const reader = new Reader(LOCATION_LEVELS);
  const levels: StockyLocationLevels[] = [];
  for (const row of rowsOf(LOCATION_LEVELS, text, [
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
  problems.push(...reader.problems);
  return levels;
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

/** Reads a Stocky data export ZIP. Throws StockyExportError for an unusable file. */
export function readStockyExport(zip: Buffer): StockyExport {
  let files: Map<string, Buffer>;
  try {
    files = readZipEntries(
      zip,
      new Set([MANIFEST, SUPPLIERS, SUPPLIER_PRODUCTS, VARIANTS, LOCATION_LEVELS]),
      { maxEntries: MAX_ENTRIES, maxEntryBytes: MAX_ENTRY_BYTES },
    );
  } catch (error) {
    if (error instanceof ZipReadError) throw new StockyExportError(error.message);
    throw error;
  }
  const text = (name: string): string | undefined => files.get(name)?.toString("utf8");
  const generatedAt = readManifest(text(MANIFEST));
  for (const name of [SUPPLIERS, SUPPLIER_PRODUCTS, VARIANTS]) {
    if (!files.has(name)) {
      throw new StockyExportError(`The export has no ${name}. Upload the export as Stocky sent it.`);
    }
  }

  const problems: StockyProblem[] = [];
  const suppliers = readSuppliers(text(SUPPLIERS)!, problems);
  const supplierProducts = readSupplierProducts(text(SUPPLIER_PRODUCTS)!, suppliers, problems);
  const variantLevels = readVariantLevels(text(VARIANTS)!, problems);
  const locationText = text(LOCATION_LEVELS);
  const locationLevels = locationText === undefined ? [] : readLocationLevels(locationText, problems);
  return { generatedAt, suppliers, supplierProducts, variantLevels, locationLevels, problems };
}
