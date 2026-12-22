/**
 * Count accuracy: one row per stocktake completed in the range, saying how
 * well the stock on record matched what was counted.
 *
 * A counted line is "exact" when its change is zero: counted minus the quantity
 * expected when the line joined the count, or minus the quantity Shopify showed
 * when stock moved during the count. Lines never counted are left
 * out and named in a notice. A line is measured like the stocktake page does
 * (`stocktakeLineDelta`). Values use the cost saved at completion, else today's.
 */
import type { CatalogVariant } from "../analytics/catalog.server";
import { Decimal, ZERO } from "../analytics/money";
import { localDateOf, type LocalDate } from "../analytics/shop-calendar";
import type { StocktakeLine } from "../analytics/stock-documents.server";
import type { StockLocation } from "../analytics/stock-levels.server";
import { countOf, formatCell } from "./present";
import { stocktakeLineDelta } from "../../services/stocktakes/stocktake-delta";
import { locationNamer } from "./stock-document-reports";
import { unitCostIn } from "./stock-reports";
import type { ReportData, ReportNotice } from "./types";

export type CountAccuracyInput = {
  lines: readonly StocktakeLine[];
  catalog: ReadonlyMap<string, CatalogVariant>;
  locations: readonly StockLocation[];
  timeZone: string;
  currencyCode: string;
};

export type CountAccuracyRow = {
  stocktakeId: string;
  name: string;
  location: string;
  completedDate: LocalDate;
  linesCounted: number;
  linesExact: number;
  /** Exact lines ÷ lines counted. */
  accuracy: Decimal;
  unitsOver: number;
  unitsShort: number;
  /** Cost of the units found over; null when no variance line has a cost. */
  valueOver: Decimal | null;
  /** Cost of the units found short ("shrink"); null when no variance line has a cost. */
  valueShort: Decimal | null;
  /** Variance lines with no cost, left out of the two values. */
  uncostedVariances: number;
};

/** The cost saved when the count was completed, else today's Shopify cost; shop currency only. */
function costOf(
  line: StocktakeLine,
  input: CountAccuracyInput,
): Decimal | null {
  if (
    line.unitCostAmount !== null &&
    line.unitCostCurrencyCode === input.currencyCode
  ) {
    return line.unitCostAmount;
  }
  const variant = input.catalog.get(line.variantGid);
  return variant ? unitCostIn(variant, input.currencyCode) : null;
}

function count(value: number): string {
  return formatCell("integer", value, "");
}

