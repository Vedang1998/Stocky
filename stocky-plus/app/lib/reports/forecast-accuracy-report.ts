/**
 * Forecast accuracy: how well the Stocky Parity "Last X days" method would have
 * predicted the range. The forecast for each variant is its average daily net
 * units over the X days before the range, times the days in the range. It is
 * compared with the net units the variant really sold in the range. Nothing
 * here is stored or learned; both sides come from the order history.
 */
import { Decimal } from "../analytics/money";
import { aggregateVariantWindow } from "../analytics/net-units";
import {
  addLocalDays,
  diffLocalDays,
  type LocalDate,
} from "../analytics/shop-calendar";
import { formatCell } from "./present";
import {
  diagnosticNotices,
  identityColumns,
  IDENTITY_SEARCH_KEYS,
  NO_ORDERS_NOTICE,
  SALES_METHOD_NOTES,
  VENDOR_FACET,
  type SalesReportInput,
} from "./sales-reports";
import type { ReportData, ReportNotice, ReportTile } from "./types";
import type { VariantInfo } from "./variant-directory";

export const FORECAST_SAMPLE_DAYS = [7, 14, 30, 60, 90] as const;
export const DEFAULT_FORECAST_SAMPLE_DAYS = 30;

export type ForecastAccuracyInput = SalesReportInput & {
  /** First and last day of the range being predicted. */
  rangeStart: LocalDate;
  rangeEnd: LocalDate;
  /** Days before the range used to build the forecast. */
  sampleDays: number;
  today: LocalDate;
};

export type ForecastAccuracyRow = {
  info: VariantInfo;
  /** Net units in the sample window, never below zero. */
  sampleUnits: number;
  /** Predicted units for the range, rounded to whole units. */
  forecast: number;
  /** Net units really sold in the range, never below zero. */
  actual: number;
  /** Forecast minus actual: above zero is over-forecast. */
  error: number;
  /** |error| ÷ actual; null when nothing sold. */
  absolutePercentError: Decimal | null;
};

const FORECAST_DEFINITION =
  "Net units in the days before the range ÷ those days × the days in the range, rounded half up to whole units. This is the Stocky Parity “Last X days” method.";
const ACTUAL_DEFINITION =
  "Net units sold in the range, as in the sales reports. A variant whose returns outweigh its orders counts as zero.";
const ERROR_DEFINITION =
  "Forecast − actual. Above zero the forecast was too high; below zero it was too low.";
const APE_DEFINITION =
  "|Forecast − actual| ÷ actual. Blank when nothing sold, because the error cannot be divided by zero.";

function count(value: number): string {
  return formatCell("integer", value, "");
}

function ratio(part: number, whole: number): Decimal | null {
  return whole > 0 ? new Decimal(part).dividedBy(whole) : null;
}

