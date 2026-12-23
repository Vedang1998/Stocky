import type { ColumnKind, ReportSort } from "./types";

type CardColumn = { key: string; kind: ColumnKind };

export type PhoneCard = {
  /** The column that names the card. */
  nameKey: string;
  /** Columns written under the name (variant and SKU), in order. */
  subtitleKeys: string[];
  /** Up to three columns shown on the closed card. */
  figureKeys: string[];
  /**
   * The subtitle columns that are also written under the name on a computer
   * instead of getting a column of their own (variant and SKU of a product).
   */
  foldedKeys: string[];
};

const FIGURES_ON_CARD = 3;
/** Written under the name; a row per location needs the location to tell cards apart. */
const SUBTITLE_KEYS = ["variant", "sku", "location"];
/** Of those, the ones that describe the product and fold under its name on a computer. */
const PRODUCT_DETAIL_KEYS = ["variant", "sku"];
/** A status or a "saved at" time says how a row is, not what it is, and can be blank. */
const NEVER_NAMES = ["status", "capturedAt"];

const isNumber = (kind: ColumnKind) =>
  kind === "integer" || kind === "money" || kind === "percent";

/**
 * Which columns a report's phone card shows without a tap. One rule for every
 * report: the card is named by the product when the report has one, otherwise
 * by its first text column that is not a status (a PO number, a supplier),
 * otherwise by the first column. The figures are the column the report is
 * sorted by, then number and money columns in order, then whatever else runs
 * out last. The computer table lists the other columns too, with the name
 * column first (so where the name was not the first column the order differs
 * from the CSV), except `foldedKeys`, which sit under the name instead.
 */
export function phoneCard(
  columns: readonly CardColumn[],
  sort: ReportSort,
): PhoneCard {
  const name =
    columns.find((column) => column.key === "product") ??
    columns.find(
      (column) => column.kind === "text" && !NEVER_NAMES.includes(column.key),
    ) ??
    columns[0];
  const subtitleKeys = SUBTITLE_KEYS.filter(
    (key) => key !== name.key && columns.some((column) => column.key === key),
  );
  const others = columns.filter(
    (column) => column.key !== name.key && !subtitleKeys.includes(column.key),
  );
  const sorted = others.filter((column) => column.key === sort.key);
  const ordered = [
    ...sorted,
    ...others.filter(
      (column) => column.key !== sort.key && isNumber(column.kind),
    ),
    ...others.filter(
      (column) => column.key !== sort.key && !isNumber(column.kind),
    ),
  ];
  return {
    nameKey: name.key,
    subtitleKeys,
    foldedKeys:
      name.key === "product"
        ? subtitleKeys.filter((key) => PRODUCT_DETAIL_KEYS.includes(key))
        : [],
    figureKeys: ordered.slice(0, FIGURES_ON_CARD).map((column) => column.key),
  };
}
