/**
 * Shared pieces of the purchasing CSV imports (purchase order lines, a
 * supplier's catalog): reading the file, parsing records, finding columns
 * by header name, and finding each row's product by variant ID, barcode or
 * SKU. Every import checks the whole file before it changes anything.
 */
import { Prisma } from "@prisma/client";
import { unguardedText } from "../../lib/csv.server";
import type { TenantDb } from "../../tenant/tenant-db.server";
import type { AdminGraphQLClient } from "../shopify-gql.server";
import { invalidInput } from "./errors";
import { isVariantGid, resolveVariants } from "./variants.server";

/** Largest file accepted, in bytes. */
export const MAX_CSV_IMPORT_BYTES = 1_000_000;
/** Row problems listed before the rest are summarised. */
const MAX_REPORTED_PROBLEMS = 10;
const MAX_CODE_LENGTH = 255;

/**
 * The file's text, read chunk by chunk so that no more than `maxBytes` is
 * ever held; null when the file is larger.
 */
export async function readCsvFile(
  file: Blob,
  maxBytes: number = MAX_CSV_IMPORT_BYTES,
): Promise<string | null> {
  if (file.size > maxBytes) return null;
  const reader = file.stream().getReader();
  const decoder = new TextDecoder("utf-8");
  let text = "";
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > maxBytes) {
      await reader.cancel();
      return null;
    }
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}

/**
 * The CSV text of an uploaded form file, or the message to show beside the
 * file field when there is no file or it is too large.
 */
export async function readUploadedCsv(
  formData: FormData,
  field: string,
): Promise<{ csv: string } | { error: string }> {
  const file = formData.get(field);
  if (!(file instanceof Blob) || file.size === 0) return { error: "Choose a CSV file to import." };
  const csv = await readCsvFile(file);
  return csv === null
    ? { error: `The file is larger than ${MAX_CSV_IMPORT_BYTES / 1_000_000} MB.` }
    : { csv };
}

/**
 * The file's records. A text CSV never holds a NUL; a spreadsheet or a
 * UTF-16 export does, and PostgreSQL cannot look one up or store it. A file
 * saved in an older encoding decodes with replacement characters where its
 * accented letters were, which would end up in names and notes. The
 * apostrophe our own exports put before text such as -ABC is taken off.
 */
export function readCsvRecords(csv: string): string[][] {
  if (csv.includes("\u0000")) {
    throw invalidInput(
      "The file is not plain-text CSV. Save it as CSV UTF-8 and try again.",
    );
  }
  if (csv.includes("\uFFFD")) {
    throw invalidInput(
      "Some letters in the file can't be read. Save it as CSV UTF-8 and try again.",
    );
  }
  return parseCsvRecords(csv, Infinity, separatorOf(csv), true).map((record) =>
    record.map(unguardedText),
  );
}

/**
 * What separates the file's columns, judged by its header line: a comma, or
 * the semicolon or tab spreadsheets write where the comma is the decimal
 * sign. The one that sets a product column apart wins, since another
 * column's name can hold one of the others, as in "Cost (1,5 kg)".
 */
function separatorOf(csv: string): string {
  const header = /^[^\r\n]*/
    .exec(csv)![0]
    .replace(/"([^"]*)"/g, (_quoted, name: string) => name.replace(/[,;\t]/g, " "));
  const present = [",", ";", "\t"].filter((separator) => header.includes(separator));
  const namesProduct = (separator: string) =>
    Object.keys(columnIndexes(header.split(separator), { ...PRODUCT_COLUMN_NAMES, ...BARE_VARIANT })).length > 0;
  return present.find(namesProduct) ?? present[0] ?? ",";
}

/**
 * RFC 4180 records: fields split by `separator` and optionally quoted with
 * doubled quotes inside, CRLF or LF line ends. A leading byte-order mark is
 * ignored.
 * With `maxRows`, reading stops with an error as soon as there would be more
 * rows than that after the header (the first record), so a file of millions
 * of tiny or empty lines costs no more than the limit allows.
 * With `refuseRunOn`, a quoted value of several lines that goes on after its
 * closing quote is refused, and so is one that holds the rest of its row and
 * the start of a later one: a stray quote mark ran rows together.
 */
