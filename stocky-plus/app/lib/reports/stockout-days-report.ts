/**
 * Stockout days: for each variant that had no stock at any location on a day
 * the app saved, how many saved days that was, over the range.
 *
 * Stock comes from the app's own end-of-day copies (Shopify keeps no stock
 * history). A saved day counts as out of stock when every location's available
 * quantity was reported and none was above 0. A day with an unreported
 * location is unknown and is not counted, and a day the variant had no saved
 * stock row (inventory tracking off) is not counted either. Only variants in
 * the catalogue are listed.
 */
import type { CatalogVariant } from "../analytics/catalog.server";
import { Decimal } from "../analytics/money";
import { diffLocalDays, type LocalDate } from "../analytics/shop-calendar";
import type {
  OutOfStockDay,
  StockSnapshotDay,
} from "../analytics/stock-history.server";
import { countOf, formatCell } from "./present";
import { IDENTITY_SEARCH_KEYS, identityColumns } from "./sales-reports";
import type { ReportData, ReportNotice } from "./types";
import type { VariantInfo } from "./variant-directory";

export type StockoutDaysInput = {
  requestedStart: LocalDate;
  requestedEnd: LocalDate;
  /** Captured days in the range, oldest first. */
  snapshots: readonly StockSnapshotDay[];
  firstCapturedDate: LocalDate | null;
  outOfStock: readonly OutOfStockDay[];
  /** Days in the range with a saved stock row, per variant. */
  trackedDays: ReadonlyMap<string, number>;
  catalog: ReadonlyMap<string, CatalogVariant>;
};

export type StockoutDaysRow = {
  info: VariantInfo;
  daysOut: number;
  savedDays: number;
  /** Saved days on which the variant had a stock row (inventory tracked). */
  trackedDays: number;
  /** Days out ÷ tracked days. */
  shareOut: Decimal;
  /** Longest run of consecutive calendar days out of stock. */
  longestRun: number;
  firstOutDate: LocalDate;
  lastOutDate: LocalDate;
  /** Out of stock on the last saved day in the range. */
  outNow: boolean;
};

function infoOf(variant: CatalogVariant): VariantInfo {
  const title = variant.variantTitle;
  return {
    variantGid: variant.variantGid,
    product: variant.productTitle,
    variant: !title || title === "Default Title" ? "" : title,
    sku: variant.sku,
    vendor: variant.vendor,
    productType: variant.productType,
    inCatalog: true,
  };
}

function longestRunOf(dates: readonly LocalDate[]): number {
  let longest = 0;
  let run = 0;
  let previous: LocalDate | null = null;
  for (const date of dates) {
    run =
      previous !== null && diffLocalDays(previous, date) === 1 ? run + 1 : 1;
    if (run > longest) longest = run;
    previous = date;
  }
  return longest;
}

