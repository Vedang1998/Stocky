/**
 * Inventory turns: how many times a variant's stock was sold through between
 * the first and the last day of the range that the app saved stock for.
 *
 * Stock comes from the app's own end-of-day copies (Shopify keeps no stock
 * history), sales from the imported order history. Because a saved day is the
 * stock the shop closed that day with, sales are counted from the day after the
 * first saved day up to and including the last saved day: the stock that was
 * sold is the stock the first day closed with plus what arrived since.
 *
 * Turns = net units sold ÷ average of opening and closing units. The cost
 * figures use today's Shopify cost for every unit, as the profit report does.
 *
 * GMROI (gross margin return on inventory) = gross profit ÷ average stock at
 * cost, where gross profit is net revenue minus cost of goods sold, as the
 * profit report defines it.
 */
import { Decimal, ZERO } from "../analytics/money";
import { soldWithBundles, type BundlePart } from "../analytics/bundle-parts";
import { aggregateVariantWindow } from "../analytics/net-units";
import { diffLocalDays, type LocalDate } from "../analytics/shop-calendar";
import { formatCell } from "./present";
import {
  IDENTITY_SEARCH_KEYS,
  SALES_METHOD_NOTES,
  VENDOR_FACET,
  identityColumns,
  salesNotices,
  type SalesReportInput,
} from "./sales-reports";
import { BUNDLE_PARTS_NOTE, unitCostIn } from "./stock-reports";
import type { ReportData, ReportNotice } from "./types";
import type { VariantInfo } from "./variant-directory";

export type InventoryTurnsWindow = {
  /** First saved day in the range; its closing stock is the opening stock. */
  openDate: LocalDate;
  /** Last saved day in the range. */
  closeDate: LocalDate;
  /** When the stock of `closeDate` was read. */
  closeCapturedAt: Date;
  /** Units on hand by variant when `openDate` closed. */
  openUnits: ReadonlyMap<string, number>;
  /** Units on hand by variant when `closeDate` closed. */
  closeUnits: ReadonlyMap<string, number>;
  /** Sales from the day after `openDate` through `closeDate`. */
  sales: SalesReportInput;
  bundleParts: readonly BundlePart[];
};

export type InventoryTurnsInput = {
  requestedStart: LocalDate;
  requestedEnd: LocalDate;
  /** Null when fewer than two days were saved in the range. */
  window: InventoryTurnsWindow | null;
  firstCapturedDate: LocalDate | null;
  currencyCode: string;
};

export type InventoryTurnsRow = {
  info: VariantInfo;
  sold: number;
  openingUnits: number;
  closingUnits: number;
  /** (opening + closing) ÷ 2. */
  averageUnits: Decimal;
  /** Sold ÷ average units; null when the average is zero. */
  turns: Decimal | null;
  /** Turns scaled to 365 days. */
  yearlyTurns: Decimal | null;
  /** Average units × days ÷ sold; null when nothing sold. */
  daysOfStock: Decimal | null;
  unitCost: Decimal | null;
  costOfGoodsSold: Decimal | null;
  averageStockValue: Decimal | null;
  /** Net revenue from the same sales; zero when nothing sold. */
  revenue: Decimal;
  /** Revenue − cost of goods sold; null without a cost or with sales lacking revenue. */
  grossProfit: Decimal | null;
  /** Gross profit ÷ average stock at cost; null when either is missing or stock is zero. */
  gmroi: Decimal | null;
};

/** A variant with less than nothing on hand has no stock to turn. */
function unitsIn(
  stock: ReadonlyMap<string, number>,
  variantGid: string,
): number {
  return Math.max(stock.get(variantGid) ?? 0, 0);
}

function emptyReport(
  input: InventoryTurnsInput,
  notices: ReportNotice[],
): ReportData<InventoryTurnsRow> {
  return buildData([], notices, input);
}