export function buildForecastAccuracyReport(
  input: ForecastAccuracyInput,
): ReportData<ForecastAccuracyRow> {
  const rangeDays = diffLocalDays(input.rangeStart, input.rangeEnd) + 1;
  const sampleWindow = {
    startLocalDate: addLocalDays(input.rangeStart, -input.sampleDays),
    endLocalDate: addLocalDays(input.rangeStart, -1),
  };
  const rangeWindow = {
    startLocalDate: input.rangeStart,
    endLocalDate: input.rangeEnd,
  };
  const sample = new Map(
    aggregateVariantWindow(input.history.events, sampleWindow).map((w) => [
      w.variantGid,
      Math.max(0, w.netUnits),
    ]),
  );
  const actuals = new Map(
    aggregateVariantWindow(input.history.events, rangeWindow).map((w) => [
      w.variantGid,
      Math.max(0, w.netUnits),
    ]),
  );

  const rows: ForecastAccuracyRow[] = [];
  for (const variantGid of new Set([...sample.keys(), ...actuals.keys()])) {
    const sampleUnits = sample.get(variantGid) ?? 0;
    const actual = actuals.get(variantGid) ?? 0;
    if (sampleUnits === 0 && actual === 0) continue;
    const forecast = new Decimal(sampleUnits)
      .dividedBy(input.sampleDays)
      .times(rangeDays)
      .toDecimalPlaces(0, Decimal.ROUND_HALF_UP)
      .toNumber();
    const error = forecast - actual;
    rows.push({
      info: input.directory(variantGid),
      sampleUnits,
      forecast,
      actual,
      error,
      absolutePercentError: ratio(Math.abs(error), actual),
    });
  }

  const notices: ReportNotice[] = [];
  const { coverage } = input.history;
  if (coverage.historyStartLocalDate == null) {
    notices.push(NO_ORDERS_NOTICE);
  } else if (coverage.startsBeforeCoverage) {
    const rangeAlso = input.rangeStart < coverage.historyStartLocalDate;
    notices.push({
      tone: "warning",
      heading: rangeAlso
        ? "Part of the range and its sample period are before your imported order history"
        : "Part of the sample period is before your imported order history",
      body: rangeAlso
        ? `Order history starts on ${coverage.historyStartLocalDate}. Days before it are missing, not zero, from both the forecast and the actual sales, so the errors here do not mean much.`
        : `Order history starts on ${coverage.historyStartLocalDate}. Days before it are missing, not zero, so forecasts are too low for the affected variants.`,
    });
  }
  notices.push(...diagnosticNotices(input.history.diagnostics));
  if (input.rangeEnd >= input.today) {
    notices.push({
      tone: "warning",
      heading: "The range is not over yet",
      body: `Sales for ${input.today} onward are not in yet, but the forecast covers all ${rangeDays} days. Forecasts look too high until the range ends.`,
    });
  }

  return {
    columns: [
      ...identityColumns<ForecastAccuracyRow>(),
      {
        key: "sampleUnits",
        label: "Units in sample",
        kind: "integer",
        definition: `Net units in the ${input.sampleDays} days before the range.`,
        value: (r) => r.sampleUnits,
      },
      {
        key: "forecast",
        label: "Forecast",
        kind: "integer",
        definition: FORECAST_DEFINITION,
        value: (r) => r.forecast,
      },
      {
        key: "actual",
        label: "Actual",
        kind: "integer",
        definition: ACTUAL_DEFINITION,
        value: (r) => r.actual,
      },
      {
        key: "error",
        label: "Error",
        kind: "integer",
        definition: ERROR_DEFINITION,
        value: (r) => r.error,
      },
      {
        key: "absolutePercentError",
        label: "Absolute % error",
        kind: "percent",
        definition: APE_DEFINITION,
        value: (r) => r.absolutePercentError,
      },
    ],
    rows,
    rowKey: (row) => row.info.variantGid,
    defaultSort: { key: "actual", direction: "desc" },
    facets: [VENDOR_FACET],
    searchKeys: IDENTITY_SEARCH_KEYS,
    summarize: (shown): ReportTile[] => {
      const forecast = shown.reduce((n, r) => n + r.forecast, 0);
      const actual = shown.reduce((n, r) => n + r.actual, 0);
      const absolute = shown.reduce((n, r) => n + Math.abs(r.error), 0);
      const wape = ratio(absolute, actual);
      return [
        { label: "Variants", value: count(shown.length) },
        { label: "Forecast units", value: count(forecast) },
        { label: "Actual units", value: count(actual) },
        {
          label: "Weighted error",
          value: wape ? formatCell("percent", wape, "") : "—",
          detail: "Sum of |error| ÷ sum of actual",
        },
        {
          label: "Bias",
          value:
            actual > 0
              ? formatCell(
                  "percent",
                  new Decimal(forecast - actual).dividedBy(actual),
                  "",
                )
              : "—",
          detail: "Above zero means forecasts ran high",
        },
      ];
    },
    notices,
    dataAsOf: input.history.coverage.latestOrderChangeAt,
    methodNotes: [
      ...SALES_METHOD_NOTES.slice(0, 3),
      `Each forecast uses the ${input.sampleDays} days immediately before the range. Change the sample length above; pick the range you want to test.`,
      "Weighted error is the sum of the absolute errors ÷ the sum of actual units, so busy variants count for more. Bias is the sum of the errors ÷ the sum of actual units.",
      "This tests the Stocky Parity method only. It does not test Smart Forecast models and it does not store or change any forecast.",
    ],
  };
}
