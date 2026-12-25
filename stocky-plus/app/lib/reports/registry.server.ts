/**
 * The reports the app offers and the one way to run them. Routes never call a
 * report builder directly: they resolve a report here, so the page and its CSV
 * export always come from the same computation.
 */
import {
  readOrderHistoryStatus,
  type OrderHistoryStatus,
} from "../../sync/sync-status.server";
import { readShopReportingProfile } from "../../tenant/bootstrap.server";
import type { TenantAuthority } from "../../tenant/authority.server";
import type { TenantDb } from "../../tenant/tenant-db.server";
import { loadAbcParityRun } from "../analytics/abc-parity.server";
import { loadCatalogVariants } from "../analytics/catalog.server";
import { loadLowStock } from "../analytics/low-stock.server";
import { loadPurchaseOrders } from "../analytics/purchase-orders.server";
import { loadReceivedOrderTimes } from "../analytics/lead-times.server";
import { requireShopCurrency } from "../analytics/errors";
import {
  loadSalesCoverage,
  loadSalesHistory,
} from "../analytics/sales-history.server";
import {
  loadBundleParts,
  loadLastOrderedWithBundles,
} from "../analytics/sales-with-bundle-parts.server";
import {
  addLocalDays,
  localDateOf,
  localRangeToUtc,
  requireShopTimeZone,
} from "../analytics/shop-calendar";
import {
  loadAppliedInventoryChanges,
  loadCompletedStocktakeLines,
  loadReceiptLines,
  loadTransferLines,
} from "../analytics/stock-documents.server";
import {
  loadFirstStockSnapshotDate,
  loadStockDayTotals,
  loadStockLevelsOn,
  loadUnitsOnHandOn,
  loadOutOfStockDays,
  loadStockSnapshotDays,
  loadTrackedDayCounts,
} from "../analytics/stock-history.server";
import {
  loadStockChangedAt,
  loadStockLevels,
  loadStockLocations,
  loadStockTotals,
} from "../analytics/stock-levels.server";
import { buildAbcReport } from "./abc-report";
import { buildProfitReport } from "./profit-report";
import {
  FACET_ALL,
  parseReportRequest,
  parseReportView,
  type ReportViewRequest,
} from "./params";
import {
  FACET_NONE,
  REPORT_EXPORT_ROW_LIMIT,
  exportTable,
  facetChoiceList,
  formatShopInstant,
  freshnessNote,
  orderHistoryNotices,
  tablePage,
  type FacetChoices,
  type ReportExport,
  type ReportTablePage,
} from "./present";
import { KEEP_MINUTES, KeptResults } from "./kept-results.server";
import { LOW_STOCK_VIEWS, buildLowStockReport } from "./low-stock-report";
import {
  buildPurchaseOrderItemsReport,
  buildPurchaseOrdersReport,
} from "./purchase-order-reports";
import {
  DEFAULT_FORECAST_SAMPLE_DAYS,
  FORECAST_SAMPLE_DAYS,
  buildForecastAccuracyReport,
} from "./forecast-accuracy-report";
import { buildReceiptsReport } from "./receipt-reports";
import { buildSellThroughReport } from "./sell-through-report";
import { buildSuppliersReport } from "./supplier-reports";
import { buildLeadTimeReport } from "./lead-time-report";
import { buildCountAccuracyReport } from "./count-accuracy-report";
import { buildInventoryTurnsReport } from "./inventory-turns-report";
import { buildStockoutDaysReport } from "./stockout-days-report";
import { DEFAULT_OVERSTOCK_COVER_DAYS, OVERSTOCK_COVER_DAYS } from "./overstock-days";
import { buildOverstockReport } from "./overstock-report";
import { buildCostChangeReport } from "./cost-change-report";
import { buildVendorSalesReport } from "./vendor-sales-report";
import { buildDataQualityReport } from "./data-quality-report";
import {
  SELLER_VIEWS,
  buildOrdersReport,
  buildProductSalesReport,
  buildSaleItemsReport,
  buildSellersReport,
  buildStatisticsReport,
  buildVariantSalesReport,
  type SalesReportInput,
} from "./sales-reports";
import {
  STOCKTAKE_VIEWS,
  buildInventoryChangesReport,
  buildStocktakeVarianceReport,
  buildTransfersReport,
} from "./stock-document-reports";
import {
  buildStockHistoryReport,
  buildStockOnDateReport,
} from "./stock-history-reports";
import {
  DEAD_STOCK_WINDOWS,
  DEFAULT_DEAD_STOCK_DAYS,
  STOCK_FILTERS,
  buildDeadStockReport,
  buildStockOnHandReport,
  stockedVariants,
} from "./stock-reports";
import type {
  ColumnKind,
  ReportContext,
  ReportData,
  ReportDefinition,
  ReportEmptyState,
  ReportGroup,
  ReportNotice,
  ReportOption,
  ReportRequest,
} from "./types";
import { buildVariantDirectory } from "./variant-directory";