export function buildStockoutDaysReport(
  input: StockoutDaysInput,
): ReportData<StockoutDaysRow> {
  const savedDays = input.snapshots.length;
  const lastSaved = savedDays
    ? input.snapshots[savedDays - 1]!.localDate
    : null;

  const datesByVariant = new Map<string, LocalDate[]>();
  for (const day of input.outOfStock) {
    const dates = datesByVariant.get(day.variantGid);
    if (dates) dates.push(day.localDate);
    else datesByVariant.set(day.variantGid, [day.localDate]);
  }

  const rows: StockoutDaysRow[] = [];
  let outsideCatalog = 0;
  for (const [variantGid, unsorted] of datesByVariant) {
    const variant = input.catalog.get(variantGid);
    if (!variant) {
      outsideCatalog += 1;
      continue;
    }
    const dates = [...unsorted].sort();
    const tracked = Math.max(
      input.trackedDays.get(variantGid) ?? dates.length,
      dates.length,
    );
    rows.push({
      info: infoOf(variant),
      daysOut: dates.length,
      savedDays,
      trackedDays: tracked,
      shareOut: new Decimal(dates.length).dividedBy(tracked),
      longestRun: longestRunOf(dates),
      firstOutDate: dates[0]!,
      lastOutDate: dates[dates.length - 1]!,
      outNow: dates[dates.length - 1] === lastSaved,
    });
  }

  const notices: ReportNotice[] = [];
  if (savedDays === 0) {
    const first = input.firstCapturedDate;
    notices.push({
      tone: "info",
      heading: "No saved stock days in this range",
      body:
        first === null
          ? "The app has not saved any stock history yet. It saves each shop's stock once a day; this report fills in as days are saved."
          : `No day in ${input.requestedStart} to ${input.requestedEnd} has saved stock (history starts ${first}). Pick a later range.`,
    });
  } else {
    const first = input.snapshots[0]!.localDate;
    const missing = diffLocalDays(first, lastSaved!) + 1 - savedDays;
    if (missing > 0) {
      notices.push({
        tone: "info",
        heading: "Some days in the saved span were not captured",
        body: `${countOf(missing, "day", "days")} between ${first} and ${lastSaved} ${missing === 1 ? "has" : "have"} no saved stock (stock was saved on ${countOf(savedDays, "day", "days")}). Days that were not saved are not counted, so a stockout that fell only on those days is missed.`,
      });
    }
    if (first > input.requestedStart || lastSaved! < input.requestedEnd) {
      notices.push({
        tone: "info",
        heading: "Measured over the saved days only",
        body: `You asked for ${input.requestedStart} to ${input.requestedEnd}. Saved stock covers ${first} to ${lastSaved}.`,
      });
    }
  }
  if (outsideCatalog > 0) {
    notices.push({
      tone: "info",
      heading: `${countOf(outsideCatalog, "variant", "variants")} no longer in the catalogue`,
      body: "They had days out of stock in the range but are deleted in Shopify, so they are not listed.",
    });
  }

  const latestCapture = savedDays
    ? input.snapshots[savedDays - 1]!.capturedAt
    : null;

  return {
    columns: [
      ...identityColumns<StockoutDaysRow>(),
      {
        key: "daysOut",
        label: "Days out of stock",
        kind: "integer",
        definition:
          "Saved days in the range on which every location's available quantity was reported and none was above 0. A day with an unreported location is not counted.",
        value: (r) => r.daysOut,
      },
      {
        key: "savedDays",
        label: "Saved days",
        kind: "integer",
        definition: "Days in the range that have saved stock.",
        value: (r) => r.savedDays,
      },
      {
        key: "trackedDays",
        label: "Tracked days",
        kind: "integer",
        definition:
          "Saved days on which the variant had saved stock, that is, days its inventory was tracked.",
        value: (r) => r.trackedDays,
      },
      {
        key: "shareOut",
        label: "Share of days out",
        kind: "percent",
        definition: "Days out of stock ÷ tracked days.",
        value: (r) => r.shareOut,
      },
      {
        key: "longestRun",
        label: "Longest run (days)",
        kind: "integer",
        definition:
          "The most consecutive calendar days the variant was out of stock.",
        value: (r) => r.longestRun,
      },
      {
        key: "firstOut",
        label: "First day out",
        kind: "date",
        value: (r) => r.firstOutDate,
      },
      {
        key: "lastOut",
        label: "Last day out",
        kind: "date",
        value: (r) => r.lastOutDate,
      },
      {
        key: "outNow",
        label: "Out on last saved day",
        kind: "text",
        definition:
          "Whether the variant was out of stock on the last saved day in the range.",
        value: (r) => (r.outNow ? "Yes" : "No"),
      },
    ],
    rows,
    rowKey: (row) => row.info.variantGid,
    defaultSort: { key: "daysOut", direction: "desc" },
    facets: [
      {
        key: "outNow",
        label: "Out on last saved day",
        value: (r) => (r.outNow ? "Yes" : "No"),
      },
    ],
    searchKeys: IDENTITY_SEARCH_KEYS,
    summarize: (shown) => [
      { label: "Variants", value: formatCell("integer", shown.length, "") },
      {
        label: "Days out of stock",
        value: formatCell(
          "integer",
          shown.reduce((t, r) => t + r.daysOut, 0),
          "",
        ),
        detail: "Variant-days, added across the variants shown",
      },
      {
        label: "Out on last saved day",
        value: formatCell("integer", shown.filter((r) => r.outNow).length, ""),
      },
    ],
    notices,
    dataAsOf: latestCapture,
    methodNotes: [
      "Stock is the app's own end-of-day copy, one per day, so only the closing stock of each saved day is seen. A variant that sold out and was restocked within one day is not counted.",
      "A day's stock is read shortly after midnight (up to six hours after the day ends).",
      "A variant is out of stock on a day when every location's available quantity was reported and none was above 0. A negative quantity at one location does not offset a positive one at another.",
      "Only variants with inventory tracking turned on are saved. Days before tracking was turned on, or after it was turned off, are not counted.",
      "Only variants with at least one day out of stock are listed.",
    ],
  };
}
