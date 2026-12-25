/**
 * A slow report's result is kept for some minutes. It must hold its own rows
 * only: the order history behind a year of sales is several times their size.
 */
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import type { SalesHistory } from "../analytics/sales-history.server";
import { buildForecastAccuracyReport } from "./forecast-accuracy-report";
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
  catalogVariant,
  salesHistory,
  salesInput,
  stockTotal,
  unitEvent,
} from "./test-fixtures";
import { buildVendorSalesReport } from "./vendor-sales-report";

setFlagsFromString("--expose_gc");
const collectGarbage = runInNewContext("gc") as () => void;

const today = "2026-11-10";
const stock = [stockTotal(1, 500)];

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
  "sell-through": (input) => buildSellThroughReport({ ...input, stock, today }),
  overstock: (input) =>
    buildOverstockReport({ ...input, stock, today, coverDays: 30 }),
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
});