/**
 * Resolve what every report needs to know about the shop. Throws
 * `AnalyticsPrerequisiteError` until the shop's time zone and currency have
 * been synced; a report never falls back to UTC or a guessed currency.
 */
export async function loadReportContext(input: {
  tenant: TenantAuthority;
  db: TenantDb;
  now?: Date;
}): Promise<ReportContext> {
  const profile = await readShopReportingProfile(input.tenant);
  const timeZone = requireShopTimeZone(profile.ianaTimezone);
  const currencyCode = requireShopCurrency(profile.currencyCode);
  const now = input.now ?? new Date();
  // Read on first use: CSV exports and reports that do not read order history
  // never pay for the query.
  let orderHistory: Promise<OrderHistoryStatus> | undefined;
  return {
    db: input.db,
    timeZone,
    currencyCode,
    installedAt: profile.installedAt,
    orderHistory: () => (orderHistory ??= readOrderHistoryStatus(input.tenant)),
    today: localDateOf(now, timeZone),
    now,
  };
}

async function loadSales(
  context: ReportContext,
  request: ReportRequest,
  catalogScope: "sold" | "all",
): Promise<SalesReportInput> {
  const history = await loadSalesHistory(context.db, {
    startLocalDate: request.range.startLocalDate,
    endLocalDate: request.range.endLocalDate,
    timeZone: context.timeZone,
    reportCurrency: context.currencyCode,
    installedAt: context.installedAt,
  });
  const variants = await loadCatalogVariants(context.db, {
    timeZone: context.timeZone,
    variantGids:
      catalogScope === "sold"
        ? [...new Set(history.events.map((event) => event.variantGid))]
        : undefined,
  });
  const catalog = new Map(
    variants.map((variant) => [variant.variantGid, variant]),
  );
  return {
    history,
    catalog,
    directory: buildVariantDirectory(catalog, history),
    currencyCode: context.currencyCode,
  };
}

/** Catalog entries and display names for the variants a stock document mentions. */
async function loadVariantNames(
  context: ReportContext,
  variantGids: Iterable<string>,
) {
  const variants = await loadCatalogVariants(context.db, {
    timeZone: context.timeZone,
    variantGids: [...variantGids],
  });
  const catalog = new Map(
    variants.map((variant) => [variant.variantGid, variant]),
  );
  return { catalog, directory: buildVariantDirectory(catalog) };
}

function requestedUtcRange(context: ReportContext, request: ReportRequest) {
  return localRangeToUtc(
    request.range.startLocalDate,
    request.range.endLocalDate,
    context.timeZone,
  );
}

const FORECAST_SAMPLE_OPTION: ReportOption = {
  key: "sample",
  label: "Forecast from the previous",
  choices: FORECAST_SAMPLE_DAYS.map((days) => ({
    value: String(days),
    label: `${days} days`,
  })),
  defaultValue: String(DEFAULT_FORECAST_SAMPLE_DAYS),
};

const LOW_STOCK_VIEW_OPTION: ReportOption = {
  key: "view",
  label: "Show",
  choices: LOW_STOCK_VIEWS,
  defaultValue: "variants",
};

const SELLER_VIEW_OPTION: ReportOption = {
  key: "view",
  label: "Show",
  choices: SELLER_VIEWS,
  defaultValue: "best",
};

const STOCK_FILTER_OPTION: ReportOption = {
  key: "stock",
  label: "Show",
  choices: STOCK_FILTERS,
  defaultValue: "stocked",
};

const STOCKTAKE_VIEW_OPTION: ReportOption = {
  key: "view",
  label: "Show",
  choices: STOCKTAKE_VIEWS,
  defaultValue: "variances",
};

const OVERSTOCK_OPTION: ReportOption = {
  key: "cover",
  label: "Cover above",
  choices: OVERSTOCK_COVER_DAYS.map((days) => ({
    value: String(days),
    label: `${days} days`,
  })),
  defaultValue: String(DEFAULT_OVERSTOCK_COVER_DAYS),
};

const DEAD_STOCK_OPTION: ReportOption = {
  key: "days",
  label: "No orders for",
  choices: DEAD_STOCK_WINDOWS.map((days) => ({
    value: String(days),
    label: `${days} days`,
  })),
  defaultValue: String(DEFAULT_DEAD_STOCK_DAYS),
};

export type ReportSummary = {
  id: string;
  title: string;
  description: string;
  group: ReportGroup;
  usesDateRange: boolean;
  empty?: ReportEmptyState;
  options: readonly ReportOption[];
};