export function buildInventoryTurnsReport(
  input: InventoryTurnsInput,
): ReportData<InventoryTurnsRow> {
  const window = input.window;
  if (!window) {
    const first = input.firstCapturedDate;
    return emptyReport(input, [
      {
        tone: "info",
        heading: "Two saved days are needed",
        body:
          first === null
            ? "The app has not saved any stock history yet, so there is no opening and closing stock to compare. It saves each shop's stock once a day; this report fills in as days are saved."
            : `Fewer than two days in ${input.requestedStart} to ${input.requestedEnd} have saved stock (history starts ${first}). Pick a range that includes at least two saved days.`,
      },
    ]);
  }

  const days = diffLocalDays(window.openDate, window.closeDate);
  const { openUnits, closeUnits } = window;
  const windowSales = new Map(
    aggregateVariantWindow(window.sales.history.events).map((w) => [
      w.variantGid,
      w,
    ]),
  );
  const sold = soldWithBundles(window.sales.history.events, window.bundleParts);

  const gids = new Set([
    ...openUnits.keys(),
    ...closeUnits.keys(),
    ...sold.keys(),
  ]);
  const rows: InventoryTurnsRow[] = [];
  for (const variantGid of gids) {
    const openingUnits = unitsIn(openUnits, variantGid);
    const closingUnits = unitsIn(closeUnits, variantGid);
    const soldUnits = sold.get(variantGid)?.netUnits ?? 0;
    const average = new Decimal(openingUnits + closingUnits).dividedBy(2);
    if (average.isZero() && soldUnits === 0) continue;
    const turns = average.isZero()
      ? null
      : new Decimal(soldUnits).dividedBy(average);
    const catalogVariant = window.sales.catalog.get(variantGid);
    const unitCost = catalogVariant
      ? unitCostIn(catalogVariant, input.currencyCode)
      : null;
    const saleTotals = windowSales.get(variantGid);
    const revenue = saleTotals?.revenue ?? ZERO;
    // Money follows the item that was sold: a bundle's cost and revenue are on
    // its own row, not again on its parts'.
    const costOfGoodsSold = unitCost
      ? unitCost.times(Math.max(0, saleTotals?.netUnits ?? 0))
      : null;
    const averageStockValue = unitCost ? unitCost.times(average) : null;
    const grossProfit =
      unitCost && (saleTotals?.eventsWithoutRevenue ?? 0) === 0
        ? revenue.minus(unitCost.times(saleTotals?.netUnits ?? 0))
        : null;
    rows.push({
      info: window.sales.directory(variantGid),
      sold: soldUnits,
      openingUnits,
      closingUnits,
      averageUnits: average,
      turns,
      yearlyTurns: turns ? turns.times(365).dividedBy(days) : null,
      daysOfStock:
        soldUnits === 0 ? null : average.times(days).dividedBy(soldUnits),
      unitCost,
      costOfGoodsSold,
      averageStockValue,
      revenue,
      grossProfit,
      gmroi:
        grossProfit !== null && averageStockValue && !averageStockValue.isZero()
          ? grossProfit.dividedBy(averageStockValue)
          : null,
    });
  }

  const notices: ReportNotice[] = [...salesNotices(window.sales.history)];
  if (
    window.openDate > input.requestedStart ||
    window.closeDate < input.requestedEnd
  ) {
    notices.push({
      tone: "info",
      heading: "Measured over the saved days only",
      body: `You asked for ${input.requestedStart} to ${input.requestedEnd}. The first and last days with saved stock in that range are ${window.openDate} and ${window.closeDate}, so turns are measured over those ${days} days (sales from the day after ${window.openDate}).`,
    });
  }
  return buildData(rows, notices, input, days, window);
}

/** The earlier instant: the report is only as fresh as its older half. */
function earlier(orders: Date | null, stock: Date): Date {
  return orders && orders < stock ? orders : stock;
}

function dec(value: Decimal | null, places: number): string | null {
  return value
    ? value.toDecimalPlaces(places, Decimal.ROUND_HALF_UP).toFixed(places)
    : null;
}

