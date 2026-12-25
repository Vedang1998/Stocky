/**
 * What a CSV file needs to know about a number and about its two spellings.
 * No server code in here, so a report's table code can use it too.
 */

/**
 * An amount or a measure written as plain decimal text such as "-12.50", which
 * keeps its digits. It is the one kind of text a file for a region with
 * decimal commas rewrites ("12,50"): a SKU or a barcode that happens to look
 * like a number is plain text and is never touched.
 */
export class CsvNumber {
  constructor(readonly text: string) {}
}

/** The number cell for a value that may be missing; null stays an empty cell. */
export function csvNumber(
  value: string | number | { toString(): string } | null | undefined,
): CsvNumber | null {
  if (value === null || value === undefined) return null;
  const text = typeof value === "string" ? value.trim() : value.toString();
  return text === "" ? null : new CsvNumber(text);
}

/**
 * The two spellings of the same file. `standard`: a comma between fields and a
 * dot as the decimal sign, for imports and other programs. `excel`: a semicolon
 * between fields and a comma as the decimal sign, which is how a spreadsheet in
 * a region with decimal commas (Germany, France, Spain, Brazil, ...) opens a
 * file by double click.
 */
export type CsvFlavor = "standard" | "excel";

export const EXCEL_FORMAT_PARAM = "format";

/** Which spelling a download asks for, from `?format=excel` on its address. */
export function csvFlavorOf(url: URL): CsvFlavor {
  return url.searchParams.get(EXCEL_FORMAT_PARAM) === "excel"
    ? "excel"
    : "standard";
}

/** The file name of the Excel spelling, so both can sit in one folder. */
export function csvFileName(filename: string, flavor: CsvFlavor): string {
  return flavor === "excel"
    ? filename.replace(/(\.csv)?$/i, "-excel.csv")
    : filename;
}

/** The address of a download, asking for the Excel spelling. */
export function excelCsvHref(href: string): string {
  return `${href}${href.includes("?") ? "&" : "?"}${EXCEL_FORMAT_PARAM}=excel`;
}

export const EXCEL_CSV_LABEL = "Download for Excel (semicolons)";

/** One line under the button: when to choose it. */
export const EXCEL_CSV_HELP =
  "Choose this if your spreadsheet writes decimals with a comma (Germany, France, Spain, Brazil and others) and the normal file opens in one column or with wrong numbers.";