/** Everything the report page renders. Plain data: safe to return from a loader. */
export type ReportPage = {
  report: ReportSummary;
  request: ReportRequest;
  view: ReportViewRequest;
  problems: string[];
  columns: Array<{
    key: string;
    label: string;
    kind: ColumnKind;
    definition: string | null;
  }>;
  /** Column keys shown right after the name column on screen; the CSV order is unchanged. */
  screenFirst: string[];
  facets: Array<{
    key: string;
    label: string;
    choices: FacetChoices;
    /** The list stops at its limit and leaves some values out. */
    cut: boolean;
    selected: string;
  }>;
  table: ReportTablePage;
  /** Labels of the columns the free-text search reads; empty when there is none. */
  searchLabels: string[];
  notices: ReportNotice[];
  methodNotes: string[];
  /** How current the figures are, as a sentence in the shop's time zone. */
  freshness: string;
  timeZone: string;
  exportRowLimit: number;
};

export type RegisteredReport = ReportSummary & {
  page: (
    context: ReportContext,
    searchParams: URLSearchParams,
  ) => Promise<ReportPage>;
  export: (
    context: ReportContext,
    searchParams: URLSearchParams,
  ) => Promise<ReportExport & { request: ReportRequest }>;
};

/**
 * A filter value that no row has (a stale bookmark, an edited link) would
 * hide every row. It is dropped, and the page says so.
 */
export function dropUnknownFacetValues<Row>(
  data: Pick<ReportData<Row>, "facets" | "rows">,
  view: ReportViewRequest,
): { view: ReportViewRequest; ignored: string[] } {
  const facets: Record<string, string> = {};
  const ignored: string[] = [];
  for (const facet of data.facets) {
    const wanted = view.facets[facet.key];
    if (wanted === undefined) continue;
    const known =
      wanted === FACET_NONE ||
      data.rows.some((row) => facet.value(row) === wanted);
    if (known) facets[facet.key] = wanted;
    else ignored.push(facet.label);
  }
  return { view: { ...view, facets }, ignored };
}

export function ignoredFilterNotices(
  ignored: readonly string[],
): ReportNotice[] {
  if (ignored.length === 0) return [];
  return [
    {
      tone: "info",
      heading: "A filter was not applied",
      body: `${ignored.join(", ")} did not match anything in this report, so it was ignored.`,
    },
  ];
}

/** A failed status lookup only costs the warning; the report itself still renders. */
async function orderHistoryOrNull(
  context: ReportContext,
): Promise<OrderHistoryStatus | null> {
  try {
    return await context.orderHistory();
  } catch (err) {
    console.warn("Order history status unavailable for report notice:", err);
    return null;
  }
}

/**
 * How current the figures are. Figures kept from an earlier request say when
 * they were worked out, so a merchant never takes them for this moment's.
 */
export function freshnessOf(
  data: Pick<ReportData<unknown>, "dataAsOf" | "noDataNote">,
  keptFrom: Date | null,
  timeZone: string,
): string {
  const note =
    data.dataAsOf === null && data.noDataNote
      ? data.noDataNote
      : freshnessNote(data.dataAsOf, timeZone);
  if (keptFrom === null) return note;
  const workedOut = `These figures were worked out at ${formatShopInstant(keptFrom, timeZone)} and are kept for ${KEEP_MINUTES} minutes, so paging and sorting a large report stay quick.`;
  return data.dataAsOf === "live"
    ? workedOut
    : `${note} ${workedOut}`;
}