export function parseCsvRecords(
  text: string,
  maxRows = Infinity,
  separator = ",",
  refuseRunOn = false,
): string[][] {
  const maxRecords = maxRows + 1;
  const source = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const records: string[][] = [];
  let record: string[] = [];
  let field = "";
  let quoted = false;
  let index = 0;
  const endRecord = () => {
    record.push(field);
    if (records.length >= maxRecords) throw tooManyRows(maxRows);
    if (refuseRunOn && runsRowsTogether(record, records[0]?.length ?? 0, separator)) {
      throw strayQuote(records.length + 1);
    }
    records.push(record);
    record = [];
    field = "";
  };

  while (index < source.length) {
    const char = source[index]!;
    if (quoted) {
      if (char === '"') {
        if (source[index + 1] === '"') {
          field += '"';
          index += 2;
          continue;
        }
        quoted = false;
        const next = source[index + 1];
        if (
          refuseRunOn &&
          /[\r\n]/.test(field) &&
          next !== undefined &&
          ![separator, "\r", "\n"].includes(next)
        ) {
          throw strayQuote(records.length + 1);
        }
      } else {
        field += char;
      }
      index++;
      continue;
    }
    if (char === '"' && field === "") {
      quoted = true;
    } else if (char === separator) {
      record.push(field);
      field = "";
    } else if (char === "\n" || char === "\r") {
      endRecord();
      if (char === "\r" && source[index + 1] === "\n") index++;
    } else {
      field += char;
    }
    index++;
  }
  if (quoted) {
    throw invalidInput("The file has a quoted value that never ends.");
  }
  if (field !== "" || record.length > 0) endRecord();
  return records;
}

function strayQuote(row: number) {
  return invalidInput(
    `Row ${row}: a stray quote mark (") runs this row into the next ones. Remove it and try again.`,
  );
}

/**
 * Whether a value of several lines begins with exactly the rest of its own row
 * and ends with exactly the start of a later one. Two columns are too few to
 * tell that from a note with a comma in it.
 */
function runsRowsTogether(record: readonly string[], columns: number, separator: string): boolean {
  if (columns < 3) return false;
  // Prose has a space after its commas; columns do not.
  const separators = (text: string) =>
    text.split(separator).filter((part, index) => index > 0 && !part.startsWith(" ")).length;
  return record.some((value, index) => {
    const lines = value.split(/\r\n|\r|\n/);
    return (
      lines.length > 1 &&
      index + separators(lines[0]!) === columns - 1 &&
      separators(lines.at(-1)!) + record.length - 1 - index === columns - 1
    );
  });
}

function tooManyRows(maxRows: number) {
  return invalidInput(`The file has more than ${maxRows.toLocaleString("en-US")} rows.`);
}

function plainHeading(cell: string): string {
  return cell.trim().toLowerCase().replace(/\s+/g, " ");
}

/** Each column's index, found by any of its accepted header names. */
export function columnIndexes<Column extends string>(
  header: readonly string[],
  names: Record<Column, readonly string[]>,
): Partial<Record<Column, number>> {
  const cells = header.map(plainHeading);
  const indexes: Partial<Record<Column, number>> = {};
  for (const column of Object.keys(names) as Column[]) {
    const found = cells.findIndex((cell) => names[column].includes(cell));
    if (found !== -1) indexes[column] = found;
  }
  return indexes;
}

/** Header names of the columns that say which product a row is for. */
export const PRODUCT_COLUMN_NAMES = {
  variant: ["variant id", "variant gid"],
  barcode: ["barcode", "upc", "ean", "gtin"],
  sku: ["sku"],
} as const;

/** A column that holds variant IDs in some files and a size or color in others. */
const BARE_VARIANT = { bareVariant: ["variant"] } as const;

/** Shopify variant IDs are long; sizes such as 10 or 42 are not. */
const LONG_ID = /^\d{8,20}$/;

