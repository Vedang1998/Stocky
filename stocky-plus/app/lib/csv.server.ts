/**
 * CSV encoding for merchant exports.
 *
 * Text that reaches an export (product titles, supplier names, notes, SKUs)
 * is merchant- or integration-controlled, and spreadsheet applications
 * evaluate cells that start with a formula trigger. Text cells that could be
 * read as a formula are prefixed with an apostrophe so they open as text.
 * Numeric values (numbers, bigints, Prisma Decimals and strictly numeric
 * strings such as "-12.50") are emitted verbatim so they stay numeric.
 *
 * Output follows RFC 4180: comma separated, CRLF line endings, and fields
 * quoted when they contain a delimiter, quote, line break or edge whitespace.
 */

import { Prisma } from "@prisma/client";
import { CsvNumber, type CsvFlavor } from "./csv-number";
import { downloadHeaders } from "./http/download.server";

export {
  CsvNumber,
  csvFileName,
  csvFlavorOf,
  csvNumber,
  type CsvFlavor,
} from "./csv-number";

export type CsvCell =
  | CsvNumber
  | string
  | number
  | bigint
  | boolean
  | Prisma.Decimal
  | Date
  | null
  | undefined;

/** ASCII and full-width characters that make spreadsheets treat a cell as a formula. */
const FORMULA_TRIGGERS = new Set([
  "=",
  "+",
  "-",
  "@",
  "\t",
  "\r",
  "\n",
  "＝", // FULLWIDTH EQUALS SIGN
  "＋", // FULLWIDTH PLUS SIGN
  "－", // FULLWIDTH HYPHEN-MINUS
  "＠", // FULLWIDTH COMMERCIAL AT
]);

/** A plain decimal literal cannot carry a formula, so it is safe verbatim. */
const NUMERIC_LITERAL = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

const NEEDS_QUOTING = /[",\r\n]|^\s|\s$/;

function neutralizeFormula(text: string): string {
  if (NUMERIC_LITERAL.test(text)) return text;
  const firstVisible = text.trimStart().charAt(0);
  const first = text.charAt(0);
  if (FORMULA_TRIGGERS.has(first) || FORMULA_TRIGGERS.has(firstVisible)) {
    return `'${text}`;
  }
  return text;
}

/** Fields in the Excel spelling are also quoted for a semicolon (and a comma, to be safe). */
const NEEDS_QUOTING_EXCEL = /[";,\r\n]|^\s|\s$/;

function quote(text: string, flavor: CsvFlavor): string {
  const needs = flavor === "excel" ? NEEDS_QUOTING_EXCEL : NEEDS_QUOTING;
  return needs.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** The decimal sign of a number's text, as the file's spelling writes it. */
function decimalSign(text: string, flavor: CsvFlavor): string {
  return flavor === "excel" ? text.replace(".", ",") : text;
}

/**
 * Excel reads a CSV with no byte-order mark in the computer's old text
 * encoding, which turns accented letters into garbage. The mark tells it the
 * file is UTF-8. Other readers, and this app's own CSV import, ignore it.
 */
const BYTE_ORDER_MARK = "\uFEFF";

/** Encode one value as a CSV field. */
export function csvCell(
  value: CsvCell,
  flavor: CsvFlavor = "standard",
): string {
  if (value === null || value === undefined) return "";
  if (value instanceof CsvNumber) {
    return NUMERIC_LITERAL.test(value.text)
      ? decimalSign(value.text, flavor)
      : quote(neutralizeFormula(value.text), flavor);
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? decimalSign(String(value), flavor) : "";
  }
  if (typeof value === "bigint" || typeof value === "boolean") {
    return String(value);
  }
  if (Prisma.Decimal.isDecimal(value)) {
    return decimalSign(value.toString(), flavor);
  }
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? "" : value.toISOString();
  }
  return quote(neutralizeFormula(value), flavor);
}

/** Encode one row (no trailing line break). */
export function csvRow(
  cells: readonly CsvCell[],
  flavor: CsvFlavor = "standard",
): string {
  return cells
    .map((cell) => csvCell(cell, flavor))
    .join(flavor === "excel" ? ";" : ",");
}

/** Encode a header row and data rows as a complete CSV document. */
export function toCsv(
  headers: readonly string[],
  rows: Iterable<readonly CsvCell[]>,
  flavor: CsvFlavor = "standard",
): string {
  const lines = [csvRow(headers, flavor)];
  for (const row of rows) lines.push(csvRow(row, flavor));
  return `${lines.join("\r\n")}\r\n`;
}

/**
 * Build a private, non-cacheable CSV download. `filename` is sanitized; pass
 * the full name including the `.csv` extension.
 */
export function csvDownloadResponse(
  body: string | ReadableStream<Uint8Array>,
  filename: string,
): Response {
  const content =
    typeof body === "string" ? `${BYTE_ORDER_MARK}${body}` : body;
  return new Response(content, {
    headers: downloadHeaders({
      contentType: "text/csv; charset=utf-8",
      filename,
    }),
  });
}