function register<Row>(definition: ReportDefinition<Row>): RegisteredReport {
  const { load, keepWhenSlow, ...report } = definition;
  const keptResults = keepWhenSlow ? new KeptResults<Row>() : null;

  async function compute(
    context: ReportContext,
    request: ReportRequest,
    orderHistory: OrderHistoryStatus | null,
  ) {
    if (!keptResults) {
      return { data: await load(context, request), keptFrom: null };
    }
    const { db, timeZone, currencyCode, installedAt, today } = context;
    const { data, computedAt, reused } = await keptResults.computeOrReuse(
      db.authority.shopId,
      // With the import's status, so that figures from the middle of an import
      // are not shown without its warning once it has finished.
      { request, timeZone, currencyCode, installedAt, today, orderHistory },
      () => load(context, request),
    );
    return { data, keptFrom: reused ? computedAt : null };
  }

  async function run(context: ReportContext, searchParams: URLSearchParams) {
    const parsed = parseReportRequest({
      searchParams,
      usesDateRange: report.usesDateRange,
      defaultRangePreset: report.defaultRangePreset,
      options: report.options,
      today: context.today,
    });
    const orderHistory = report.usesOrderHistory
      ? await orderHistoryOrNull(context)
      : null;
    const { data, keptFrom } = await compute(
      context,
      parsed.request,
      orderHistory,
    );
    const requested = parseReportView(
      searchParams,
      data.facets.map((facet) => facet.key),
    );
    const { view, ignored } = dropUnknownFacetValues(data, requested);
    return { parsed, orderHistory, data, keptFrom, view, ignored };
  }

  return {
    ...report,
    async page(context, searchParams) {
      const { parsed, orderHistory, data, keptFrom, view, ignored } =
        await run(context, searchParams);
      const table = tablePage(data, view, context.currencyCode);
      return {
        report,
        request: parsed.request,
        view: { ...view, page: table.page },
        problems: parsed.problems,
        columns: data.columns.map((column) => ({
          key: column.key,
          label: column.label,
          kind: column.kind,
          definition: column.definition ?? null,
        })),
        screenFirst: [...(data.screenFirst ?? [])],
        facets: data.facets.map((facet) => {
          const { choices, cut } = facetChoiceList(facet, data.rows);
          return {
            key: facet.key,
            label: facet.label,
            choices,
            cut,
            selected: view.facets[facet.key] ?? FACET_ALL,
          };
        }),
        table,
        searchLabels: data.columns
          .filter((column) => data.searchKeys.includes(column.key))
          .map((column) => column.label),
        notices: [
          ...(orderHistory ? orderHistoryNotices(orderHistory) : []),
          ...ignoredFilterNotices(ignored),
          ...data.notices,
        ],
        methodNotes: data.methodNotes,
        freshness: freshnessOf(data, keptFrom, context.timeZone),
        timeZone: context.timeZone,
        exportRowLimit: REPORT_EXPORT_ROW_LIMIT,
      };
    },
    async export(context, searchParams) {
      const { parsed, data, view } = await run(context, searchParams);
      return {
        ...exportTable(data, view, context.currencyCode),
        request: parsed.request,
      };
    },
  };
}