export type ProductRef = {
  /** The row's line number in the file, counting the header as 1. */
  line: number;
  variantGid: string | null;
  barcode: string | null;
  sku: string | null;
};

/** A whole number from `min` to `max` written as digits only, else null. */
export function parseWholeNumber(text: string, min: number, max: number): number | null {
  if (!/^\d{1,7}$/.test(text)) return null;
  const value = Number(text);
  return value >= min && value <= max ? value : null;
}

/** A cost such as 12.50 or 12,50, with at most 4 decimals. */
const COST = /^\d{1,6}(?:[.,]\d{1,4})?$/;
/** 1,234 is 1.234 to some and 1234 to others, and so is 1.234. */
const COST_OR_THOUSANDS = /^[1-9]\d{0,2}[.,]\d{3}$/;

/**
 * Reads the costs of one file: a cell's cost up to `max`, or the row's
 * problem. A sign that may separate thousands is refused, unless it is a
 * point in a file that shows no other use of it: no semicolons between its
 * columns and no comma in any cost. Of a cost such as 3,50 written without
 * quote marks between commas, only the 3 is left in the cell; the row then has
 * a value too many.
 */
export function costReader(
  csv: string,
  records: string[][],
  names: readonly string[],
  max: Prisma.Decimal.Value,
  rule: string,
): (line: number, text: string) => Prisma.Decimal | string {
  const header = records[0] ?? [];
  const { cost: columns } = indexesByName(header, { cost: names });
  const separator = separatorOf(csv);
  const commaDecimals =
    separator === ";" ||
    records.slice(1).some((record) => columns.some((column) => record[column]?.includes(",")));
  const cutAtComma = (record: readonly string[], text: string) =>
    separator === "," &&
    /^\d+$/.test(text) &&
    columns.some((column) => {
      const next = (record[column + 1] ?? "").trim();
      const noHeading = (header[column + 1] ?? "").trim() === "";
      return (
        record[column]?.trim() === text &&
        /^\d{1,4}$/.test(next) &&
        (noHeading || record.length > header.length)
      );
    });
  return (line, text) => {
    if (cutAtComma(records[line - 1] ?? [], text)) {
      return `Row ${line}: there are more values than headings. A value with a comma in it, such as 3,50, needs quote marks around it.`;
    }
    if (commaDecimals && COST_OR_THOUSANDS.test(text)) {
      const [whole, rest] = text.split(/[.,]/);
      return `Row ${line}: the cost ${text} can be read as ${whole}.${rest} or as ${whole}${rest}. Write ${whole}.${rest}0 or ${whole}${rest}.`;
    }
    const cost = COST.test(text) ? new Prisma.Decimal(text.replace(",", ".")) : null;
    return cost === null || cost.greaterThan(max) ? `Row ${line}: ${rule}` : cost;
  };
}

/** The column that says which currency a row's cost is in. */
export const CURRENCY_COLUMN = {
  currency: [
    "currency",
    "currency code",
    "cost currency",
    "unit cost currency",
    // As the replenishment worksheet's download calls it.
    "supplier cost currency",
  ],
} as const;

/** The problem with a cost given in another currency than the one it is kept in. */
export function currencyProblem(
  row: { line: number; currency: string | null },
  expected: string,
): string | null {
  if (row.currency === null || row.currency.toUpperCase() === expected) return null;
  return `Row ${row.line}: the cost is in ${row.currency}, but ${expected} is used here.`;
}

/**
 * What to tell the merchant when the file has a price of some kind but no
 * column read as the cost; null when there is nothing to tell. `next` is what
 * to do now that the rest of the file is in: importing it once more would add
 * an order's quantities a second time.
 */
export function unreadCostNotice(
  csv: string,
  names: readonly string[],
  next: string,
): string | null {
  const header = readCsvRecords(csv)[0] ?? [];
  if (columnIndexes(header, { cost: names }).cost !== undefined) return null;
  const price = header.find((cell) => /\b(?:cost|price)\b/i.test(cell) && !/retail|landed/i.test(cell));
  return price === undefined
    ? null
    : `No Cost column was found, so "${price.trim()}" was not read. ${next}`;
}

