/**
 * Overstock: variants that sell, but whose stock on hand would last far longer
 * than a chosen number of days at the pace they sold in the range.
 *
 * Pace = net units sold in the range ÷ the days in the range that the order
 * history covers (a range starting before the history begins is counted from
 * the history's first day). Days of cover = units on hand now ÷ pace. A
 * variant is listed when its cover is above the chosen number of days. A
 * variant with stock but no sales in the range is not
 * overstock here: it is Dead stock, which has its own report.
 */
import { Decimal, ZERO } from "../analytics/money";
import { soldWithBundles, type BundlePart } from "../analytics/bundle-parts";
import { diffLocalDays, type LocalDate } from "../analytics/shop-calendar";
import type { StockTotal } from "../analytics/stock-levels.server";
import { countOf, formatCell } from "./present";
import {
  IDENTITY_SEARCH_KEYS,
  SALES_METHOD_NOTES,
  VENDOR_FACET,
  identityColumns,
  salesNotices,
  type SalesReportInput,
} from "./sales-reports";
import {
  BUNDLE_PARTS_NOTE,
  latestStockChange,
  stockedVariants,
  unitCostIn,
} from "./stock-reports";
import type { ReportData, ReportNotice } from "./types";
import type { VariantInfo } from "./variant-directory";

export type OverstockInput = SalesReportInput & {
  stock: readonly StockTotal[];
  today: LocalDate;
  bundleParts: readonly BundlePart[];
  /** Listed when days of cover are above this. */
  coverDays: number;
};

export type OverstockRow = {
  info: VariantInfo;
  onHand: number;
  netUnits: number;
  /** Net units ÷ days in the range. */
  unitsPerDay: Decimal;
  /** On hand ÷ units per day. */
  daysOfCover: Decimal;
  /** Units beyond what the pace uses in the cover days, rounded down. */
  excessUnits: number;
  unitCost: Decimal | null;
  /** Excess units × today's cost; null without a cost in the shop currency. */
  excessAtCost: Decimal | null;
};

function dec(value: Decimal, places: number): string {
  return value.toDecimalPlaces(places, Decimal.ROUND_HALF_UP).toFixed(places);
}

