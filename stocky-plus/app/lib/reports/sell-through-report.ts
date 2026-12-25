/**
 * Sell-through: how much of the stock a variant had to sell was sold in the
 * range. Sales come from the order history and stock from Shopify's current
 * levels; this file only joins, divides and labels them.
 */
import { Decimal } from "../analytics/money";
import {
  countSalesOnce,
  soldWithBundles,
  type BundlePart,
  type SoldUnits,
} from "../analytics/bundle-parts";
import type { LocalDate } from "../analytics/shop-calendar";
import type { StockTotal } from "../analytics/stock-levels.server";
import { formatCell } from "./present";
import {
  identityColumns,
  IDENTITY_SEARCH_KEYS,
  SALES_METHOD_NOTES,
  salesNotices,
  VENDOR_FACET,
  type SalesReportInput,
} from "./sales-reports";
import {
  BUNDLE_PARTS_NOTE,
  latestStockChange,
  stockedVariants,
} from "./stock-reports";
import type { ReportData, ReportNotice, ReportTile } from "./types";
import type { VariantInfo } from "./variant-directory";

export type SellThroughInput = SalesReportInput & {
  stock: readonly StockTotal[];
  bundleParts: readonly BundlePart[];
  today: LocalDate;
};

export type SellThroughRow = {
  info: VariantInfo;
  /** Net units in the range, never below zero for the rate. */
  netUnits: number;
  /** The same units, and how many left in which bundle. */
  units: SoldUnits;
  onHand: number;
  /** Sold ÷ (sold + on hand); null when both are zero. */
  sellThrough: Decimal | null;
};

const NOTHING_SOLD: SoldUnits = { netUnits: 0, byBundle: new Map() };

const SOLD_DEFINITION =
  "Units ordered and added, minus units refunded, returned or removed by an order edit, in the range. A variant whose returns outweigh its orders shows zero.";
const SELL_THROUGH_DEFINITION =
  "Net units sold in the range ÷ (net units sold + units on hand now). 100% means everything available was sold; 0% means nothing sold.";

function rate(sold: number, onHand: number): Decimal | null {
  const available = sold + onHand;
  return available > 0 ? new Decimal(sold).dividedBy(available) : null;
}

function count(value: number): string {
  return formatCell("integer", value, "");
}

export function buildSellThroughReport(
  input: SellThroughInput,
): ReportData<SellThroughRow> {
  const { history, catalog, directory } = input;
  const sold = soldWithBundles(history.events, input.bundleParts);
  const stocked = stockedVariants(catalog.values(), input.stock);

  const rows: SellThroughRow[] = [];
  for (const variant of catalog.values()) {
    if (variant.tracked !== true || !variant.inventoryItemGid) continue;
    const units = sold.get(variant.variantGid) ?? NOTHING_SOLD;
    const netUnits = units.netUnits;
    const onHand = stocked.get(variant.variantGid)?.onHand ?? 0;
    if (netUnits === 0 && onHand === 0) continue;
    rows.push({
      info: directory(variant.variantGid),
      netUnits,
      units,
      onHand,
      sellThrough: rate(netUnits, onHand),
    });
  }

  const notices: ReportNotice[] = [...salesNotices(history)];
  if (history.endLocalDate < input.today) {
    notices.push({
      tone: "warning",
      heading: "Stock is today's, not the end of the range",
      body: `The range ends on ${history.endLocalDate}. On hand is what Shopify reports now, so sell-through for an earlier range is too low for variants that have been restocked since. Use Stock on a past date for earlier stock.`,
    });
  }

  return {
    columns: [
      ...identityColumns<SellThroughRow>(),
      {
        key: "netUnits",
        label: "Net units sold",
        kind: "integer",
        definition: SOLD_DEFINITION,
        value: (r) => r.netUnits,
      },
      {
        key: "onHand",
        label: "On hand now",
        kind: "integer",
        definition:
          "Units on hand across all locations, as Shopify reports them. Negative counts as zero.",
        value: (r) => r.onHand,
      },
      {
        key: "sellThrough",
        label: "Sell-through",
        kind: "percent",
        definition: SELL_THROUGH_DEFINITION,
        value: (r) => r.sellThrough,
      },
    ],
    rows,
    rowKey: (row) => row.info.variantGid,
    defaultSort: { key: "sellThrough", direction: "desc" },
    facets: [VENDOR_FACET],
    searchKeys: IDENTITY_SEARCH_KEYS,
    summarize: (shown): ReportTile[] => {
      const soldTotal = countSalesOnce(
        shown.map((r) => ({ variantGid: r.info.variantGid, sold: r.units })),
      );
      const onHandTotal = shown.reduce((n, r) => n + r.onHand, 0);
      const overall = rate(soldTotal, onHandTotal);
      return [
        { label: "Variants", value: count(shown.length) },
        { label: "Net units sold", value: count(soldTotal) },
        { label: "On hand now", value: count(onHandTotal) },
        {
          label: "Sell-through",
          value: overall ? formatCell("percent", overall, "") : "—",
          detail: "Of the rows shown",
        },
      ];
    },
    notices,
    dataAsOf: latestStockChange(input.stock),
    methodNotes: [
      ...SALES_METHOD_NOTES.slice(0, 3),
      "Only variants with inventory tracking turned on are listed. A variant with no sales and no stock is left out.",
      "A variant whose net units are zero or below (returns outweigh orders) counts as nothing sold.",
      ...(input.bundleParts.length > 0
        ? [
            `${BUNDLE_PARTS_NOTE} The totals count such a sale once: units that left in a bundle are not added again when the bundle has a row of its own.`,
          ]
        : []),
      "Sell-through uses current stock. It is a measure of how much of what you had was sold, not a forecast.",
    ],
  };
}