function buildData(
  rows: InventoryTurnsRow[],
  notices: ReportNotice[],
  input: InventoryTurnsInput,
  days?: number,
  window?: InventoryTurnsWindow,
): ReportData<InventoryTurnsRow> {
  // The report may be kept, so nothing it returns holds on to the sales.
  const { currencyCode } = input;
  return {
    columns: [
      ...identityColumns<InventoryTurnsRow>(),
      {
        key: "sold",
        label: "Net units sold",
        kind: "integer",
        definition:
          "Units ordered and added, minus units refunded, returned or removed by an edit, from the day after the first saved day through the last. Below zero counts as zero.",
        value: (r) => r.sold,
      },
      {
        key: "opening",
        label: "Opening units",
        kind: "integer",
        definition:
          "Units on hand across locations at the close of the first saved day. Negative counts as zero.",
        value: (r) => r.openingUnits,
      },
      {
        key: "closing",
        label: "Closing units",
        kind: "integer",
        definition: "Units on hand at the close of the last saved day.",
        value: (r) => r.closingUnits,
      },
      {
        key: "average",
        label: "Average units",
        kind: "text",
        definition: "(Opening units + closing units) ÷ 2, to one decimal.",
        value: (r) => dec(r.averageUnits, 1),
      },
      {
        key: "turns",
        label: "Turns",
        kind: "text",
        definition:
          "Net units sold ÷ average units, over the measured days, to two decimals. Blank when the average is zero.",
        value: (r) => dec(r.turns, 2),
      },
      {
        key: "yearlyTurns",
        label: "Turns per year",
        kind: "text",
        definition:
          "Turns × 365 ÷ measured days, to one decimal. A short range makes this a rough guide.",
        value: (r) => dec(r.yearlyTurns, 1),
      },
      {
        key: "daysOfStock",
        label: "Days of stock",
        kind: "text",
        definition:
          "Average units × measured days ÷ net units sold, to one decimal. Blank when nothing sold.",
        value: (r) => dec(r.daysOfStock, 1),
      },
      {
        key: "cogs",
        label: "Cost of goods sold",
        kind: "money",
        definition:
          "Net units sold × today's Shopify cost per item. Units sold in a bundle are on the bundle's row, not here. Blank when there is no cost in the shop currency.",
        value: (r) => r.costOfGoodsSold,
      },
      {
        key: "averageValue",
        label: "Average stock at cost",
        kind: "money",
        definition:
          "Average units × today's Shopify cost per item. Blank when there is no cost in the shop currency.",
        value: (r) => r.averageStockValue,
      },
      {
        key: "revenue",
        label: "Net revenue",
        kind: "money",
        definition:
          "Revenue from the net units sold in the measured days, at order unit prices, as in the profit report.",
        value: (r) => r.revenue,
      },
      {
        key: "grossProfit",
        label: "Gross profit",
        kind: "money",
        definition:
          "Net revenue − net units × today's cost, signed as in the Gross profit report, so a variant whose returns outweigh its orders shows the same profit in both. The Cost of goods sold column shows zero for such a variant. Blank when there is no cost or a sale has no revenue.",
        value: (r) => r.grossProfit,
      },
      {
        key: "gmroi",
        label: "GMROI",
        kind: "text",
        definition:
          "Gross profit ÷ average stock at cost, to two decimals: the gross profit earned per unit of money held in stock over the measured days. Blank when gross profit is unknown or average stock is zero.",
        value: (r) => dec(r.gmroi, 2),
      },
    ],
    // The headline figures, kept in view on a wide screen.
    screenFirst: ["turns", "grossProfit", "gmroi"],
    rows,
    rowKey: (row) => row.info.variantGid,
    defaultSort: { key: "turns", direction: "desc" },
    facets: [
      VENDOR_FACET,
      {
        key: "movement",
        label: "Movement",
        value: (r) => (r.sold === 0 ? "No sales" : "Sold"),
      },
    ],
    searchKeys: IDENTITY_SEARCH_KEYS,
    summarize: (shown) => {
      const priced = shown.filter(
        (r) => r.costOfGoodsSold !== null && r.averageStockValue !== null,
      );
      const cogs = priced.reduce((t, r) => t.plus(r.costOfGoodsSold!), ZERO);
      const stock = priced.reduce((t, r) => t.plus(r.averageStockValue!), ZERO);
      const profited = shown.filter(
        (r) => r.grossProfit !== null && r.averageStockValue !== null,
      );
      const profit = profited.reduce((t, r) => t.plus(r.grossProfit!), ZERO);
      const profitedStock = profited.reduce(
        (t, r) => t.plus(r.averageStockValue!),
        ZERO,
      );
      const gmroi = profitedStock.isZero()
        ? null
        : profit.dividedBy(profitedStock);
      const turns = stock.isZero() ? null : cogs.dividedBy(stock);
      const yearly = turns && days ? turns.times(365).dividedBy(days) : null;
      const detail =
        priced.length === shown.length
          ? "At today's cost"
          : `${priced.length} of ${shown.length} rows have a cost`;
      return [
        { label: "Variants", value: formatCell("integer", shown.length, "") },
        {
          label: "Turns at cost",
          value: turns ? (dec(turns, 2) ?? "—") : "—",
          detail,
        },
        {
          label: "Turns per year",
          value: yearly ? (dec(yearly, 1) ?? "—") : "—",
          detail,
        },
        {
          label: "Cost of goods sold",
          value: formatCell("money", cogs, currencyCode),
          detail,
        },
        {
          label: "GMROI",
          value: gmroi ? (dec(gmroi, 2) ?? "—") : "—",
          detail:
            profited.length === shown.length
              ? "Gross profit ÷ average stock at cost"
              : `${profited.length} of ${shown.length} rows have a profit`,
        },
      ];
    },
    notices,
    dataAsOf: window
      ? earlier(
          window.sales.history.coverage.latestOrderChangeAt,
          window.closeCapturedAt,
        )
      : null,
    noDataNote: "Fewer than two days of stock are saved for this range.",
    methodNotes: [
      "Stock is the app's own end-of-day copy, so only the first and the last saved day in the range are used; stock in between is not sampled. A variant sold out and restocked inside the range can show a lower average than it really had.",
      "A day's stock is read shortly after midnight (up to six hours after the day ends), so sales made in those first hours are already out of the stock but are counted in the next day. The average can read a little low and turns a little high.",
      "Only variants with inventory tracking turned on are saved, so only those appear.",
      "GMROI uses net revenue at order unit prices (before shipping and tax) less cost of goods sold at today's cost, divided by average stock at today's cost, so it moves with cost changes. It is over the measured days, not yearly.",
      "Cost is today's Shopify cost per item for every unit, in the shop currency. If a cost changed, the cost figures are an estimate; turns per variant do not depend on cost.",
      ...(window && window.bundleParts.length > 0
        ? [
            `${BUNDLE_PARTS_NOTE} Turns and days of stock count those units. Cost of goods sold, revenue, gross profit, GMROI and the totals count what was sold, the bundle, so no sale is counted twice. When the bundle has no stock of its own or no cost, they leave its cost out.`,
          ]
        : []),
      ...(window ? SALES_METHOD_NOTES.slice(0, 3) : []),
    ],
  };
}