/** Columns of our own lines file that an import of lines does not read. */
const UNREAD_LINE_COLUMNS = /^(?:discount|tax(?: rate)?|vat)(?: ?%| percent| \(%\))?$|^notes?$/;

/** Names the discount, tax and note columns with something in them; null when there are none. */
export function unreadLineColumnsNotice(csv: string): string | null {
  const [header = [], ...body] = readCsvRecords(csv);
  const unread = header.filter(
    (name, index) =>
      UNREAD_LINE_COLUMNS.test(plainHeading(name)) &&
      body.some((record) => !/^(?:0+(?:[.,]0*)?)?$/.test((record[index] ?? "").trim())),
  );
  if (unread.length === 0) return null;
  const names = unread.map((name) => name.trim());
  const last = names.pop()!;
  return `${names.length > 0 ? `${names.join(", ")} and ${last} were` : `${last} was`} in the file but not read. Enter ${names.length > 0 ? "them" : "it"} on the lines.`;
}

/**
 * What a spreadsheet leaves of a long number, or of a formula that failed, in
 * whichever language it speaks: #REF!, #WERT!, #¿NOMBRE?, #NV.
 */
const SPREADSHEET_DAMAGE =
  /^(?:\d(?:[.,]\d+)?E\+\d+|#(?:[¡¿]?[\p{Lu}\d/.]+[!?]|N\/[ABD]|NV))$/u;

type Cell<Column extends string> = (column: Column) => string | null;

/**
 * The file's rows, each with the product it names and whatever `readRest`
 * makes of its other columns. Blank rows are skipped; a row whose product
 * or other columns have a problem goes to `problems` instead, and so does one
 * whose values do not fit its headings. Cells are trimmed, with empty ones as
 * null.
 */
export function readProductRows<Column extends string, Rest>(
  records: string[][],
  names: Record<Column | keyof typeof PRODUCT_COLUMN_NAMES, readonly string[]>,
  readRest: (line: number, cell: Cell<Column>, columns: Partial<Record<Column, number>>) => Rest | string,
): { rows: Array<ProductRef & Rest>; problems: string[]; columns: Partial<Record<Column, number>> } {
  const [header, ...body] = records;
  if (!header) throw invalidInput("The file is empty.");
  const columns = columnIndexes(header, names) as Partial<
    Record<Column | keyof typeof PRODUCT_COLUMN_NAMES, number>
  >;
  if (columns.variant === undefined) {
    // A column named just "Variant" usually holds a size or color. It is read
    // as an ID when most of its cells are IDs, or when nothing else says which
    // product a row is for; a row with a mistyped one is then refused by name.
    const { bareVariant } = columnIndexes(header, BARE_VARIANT);
    const otherwiseNamed = columns.barcode !== undefined || columns.sku !== undefined;
    if (bareVariant !== undefined && (!otherwiseNamed || holdsVariantIds(body, bareVariant))) {
      columns.variant = bareVariant;
    } else if (!otherwiseNamed) {
      throw invalidInput("The file needs a SKU, Barcode or Variant ID column.");
    }
  }

  const rows: Array<ProductRef & Rest> = [];
  const problems: string[] = [];
  const columnsOf = indexesByName(header, names);
  body.forEach((record, offset) => {
    const line = offset + 2;
    if (record.every((value) => value.trim() === "")) return;
    const reason = misfit(header, record, columnsOf);
    if (reason !== null) {
      problems.push(`Row ${line}: ${reason}`);
      return;
    }
    const cell = (column: Column | keyof typeof PRODUCT_COLUMN_NAMES) => {
      // An unnamed Variant column read as IDs is only in `columns`.
      const indexes = columnsOf[column].length > 0 ? columnsOf[column] : [columns[column] ?? -1];
      return indexes.map((index) => (record[index] ?? "").trim()).find((value) => value !== "") ?? null;
    };
    const ref = readProductRef(line, {
      variant: cell("variant"),
      barcode: cell("barcode"),
      sku: cell("sku"),
    });
    const rest = typeof ref === "string" ? ref : readRest(line, cell, columns);
    if (typeof ref === "string" || typeof rest === "string") {
      problems.push(typeof ref === "string" ? ref : (rest as string));
      return;
    }
    rows.push({ ...ref, ...rest });
  });
  return { rows, problems, columns };
}

/** Every column that has one of a name's accepted headings. */
function indexesByName<Column extends string>(
  header: readonly string[],
  names: Record<Column, readonly string[]>,
): Record<Column, number[]> {
  const headings = header.map(plainHeading);
  return Object.fromEntries(
    Object.entries<readonly string[]>(names).map(([column, accepted]) => [
      column,
      headings.flatMap((heading, index) => (accepted.includes(heading) ? [index] : [])),
    ]),
  ) as Record<Column, number[]>;
}

/** Why a row's values can't be trusted to stand under their headings, or null. */
function misfit(
  header: readonly string[],
  record: readonly string[],
  columnsOf: Record<string, number[]>,
): string | null {
  if (record.slice(header.length).some((cell) => cell.trim() !== "")) {
    return "there are more values than headings. A value with a comma in it, such as 3,50, needs quote marks around it.";
  }
  const value = (index: number) => (record[index] ?? "").trim();
  for (const [column, indexes] of Object.entries(columnsOf)) {
    const [first, ...rest] = indexes.filter((index) => value(index) !== "");
    if (first === undefined) continue;
    const other = rest.find((index) => value(index) !== value(first));
    if (other !== undefined) {
      return `"${header[first]!.trim()}" says ${value(first)} and "${header[other]!.trim()}" says ${value(other)}. Keep only the column to import.`;
    }
    // A damaged product code finds no product and is refused by that.
    if (!(column in PRODUCT_COLUMN_NAMES) && SPREADSHEET_DAMAGE.test(value(first))) {
      return `${value(first)} is a number or formula your spreadsheet could not show in full. Correct the cell and save the file again.`;
    }
  }
  return null;
}

/** Whether most of the column's filled cells are variant IDs. */
function holdsVariantIds(body: readonly string[][], column: number): boolean {
  const filled = body
    .map((record) => (record[column] ?? "").trim())
    .filter((value) => value !== "");
  const ids = filled.filter((value) => LONG_ID.test(value) || isVariantGid(value));
  return ids.length * 2 > filled.length;
}

function variantGidFrom(value: string): string | null {
  if (/^\d{1,20}$/.test(value)) return `gid://shopify/ProductVariant/${value}`;
  return isVariantGid(value) ? value : null;
}

/**
 * The product a row names, or the problem with it. Cells are already
 * trimmed, with empty ones as null.
 */
export function readProductRef(
  line: number,
  cells: { variant: string | null; barcode: string | null; sku: string | null },
): ProductRef | string {
  const variantGid = cells.variant === null ? null : variantGidFrom(cells.variant);
  if (cells.variant !== null && variantGid === null) {
    return `Row ${line}: "${cells.variant}" is not a Shopify variant ID.`;
  }
  if (variantGid === null && cells.barcode === null && cells.sku === null) {
    return `Row ${line}: give a SKU, barcode or variant ID.`;
  }
  if (
    (cells.barcode?.length ?? 0) > MAX_CODE_LENGTH ||
    (cells.sku?.length ?? 0) > MAX_CODE_LENGTH
  ) {
    return `Row ${line}: the SKU or barcode is too long.`;
  }
  return { line, variantGid, barcode: cells.barcode, sku: cells.sku };
}

/** Live variants by exact barcode and by exact SKU. */
async function variantsByCode(
  db: TenantDb,
  barcodes: string[],
  skus: string[],
): Promise<{ barcode: Map<string, string[]>; sku: Map<string, string[]> }> {
  const found = {
    barcode: new Map<string, string[]>(),
    sku: new Map<string, string[]>(),
  };
  if (barcodes.length === 0 && skus.length === 0) return found;
  const rows: Array<{
    shopifyGid: string;
    sku: string | null;
    barcode: string | null;
  }> = await db.shopifyVariantFact.findMany({
    where: {
      existenceState: "LIVE",
      OR: [
        ...(barcodes.length > 0 ? [{ barcode: { in: barcodes } }] : []),
        ...(skus.length > 0 ? [{ sku: { in: skus } }] : []),
      ],
    },
    select: { shopifyGid: true, sku: true, barcode: true },
    orderBy: { shopifyGid: "asc" },
  });
  const wantedBarcodes = new Set(barcodes);
  const wantedSkus = new Set(skus);
  for (const row of rows) {
    if (row.barcode !== null && wantedBarcodes.has(row.barcode)) {
      found.barcode.set(row.barcode, [
        ...(found.barcode.get(row.barcode) ?? []),
        row.shopifyGid,
      ]);
    }
    if (row.sku !== null && wantedSkus.has(row.sku)) {
      found.sku.set(row.sku, [
        ...(found.sku.get(row.sku) ?? []),
        row.shopifyGid,
      ]);
    }
  }
  return found;
}

/**
 * Each row's variant, keyed by line number. A variant ID must be a product
 * of this store; a barcode, or failing that a SKU, must match exactly one
 * live variant. Rows that do not resolve are added to `problems`, and so are
 * rows whose other codes belong to different products, as after sorting one
 * column of a sheet on its own.
 */
export async function matchVariants(
  db: TenantDb,
  refs: readonly ProductRef[],
  problems: string[],
  options: { admin?: AdminGraphQLClient } = {},
): Promise<Map<number, string>> {
  const byCode = await variantsByCode(
    db,
    [...new Set(refs.flatMap((r) => (r.barcode ? [r.barcode] : [])))],
    [...new Set(refs.flatMap((r) => (r.sku ? [r.sku] : [])))],
  );
  const named = [...new Set(refs.flatMap((r) => (r.variantGid ? [r.variantGid] : [])))];
  const live =
    named.length > 0
      ? await resolveVariants(db, named, { admin: options.admin })
      : new Map();

  const matched = new Map<number, string>();
  const match = (ref: ProductRef, variantGid: string, foundBy: string) => {
    for (const [kind, code, found] of [
      ["barcode", ref.barcode, byCode.barcode],
      ["SKU", ref.sku, byCode.sku],
    ] as const) {
      const others = code === null ? undefined : found.get(code);
      if (others && !others.includes(variantGid)) {
        problems.push(`Row ${ref.line}: ${foundBy} and ${kind} ${code} are different products.`);
        return;
      }
    }
    matched.set(ref.line, variantGid);
  };
  for (const ref of refs) {
    if (ref.variantGid) {
      // Named, so a column of other numbers read as IDs can be recognized.
      const id = ref.variantGid.slice(ref.variantGid.lastIndexOf("/") + 1);
      if (live.has(ref.variantGid)) match(ref, ref.variantGid, `variant ID ${id}`);
      else {
        problems.push(`Row ${ref.line}: no product in this store has variant ID ${id}.`);
      }
      continue;
    }
    const [kind, code] = ref.barcode
      ? (["barcode", ref.barcode] as const)
      : (["SKU", ref.sku!] as const);
    const matches = (kind === "barcode" ? byCode.barcode : byCode.sku).get(code) ?? [];
    if (matches.length === 0) {
      problems.push(`Row ${ref.line}: no product has ${kind} ${code}.`);
    } else if (matches.length > 1) {
      problems.push(
        `Row ${ref.line}: ${matches.length} products have ${kind} ${code}; use the variant ID instead.`,
      );
    } else {
      match(ref, matches[0]!, `${kind} ${code}`);
    }
  }
  return matched;
}

/** One refusal listing the first problems, so the merchant can fix the file. */
export function problemMessage(problems: string[]): string {
  const shown = problems.slice(0, MAX_REPORTED_PROBLEMS);
  const more = problems.length - shown.length;
  return [
    "Nothing was imported.",
    ...shown,
    ...(more > 0
      ? [`And ${more} more ${more === 1 ? "row" : "rows"} with problems.`]
      : []),
  ].join(" ");
}
