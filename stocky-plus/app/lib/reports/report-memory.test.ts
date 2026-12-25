/**
 * A slow report's result is kept for some minutes. It must hold its own rows
 * only: the order history behind a year of sales is several times their size,
 * and a past day's stock levels are as many again.
 */
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { Decimal } from "../analytics/money";
import type { SalesHistory } from "../analytics/sales-history.server";
import { buildForecastAccuracyReport } from "./forecast-accuracy-report";
import { buildInventoryTurnsReport } from "./inventory-turns-report";
import { buildOverstockReport } from "./overstock-report";
import { buildProfitReport } from "./profit-report";
import {
  buildOrdersReport,
  buildProductSalesReport,
  buildSaleItemsReport,
  buildSellersReport,
  buildStatisticsReport,
  buildVariantSalesReport,
  type SalesReportInput,
} from "./sales-reports";
import { buildSellThroughReport } from "./sell-through-report";
import {
  buildStockOnDateReport,
  type StockOnDateInput,
} from "./stock-history-reports";
import {
  catalogVariant,
  locationGid,
  salesHistory,
  salesInput,
  stockTotal,
  bundlePart,
  unitEvent,
  variantGid,
} from "./test-fixtures";
import { buildVariantDirectory } from "./variant-directory";
import { buildVendorSalesReport } from "./vendor-sales-report";

setFlagsFromString("--expose_gc");
const collectGarbage = runInNewContext("gc") as () => void;

const today = "2026-11-10";
const stock = [stockTotal(1, 500)];

const bundleParts = [bundlePart(2, 1, 1)];
const BUILDERS: Record<
  string,
  (input: SalesReportInput) => { rows: unknown[] }
> = {
  "best sellers": (input) => buildSellersReport(input, "best"),
  "sales by variant": buildVariantSalesReport,
  "sales by product": buildProductSalesReport,
  "sales by vendor": buildVendorSalesReport,
  "sale items": buildSaleItemsReport,
  orders: buildOrdersReport,
  statistics: buildStatisticsReport,
  "gross profit": buildProfitReport,
  "forecast accuracy": (input) =>
    buildForecastAccuracyReport({
      ...input,
      rangeStart: "2026-11-02",
      rangeEnd: "2026-11-03",
      sampleDays: 1,
      today,
    }),
  "sell-through": (input) => buildSellThroughReport({ ...input, stock, bundleParts, today }),
  overstock: (input) =>
    buildOverstockReport({ ...input, stock, bundleParts, today, coverDays: 30 }),
  "inventory turns": (input) =>
    buildInventoryTurnsReport({
      requestedStart: "2026-11-01",
      requestedEnd: "2026-11-09",
      firstCapturedDate: "2026-11-01",
      currencyCode: "USD",
      window: {
        openDate: "2026-11-01",
        closeDate: "2026-11-09",
        closeCapturedAt: new Date("2026-11-10T06:00:00Z"),
        openUnits: new Map([[variantGid(1), 9]]),
        closeUnits: new Map([[variantGid(1), 7]]),
        bundleParts,
        sales: input,
      },
    }),
};

describe("what a built report holds on to", () => {
  it.each(Object.keys(BUILDERS))("%s lets the order history go", async (name) => {
    let history: WeakRef<SalesHistory> | undefined;
    const build = () => {
      const input = salesInput(
        salesHistory({
          events: [
            unitEvent({ variant: 1, order: 1, localDate: "2026-11-02", units: 2 }),
          ],
        }),
        [catalogVariant(1)],
      );
      history = new WeakRef(input.history);
      return BUILDERS[name](input);
    };
    const data = build();
    // A WeakRef keeps its target until the current job has ended.
    await new Promise((resolve) => setImmediate(resolve));
    collectGarbage();

    expect(history?.deref()).toBeUndefined();
    expect(data.rows.length).toBeGreaterThan(0);
  });

  it("stock on a past date lets the day's levels go", async () => {
    let levels: WeakRef<StockOnDateInput["levels"]> | undefined;
    const build = () => {
      const price = new Decimal("10.00");
      const input: StockOnDateInput = {
        date: "2026-11-09",
        today,
        snapshot: {
          localDate: "2026-11-09",
          timeZone: "UTC",
          capturedAt: new Date("2026-11-10T00:05:00Z"),
          levelCount: 1,
        },
        firstCapturedDate: "2026-11-09",
        levels: [
          {
            variantGid: variantGid(1),
            locationGid: locationGid(1),
            available: 3,
            onHand: 3,
            unitCost: null,
            unitCostCurrencyCode: null,
            price,
            priceCurrencyCode: "USD",
          },
        ],
        directory: buildVariantDirectory(new Map()),
        locations: [],
        currencyCode: "USD",
        timeZone: "UTC",
      };
      levels = new WeakRef(input.levels);
      return buildStockOnDateReport(input);
    };
    const data = build();
    await new Promise((resolve) => setImmediate(resolve));
    collectGarbage();

    expect(levels?.deref()).toBeUndefined();
    expect(data.rows).toHaveLength(1);
  });
});