export function buildOverstockReport(
  input: OverstockInput,
): ReportData<OverstockRow> {
  const { history, catalog, directory, currencyCode } = input;
  // Days before the order history begins are missing, not zero: counting them
  // would lower the pace and stretch the cover.
  const historyStart = history.coverage.historyStartLocalDate;
  const paceStart =
    historyStart && historyStart > history.startLocalDate
      ? historyStart
      : history.startLocalDate;
  const days = Math.max(
    1,
    diffLocalDays(paceStart, history.endLocalDate) + 1,
  );
  const sold = soldWithBundles(
    history.events.filter((event) => event.localDate >= paceStart),
    input.bundleParts,
  );

  const rows: OverstockRow[] = [];
  let noSales = 0;
  for (const { variant, onHand } of stockedVariants(
    catalog.values(),
    input.stock,
  ).values()) {
    const netUnits = sold.get(variant.variantGid)?.netUnits ?? 0;
    if (netUnits === 0) {
      noSales += 1;
      continue;
    }
    const unitsPerDay = new Decimal(netUnits).dividedBy(days);
    const daysOfCover = new Decimal(onHand).dividedBy(unitsPerDay);
    if (daysOfCover.lessThanOrEqualTo(input.coverDays)) continue;
    const excessUnits = Math.max(
      0,
      new Decimal(onHand)
        .minus(unitsPerDay.times(input.coverDays))
        .floor()
        .toNumber(),
    );
    const unitCost = unitCostIn(variant, currencyCode);
    rows.push({
      info: directory(variant.variantGid),
      onHand,
      netUnits,
      unitsPerDay,
      daysOfCover,
      excessUnits,
      unitCost,
      excessAtCost: unitCost ? unitCost.times(excessUnits) : null,
    });
  }

  const notices: ReportNotice[] = [...salesNotices(history)];
  if (history.endLocalDate < input.today) {
    notices.push({
      tone: "warning",
      heading: "Stock is today's, not the end of the range",
      body: `The range ends on ${history.endLocalDate}. On hand is what Shopify reports now, while the pace is from the range, so a variant restocked or sold down since may be misjudged.`,
    });
  }
  if (noSales > 0) {
    notices.push({
      tone: "info",
      heading: `${countOf(noSales, "variant has", "variants have")} stock but no sales in the range`,
      body: "They are not overstock here, because there is no pace to measure cover against. Dead stock lists them.",
    });
  }

  return {
    columns: [
      ...identityColumns<OverstockRow>(),
      {
        key: "onHand",
        label: "On hand now",
        kind: "integer",
        definition:
          "Units on hand across all locations, as Shopify reports them. Negative counts as zero.",
        value: (r) => r.onHand,
      },
      {
        key: "netUnits",
        label: "Net units sold",
        kind: "integer",
        definition:
          "Units ordered and added, minus units refunded, returned or removed by an edit, on the days of the range that the order history covers. Below zero counts as zero.",
        value: (r) => r.netUnits,
      },
      {
        key: "unitsPerDay",
        label: "Units per day",
        kind: "text",
        definition:
          "Net units sold ÷ days in the range that the order history covers, to two decimals.",
        value: (r) => dec(r.unitsPerDay, 2),
      },
      {
        key: "daysOfCover",
        label: "Days of cover",
        kind: "text",
        definition:
          "Units on hand ÷ units per day, to one decimal: how long the stock lasts at the pace of the range.",
        value: (r) => dec(r.daysOfCover, 1),
      },
      {
        key: "excessUnits",
        label: "Excess units",
        kind: "integer",
        definition:
          "Units on hand minus what the pace sells in the chosen cover days, rounded down.",
        value: (r) => r.excessUnits,
      },
      {
        key: "excessAtCost",
        label: "Excess at cost",
        kind: "money",
        definition:
          "Excess units × today's Shopify cost per item. Blank when there is no cost in the shop currency.",
        value: (r) => r.excessAtCost,
      },
    ],
    rows,
    rowKey: (row) => row.info.variantGid,
    defaultSort: { key: "excessAtCost", direction: "desc" },
    facets: [VENDOR_FACET],
    searchKeys: IDENTITY_SEARCH_KEYS,
    summarize: (shown) => {
      const costed = shown.filter((r) => r.excessAtCost !== null);
      const excessCost = costed.reduce((t, r) => t.plus(r.excessAtCost!), ZERO);
      return [
        { label: "Variants", value: formatCell("integer", shown.length, "") },
        {
          label: "Excess units",
          value: formatCell(
            "integer",
            shown.reduce((t, r) => t + r.excessUnits, 0),
            "",
          ),
        },
        {
          label: "Excess at cost",
          value: formatCell("money", excessCost, currencyCode),
          detail:
            costed.length === shown.length
              ? "At today's cost"
              : `${costed.length} of ${shown.length} rows have a cost`,
        },
      ];
    },
    notices,
    dataAsOf: latestStockChange(input.stock),
    methodNotes: [
      "Pace is the average over the whole range, so a seasonal or one-off spike in the range makes cover look shorter than it is, and a quiet range makes it look longer. Choose a range that reflects normal selling.",
      "Days of cover use stock now, not stock at the end of the range, and do not count stock already on order or in transit.",
      "A variant with stock and no sales in the range is left to Dead stock. Only variants with inventory tracking turned on are listed.",
      ...(input.bundleParts.length > 0 ? [BUNDLE_PARTS_NOTE] : []),
      "Cost is today's Shopify cost per item in the shop currency.",
      ...SALES_METHOD_NOTES.slice(0, 3),
    ],
  };
}