export function buildCountAccuracyReport(
  input: CountAccuracyInput,
): ReportData<CountAccuracyRow> {
  const locationName = locationNamer(input.locations);
  let uncounted = 0;
  const groups = new Map<string, StocktakeLine[]>();
  for (const line of input.lines) {
    if (line.countedQty === null) {
      uncounted += 1;
      continue;
    }
    const list = groups.get(line.stocktakeId) ?? [];
    list.push(line);
    groups.set(line.stocktakeId, list);
  }

  const rows = [...groups.entries()].map(([stocktakeId, lines]) => {
    let exact = 0;
    let over = 0;
    let short = 0;
    let valueOver: Decimal | null = null;
    let valueShort: Decimal | null = null;
    let uncosted = 0;
    for (const line of lines) {
      const variance = stocktakeLineDelta(line)!;
      if (variance === 0) {
        exact += 1;
        continue;
      }
      if (variance > 0) over += variance;
      else short += -variance;
      const cost = costOf(line, input);
      if (cost === null) {
        uncosted += 1;
        continue;
      }
      const value = cost.times(Math.abs(variance));
      if (variance > 0) valueOver = (valueOver ?? ZERO).plus(value);
      else valueShort = (valueShort ?? ZERO).plus(value);
    }
    const first = lines[0]!;
    return {
      stocktakeId,
      name: first.stocktakeName,
      location: locationName(first.locationGid),
      completedDate: localDateOf(first.completedAt, input.timeZone),
      linesCounted: lines.length,
      linesExact: exact,
      accuracy: new Decimal(exact).dividedBy(lines.length),
      unitsOver: over,
      unitsShort: short,
      valueOver,
      valueShort,
      uncostedVariances: uncosted,
    } satisfies CountAccuracyRow;
  });

  const notices: ReportNotice[] = [];
  if (uncounted > 0) {
    notices.push({
      tone: "info",
      heading: `${countOf(uncounted, "line was", "lines were")} never counted`,
      body: "A line added to a stocktake but left without a count is not part of the accuracy figures.",
    });
  }
  const uncosted = rows.reduce((t, r) => t + r.uncostedVariances, 0);
  if (uncosted > 0) {
    notices.push({
      tone: "warning",
      heading: `${countOf(uncosted, "line with a variance has", "lines with a variance have")} no cost`,
      body: "The value over and value short leave out lines for a variant without a cost in your store currency. Add a cost per item in Shopify to value them.",
    });
  }

  return {
    columns: [
      {
        key: "completed",
        label: "Completed",
        kind: "date",
        value: (r) => r.completedDate,
      },
      {
        key: "stocktake",
        label: "Stocktake",
        kind: "text",
        value: (r) => r.name,
      },
      {
        key: "location",
        label: "Location",
        kind: "text",
        value: (r) => r.location,
      },
      {
        key: "counted",
        label: "Lines counted",
        kind: "integer",
        definition:
          "Lines that were counted. Lines never counted are left out.",
        value: (r) => r.linesCounted,
      },
      {
        key: "exact",
        label: "Lines exact",
        kind: "integer",
        definition:
          "Counted lines where the count equalled the quantity expected when the line was added.",
        value: (r) => r.linesExact,
      },
      {
        key: "accuracy",
        label: "Accuracy",
        kind: "percent",
        definition: "Lines exact ÷ lines counted.",
        value: (r) => r.accuracy,
      },
      {
        key: "unitsOver",
        label: "Units over",
        kind: "integer",
        definition: "Units found beyond what was expected, over all lines.",
        value: (r) => r.unitsOver,
      },
      {
        key: "unitsShort",
        label: "Units short",
        kind: "integer",
        definition: "Units missing against what was expected, over all lines.",
        value: (r) => r.unitsShort,
      },
      {
        key: "valueOver",
        label: "Value over",
        kind: "money",
        definition:
          "Units over × cost per item. Blank when no line with units over has a cost.",
        value: (r) => r.valueOver,
      },
      {
        key: "valueShort",
        label: "Value short",
        kind: "money",
        definition:
          "Units short × cost per item: the cost of stock that was not there. Blank when no line with units short has a cost.",
        value: (r) => r.valueShort,
      },
    ],
    rows,
    rowKey: (row) => row.stocktakeId,
    defaultSort: { key: "completed", direction: "desc" },
    facets: [{ key: "location", label: "Location", value: (r) => r.location }],
    searchKeys: ["stocktake", "location"],
    summarize: (shown) => {
      const lines = shown.reduce((t, r) => t + r.linesCounted, 0);
      const exact = shown.reduce((t, r) => t + r.linesExact, 0);
      const short = shown.reduce<Decimal>(
        (t, r) => (r.valueShort ? t.plus(r.valueShort) : t),
        ZERO,
      );
      return [
        { label: "Stocktakes", value: count(shown.length) },
        { label: "Lines counted", value: count(lines) },
        {
          label: "Accuracy",
          value:
            lines === 0
              ? "—"
              : formatCell("percent", new Decimal(exact).dividedBy(lines), ""),
          detail: "Exact lines over all lines counted",
        },
        {
          label: "Value short",
          value: formatCell("money", short, input.currencyCode),
          detail: "Lines without a cost are not included",
        },
      ];
    },
    notices,
    dataAsOf: "live",
    methodNotes: [
      "A stocktake is listed by the day it was completed, in your store's time zone. Stocktakes still in progress and cancelled stocktakes are not included.",
      "A line is exact only when the count equals the quantity on record: the quantity expected when the line was added, or the quantity Shopify showed if stock moved during the count. A small miscount counts as a miss, so accuracy is a strict measure.",
      "Value uses the cost per item saved when the count was completed. A line with none saved uses today's Shopify cost, so for those the value can move when costs change.",
      "A count taken after stock moved in Shopify during the count is measured from the quantity Shopify showed when the movement was found, as on the stocktake page. Stock that sold during the count is not shrink.",
    ],
  };
}