const REPORTS: readonly RegisteredReport[] = [
  register({
    id: "best-sellers",
    title: "Best and worst sellers",
    description:
      "Variants ranked by net revenue and units, including active variants that sold nothing.",
    group: "Sales",
    usesDateRange: true,
    usesOrderHistory: true,
    keepWhenSlow: true,
    options: [SELLER_VIEW_OPTION],
    load: async (context, request) => {
      const view = request.options[SELLER_VIEW_OPTION.key];
      return buildSellersReport(
        await loadSales(context, request, view === "worst" ? "all" : "sold"),
        view,
      );
    },
  }),
  register({
    id: "sales-by-variant",
    title: "Sales by variant",
    description:
      "Units ordered, added and returned, net units, revenue and average price for each variant.",
    group: "Sales",
    usesDateRange: true,
    usesOrderHistory: true,
    keepWhenSlow: true,
    options: [],
    load: async (context, request) =>
      buildVariantSalesReport(await loadSales(context, request, "sold")),
  }),
  register({
    id: "sales-by-product",
    title: "Sales by product",
    description:
      "Net units and revenue for each product, across all of its variants.",
    group: "Sales",
    usesDateRange: true,
    usesOrderHistory: true,
    keepWhenSlow: true,
    options: [],
    load: async (context, request) =>
      buildProductSalesReport(await loadSales(context, request, "sold")),
  }),
  register({
    id: "sales-by-vendor",
    title: "Sales by vendor",
    description:
      "Net units, revenue and share of revenue for each vendor, across all of their products.",
    group: "Sales",
    usesDateRange: true,
    usesOrderHistory: true,
    keepWhenSlow: true,
    options: [],
    load: async (context, request) =>
      buildVendorSalesReport(await loadSales(context, request, "sold")),
  }),
  register({
    id: "sale-items",
    title: "Sale items",
    description:
      "Every sale, refund and order edit, line by line. Test and cancelled orders are left out.",
    group: "Sales",
    usesDateRange: true,
    usesOrderHistory: true,
    keepWhenSlow: true,
    options: [],
    load: async (context, request) =>
      buildSaleItemsReport(await loadSales(context, request, "sold")),
  }),
  register({
    id: "orders",
    title: "Orders",
    description: "Units and net product revenue for each order.",
    group: "Sales",
    usesDateRange: true,
    usesOrderHistory: true,
    keepWhenSlow: true,
    options: [],
    load: async (context, request) =>
      buildOrdersReport(await loadSales(context, request, "sold")),
  }),
  register({
    id: "sales-statistics",
    title: "Sales statistics",
    description:
      "Day-by-day orders, units, revenue, average order value and return rate.",
    group: "Sales",
    usesDateRange: true,
    usesOrderHistory: true,
    keepWhenSlow: true,
    options: [],
    load: async (context, request) =>
      buildStatisticsReport(await loadSales(context, request, "sold")),
  }),
  register({
    id: "gross-profit",
    title: "Gross profit",
    description:
      "Estimated profit for each variant: net revenue minus today's Shopify cost of the units sold.",
    group: "Sales",
    usesDateRange: true,
    usesOrderHistory: true,
    keepWhenSlow: true,
    options: [],
    load: async (context, request) =>
      buildProfitReport(await loadSales(context, request, "sold")),
  }),
  register({
    id: "forecast-accuracy",
    title: "Forecast accuracy",
    description:
      "How close the Last X days forecast would have been to what each variant really sold in the range, with error and bias.",
    group: "Sales",
    usesDateRange: true,
    usesOrderHistory: true,
    keepWhenSlow: true,
    options: [FORECAST_SAMPLE_OPTION],
    load: async (context, request) => {
      const sampleDays = Number(request.options[FORECAST_SAMPLE_OPTION.key]);
      const sales = await loadSales(
        context,
        {
          ...request,
          range: {
            ...request.range,
            startLocalDate: addLocalDays(
              request.range.startLocalDate,
              -sampleDays,
            ),
          },
        },
        "sold",
      );
      return buildForecastAccuracyReport({
        ...sales,
        rangeStart: request.range.startLocalDate,
        rangeEnd: request.range.endLocalDate,
        sampleDays,
        today: context.today,
      });
    },
  }),
  register({
    id: "abc-analysis",
    title: "ABC analysis",
    description:
      "Grades every variant A, B or C by its share of revenue over the last 56 days.",
    group: "Stock",
    usesDateRange: false,
    usesOrderHistory: true,
    keepWhenSlow: true,
    options: [],
    load: async (context) =>
      buildAbcReport(
        await loadAbcParityRun(context.db, {
          timeZone: context.timeZone,
          currencyCode: context.currencyCode,
          installedAt: context.installedAt,
          now: context.now,
        }),
      ),
  }),
  register({
    id: "stock-on-hand",
    title: "Stock on hand",
    description:
      "Current quantities at each location with their cost and retail value.",
    group: "Stock",
    usesDateRange: false,
    keepWhenSlow: true,
    options: [STOCK_FILTER_OPTION],
    load: async (context, request) => {
      const [catalog, levels, levelsChangedAt, locations] = await Promise.all([
        loadCatalogVariants(context.db, { timeZone: context.timeZone }),
        loadStockLevels(context.db),
        loadStockChangedAt(context.db),
        loadStockLocations(context.db),
      ]);
      return buildStockOnHandReport({
        catalog,
        levels,
        levelsChangedAt,
        locations,
        currencyCode: context.currencyCode,
        filter: request.options[STOCK_FILTER_OPTION.key],
      });
    },
  }),
  register({
    id: "stock-history",
    title: "Stock history",
    description:
      "Units on hand at the end of each day, from the daily copies the app keeps. Days it did not capture are marked, not shown as zero.",
    group: "Stock",
    usesDateRange: true,
    empty: {
      text: "The table fills in from the first day the app saves your stock, after that day ends in your store's time zone.",
      widenRange: false,
    },
    options: [],
    load: async (context, request) => {
      const { startLocalDate: start, endLocalDate: end } = request.range;
      const [snapshots, totals, firstCapturedDate] = await Promise.all([
        loadStockSnapshotDays(context.db, start, end),
        loadStockDayTotals(context.db, start, end),
        loadFirstStockSnapshotDate(context.db),
      ]);
      return buildStockHistoryReport({
        start,
        end,
        snapshots,
        totals,
        firstCapturedDate,
        today: context.today,
        timeZone: context.timeZone,
      });
    },
  }),
  register({
    id: "stock-on-date",
    title: "Stock on a past date",
    description:
      "Quantities, cost and retail value at the end of the last day of the range, as the app saved them that day.",
    group: "Stock",
    usesDateRange: true,
    keepWhenSlow: true,
    empty: {
      text: "There is no stock to show for that day. Try another day that has already ended.",
      widenRange: false,
    },
    options: [],
    load: async (context, request) => {
      const date = request.range.endLocalDate;
      const [snapshots, firstCapturedDate, locations] = await Promise.all([
        loadStockSnapshotDays(context.db, date, date),
        loadFirstStockSnapshotDate(context.db),
        loadStockLocations(context.db),
      ]);
      const snapshot = snapshots[0] ?? null;
      const levels = snapshot ? await loadStockLevelsOn(context.db, date) : [];
      const { directory } = await loadVariantNames(
        context,
        new Set(levels.map((level) => level.variantGid)),
      );
      return buildStockOnDateReport({
        date,
        today: context.today,
        snapshot,
        firstCapturedDate,
        levels,
        directory,
        locations,
        currencyCode: context.currencyCode,
        timeZone: context.timeZone,
      });
    },
  }),
  register({
    id: "dead-stock",
    title: "Dead stock",
    description:
      "Variants with units on hand that have not been ordered for a while, and the money tied up in them.",
    group: "Stock",
    usesDateRange: false,
    usesOrderHistory: true,
    keepWhenSlow: true,
    options: [DEAD_STOCK_OPTION],
    load: async (context, request) => {
      const days = Number(request.options[DEAD_STOCK_OPTION.key]);
      const [catalog, stock, coverage] = await Promise.all([
        loadCatalogVariants(context.db, { timeZone: context.timeZone }),
        loadStockTotals(context.db),
        loadSalesCoverage(
          context.db,
          context.timeZone,
          addLocalDays(context.today, -days),
          context.installedAt,
        ),
      ]);
      const lastOrderedAt = await loadLastOrderedWithBundles(context.db, [
        ...stockedVariants(catalog, stock).keys(),
      ]);
      return buildDeadStockReport({
        catalog,
        stock,
        lastOrderedAt,
        coverage,
        timeZone: context.timeZone,
        currencyCode: context.currencyCode,
        today: context.today,
        days,
      });
    },
  }),
  register({
    id: "sell-through",
    title: "Sell-through",
    description:
      "How much of the stock you had was sold: units sold in the range against units on hand now.",
    group: "Stock",
    usesDateRange: true,
    usesOrderHistory: true,
    keepWhenSlow: true,
    options: [],
    load: async (context, request) => {
      const [sales, stock, bundleParts] = await Promise.all([
        loadSales(context, request, "all"),
        loadStockTotals(context.db),
        loadBundleParts(context.db),
      ]);
      return buildSellThroughReport({ ...sales, stock, bundleParts, today: context.today });
    },
  }),
  register({
    id: "overstock",
    title: "Overstock",
    description:
      "Variants that sell but have far more stock than the range's pace will use in a chosen number of days, and the cost of the excess.",
    group: "Stock",
    usesDateRange: true,
    usesOrderHistory: true,
    defaultRangePreset: "last_90_days",
    keepWhenSlow: true,
    options: [OVERSTOCK_OPTION],
    load: async (context, request) => {
      const [sales, stock, bundleParts] = await Promise.all([
        loadSales(context, request, "all"),
        loadStockTotals(context.db),
        loadBundleParts(context.db),
      ]);
      return buildOverstockReport({
        ...sales,
        stock,
        bundleParts,
        today: context.today,
        coverDays: Number(request.options[OVERSTOCK_OPTION.key]),
      });
    },
  }),
  register({
    id: "transfers",
    title: "Transfers",
    description:
      "Units requested, shipped and received on each transfer between locations.",
    group: "Counts and movements",
    usesDateRange: true,
    // Records made today are what a merchant opens these reports to see.
    defaultRangePreset: "month_to_date",
    options: [],
    load: async (context, request) => {
      const [lines, locations] = await Promise.all([
        loadTransferLines(context.db, requestedUtcRange(context, request)),
        loadStockLocations(context.db),
      ]);
      const { directory } = await loadVariantNames(
        context,
        lines.map((line) => line.variantGid),
      );
      return buildTransfersReport({
        lines,
        directory,
        locations,
        timeZone: context.timeZone,
      });
    },
  }),
  register({
    id: "stocktake-variances",
    title: "Stocktake variances",
    description:
      "What each completed stocktake counted against what was expected, and the value of the difference.",
    group: "Counts and movements",
    usesDateRange: true,
    // Records made today are what a merchant opens these reports to see.
    defaultRangePreset: "month_to_date",
    options: [STOCKTAKE_VIEW_OPTION],
    load: async (context, request) => {
      const [lines, locations] = await Promise.all([
        loadCompletedStocktakeLines(
          context.db,
          requestedUtcRange(context, request),
        ),
        loadStockLocations(context.db),
      ]);
      const names = await loadVariantNames(
        context,
        lines.map((line) => line.variantGid),
      );
      return buildStocktakeVarianceReport({
        lines,
        ...names,
        locations,
        timeZone: context.timeZone,
        currencyCode: context.currencyCode,
        view: request.options[STOCKTAKE_VIEW_OPTION.key],
      });
    },
  }),
  register({
    id: "inventory-adjustments",
    title: "Inventory adjustments",
    description:
      "Every change this app made to your Shopify inventory: what changed, where, why and who made it.",
    group: "Counts and movements",
    usesDateRange: true,
    // Records made today are what a merchant opens these reports to see.
    defaultRangePreset: "month_to_date",
    options: [],
    load: async (context, request) => {
      const [changes, locations] = await Promise.all([
        loadAppliedInventoryChanges(
          context.db,
          requestedUtcRange(context, request),
        ),
        loadStockLocations(context.db),
      ]);
      const names = await loadVariantNames(
        context,
        changes.flatMap((change) => change.variantGid ?? []),
      );
      return buildInventoryChangesReport({
        changes,
        ...names,
        locations,
        timeZone: context.timeZone,
        currencyCode: context.currencyCode,
      });
    },
  }),
  register({
    id: "purchase-orders",
    title: "Purchase orders",
    description:
      "Every purchase order created in the period: supplier, status, expected date, units received and value in your shop currency.",
    group: "Purchasing and suppliers",
    usesDateRange: true,
    defaultRangePreset: "month_to_date",
    options: [],
    load: async (context, request) =>
      buildPurchaseOrdersReport({
        orders: await loadPurchaseOrders(
          context.db,
          requestedUtcRange(context, request),
        ),
        timeZone: context.timeZone,
        currencyCode: context.currencyCode,
        today: context.today,
      }),
  }),
  register({
    id: "purchase-order-items",
    title: "Purchase order items",
    description:
      "Every line on those purchase orders: what was ordered, received and still outstanding, with unit cost and landed cost.",
    group: "Purchasing and suppliers",
    usesDateRange: true,
    defaultRangePreset: "month_to_date",
    options: [],
    load: async (context, request) => {
      const orders = await loadPurchaseOrders(
        context.db,
        requestedUtcRange(context, request),
      );
      const { directory } = await loadVariantNames(
        context,
        orders.flatMap((order) => order.lines.map((line) => line.variantGid)),
      );
      return buildPurchaseOrderItemsReport({
        orders,
        directory,
        timeZone: context.timeZone,
        currencyCode: context.currencyCode,
        today: context.today,
      });
    },
  }),
  register({
    id: "receiving",
    title: "Receiving and rejections",
    description:
      "Every delivery received against a purchase order in the period: what was accepted, what was refused at the door and why, and what Shopify confirmed.",
    group: "Purchasing and suppliers",
    usesDateRange: true,
    defaultRangePreset: "month_to_date",
    options: [],
    load: async (context, request) => {
      const [lines, locations] = await Promise.all([
        loadReceiptLines(context.db, requestedUtcRange(context, request)),
        loadStockLocations(context.db),
      ]);
      const { directory } = await loadVariantNames(
        context,
        lines.map((line) => line.variantGid),
      );
      return buildReceiptsReport({
        lines,
        directory,
        locations,
        timeZone: context.timeZone,
      });
    },
  }),
  register({
    id: "low-stock",
    title: "Low stock",
    description:
      "Variants that are low or out of stock, with days of stock, reorder point, suggested order and lost revenue, by variant, product or vendor.",
    group: "Stock",
    usesDateRange: false,
    empty: {
      text: "Nothing is low or out of stock in your latest replenishment worksheet. If you have not made one yet, generate it from Replenishment.",
    },
    options: [LOW_STOCK_VIEW_OPTION],
    load: async (context, request) =>
      buildLowStockReport({
        lowStock: await loadLowStock(context.db),
        view: request.options[LOW_STOCK_VIEW_OPTION.key],
        timeZone: context.timeZone,
        currencyCode: context.currencyCode,
      }),
  }),
  register({
    id: "suppliers",
    title: "Supplier performance",
    description:
      "For each supplier: spend, fill rate, days to receive, on-time deliveries and orders overdue now.",
    group: "Purchasing and suppliers",
    usesDateRange: true,
    // Delivery performance needs more than a month of orders to mean much.
    defaultRangePreset: "last_90_days",
    options: [],
    load: async (context, request) =>
      buildSuppliersReport({
        orders: await loadPurchaseOrders(
          context.db,
          requestedUtcRange(context, request),
        ),
        timeZone: context.timeZone,
        currencyCode: context.currencyCode,
        today: context.today,
      }),
  }),
  register({
    id: "lead-times",
    title: "Delivery lead times",
    description:
      "For each supplier: how many days orders took from being placed to fully received, and how many came late.",
    group: "Purchasing and suppliers",
    usesDateRange: true,
    defaultRangePreset: "last_90_days",
    options: [],
    load: async (context, request) =>
      buildLeadTimeReport({
        orders: await loadReceivedOrderTimes(
          context.db,
          requestedUtcRange(context, request),
        ),
        timeZone: context.timeZone,
      }),
  }),
  register({
    id: "cost-changes",
    title: "Supplier cost changes",
    description:
      "For each item and supplier: the unit cost on the first and the latest purchase order in the range, and how much it moved.",
    group: "Purchasing and suppliers",
    usesDateRange: true,
    defaultRangePreset: "last_90_days",
    options: [],
    load: async (context, request) => {
      const orders = await loadPurchaseOrders(
        context.db,
        requestedUtcRange(context, request),
      );
      const { directory } = await loadVariantNames(
        context,
        orders.flatMap((order) => order.lines.map((line) => line.variantGid)),
      );
      return buildCostChangeReport({
        orders,
        directory,
        currencyCode: context.currencyCode,
      });
    },
  }),
  register({
    id: "data-quality",
    title: "Catalog data quality",
    description:
      "Active variants that are missing a SKU, barcode, vendor or cost, or share a SKU with another variant.",
    group: "Data quality",
    usesDateRange: false,
    options: [],
    load: async (context) =>
      buildDataQualityReport({
        catalog: await loadCatalogVariants(context.db, {
          timeZone: context.timeZone,
        }),
      }),
  }),
  register({
    id: "count-accuracy",
    title: "Count accuracy",
    description:
      "For each completed stocktake: how many counted lines matched what was expected, and the units and cost of stock found short or over.",
    group: "Counts and movements",
    usesDateRange: true,
    defaultRangePreset: "last_90_days",
    options: [],
    load: async (context, request) => {
      const [lines, locations] = await Promise.all([
        loadCompletedStocktakeLines(
          context.db,
          requestedUtcRange(context, request),
        ),
        loadStockLocations(context.db),
      ]);
      const { catalog } = await loadVariantNames(
        context,
        lines.map((line) => line.variantGid),
      );
      return buildCountAccuracyReport({
        lines,
        catalog,
        locations,
        timeZone: context.timeZone,
        currencyCode: context.currencyCode,
      });
    },
  }),
  register({
    id: "stockout-days",
    title: "Stockout days",
    description:
      "For each variant, how many saved days in the range it had no stock at any location, how long the longest run was, and whether it is out now.",
    group: "Stock",
    usesDateRange: true,
    defaultRangePreset: "last_90_days",
    options: [],
    load: async (context, request) => {
      const start = request.range.startLocalDate;
      const end = request.range.endLocalDate;
      const [snapshots, firstCapturedDate, outOfStock] = await Promise.all([
        loadStockSnapshotDays(context.db, start, end),
        loadFirstStockSnapshotDate(context.db),
        loadOutOfStockDays(context.db, start, end),
      ]);
      const flagged = [...new Set(outOfStock.map((day) => day.variantGid))];
      const [{ catalog }, trackedDays] = await Promise.all([
        loadVariantNames(context, flagged),
        loadTrackedDayCounts(context.db, start, end, flagged),
      ]);
      return buildStockoutDaysReport({
        requestedStart: start,
        requestedEnd: end,
        snapshots,
        firstCapturedDate,
        outOfStock,
        trackedDays,
        catalog,
      });
    },
  }),
  register({
    id: "inventory-turns",
    title: "Inventory turns",
    description:
      "How many times each variant's stock was sold through between the first and last day of the range that the app saved stock for.",
    group: "Stock",
    usesDateRange: true,
    usesOrderHistory: true,
    keepWhenSlow: true,
    defaultRangePreset: "last_90_days",
    options: [],
    load: async (context, request) => {
      const start = request.range.startLocalDate;
      const end = request.range.endLocalDate;
      const [snapshots, firstCapturedDate] = await Promise.all([
        loadStockSnapshotDays(context.db, start, end),
        loadFirstStockSnapshotDate(context.db),
      ]);
      const common = {
        requestedStart: start,
        requestedEnd: end,
        firstCapturedDate,
        currencyCode: context.currencyCode,
      };
      if (snapshots.length < 2) {
        return buildInventoryTurnsReport({ ...common, window: null });
      }
      const openDate = snapshots[0]!.localDate;
      const closeDate = snapshots[snapshots.length - 1]!.localDate;
      const [openUnits, closeUnits, bundleParts, sales] = await Promise.all([
        loadUnitsOnHandOn(context.db, openDate),
        loadUnitsOnHandOn(context.db, closeDate),
        loadBundleParts(context.db),
        loadSales(
          context,
          {
            ...request,
            range: {
              ...request.range,
              startLocalDate: addLocalDays(openDate, 1),
              endLocalDate: closeDate,
            },
          },
          "all",
        ),
      ]);
      return buildInventoryTurnsReport({
        ...common,
        window: {
          openDate,
          closeDate,
          closeCapturedAt: snapshots[snapshots.length - 1]!.capturedAt,
          openUnits,
          closeUnits,
          bundleParts,
          sales,
        },
      });
    },
  }),
];

export const REPORT_GROUPS: readonly ReportGroup[] = [
  "Sales",
  "Stock",
  "Purchasing and suppliers",
  "Counts and movements",
  "Data quality",
];

export function listReports(): readonly RegisteredReport[] {
  return REPORTS;
}

export function findReport(id: string | undefined): RegisteredReport | null {
  return REPORTS.find((report) => report.id === id) ?? null;
}
