import { describe, expect, it } from "vitest";
import { buildCostChangeReport } from "./cost-change-report";
import { buildCountAccuracyReport } from "./count-accuracy-report";
import { buildDataQualityReport } from "./data-quality-report";
import { buildLeadTimeReport } from "./lead-time-report";
import { phoneCard } from "./phone-card";
import {
  buildPurchaseOrderItemsReport,
  buildPurchaseOrdersReport,
} from "./purchase-order-reports";
import { buildReceiptsReport } from "./receipt-reports";
import {
  buildInventoryChangesReport,
  buildStocktakeVarianceReport,
  buildTransfersReport,
} from "./stock-document-reports";
import {
  buildStockHistoryReport,
  buildStockOnDateReport,
} from "./stock-history-reports";
import { buildStockOnHandReport } from "./stock-reports";
import { buildStockoutDaysReport } from "./stockout-days-report";
import { buildSuppliersReport } from "./supplier-reports";
import type { ColumnKind, ReportData } from "./types";

// These builders need no loaded rows to describe their columns, so the real
// column lists are used. The others (sales, forecast, low stock and so on)
// need loaded history to build and are covered by the rule on column shapes
// below, not by name.
const EMPTY_INPUT = new Proxy(
  {},
  {
    get: (_target, key) =>
      key === "timeZone"
        ? "UTC"
        : key === "currencyCode"
          ? "USD"
          : key === "range"
            ? { startLocalDate: "2026-01-01", endLocalDate: "2026-01-02" }
            : [],
  },
);

/* eslint-disable @typescript-eslint/no-explicit-any */
const build = (fn: (input: any) => ReportData<any>): ReportData<any> =>
  fn(EMPTY_INPUT);

const REPORTS: Array<[string, ReportData<any>]> = [
  ["Cost changes", build(buildCostChangeReport)],
  ["Count accuracy", build(buildCountAccuracyReport)],
  ["Catalog data quality", build(buildDataQualityReport)],
  ["Delivery lead times", build(buildLeadTimeReport)],
  ["Purchase orders", build(buildPurchaseOrdersReport)],
  ["Purchase order items", build(buildPurchaseOrderItemsReport)],
  ["Receipts", build(buildReceiptsReport)],
  ["Transfers", build(buildTransfersReport)],
  ["Stocktake variances", build(buildStocktakeVarianceReport)],
  ["Inventory changes", build(buildInventoryChangesReport)],
  [
    "Daily stock",
    buildStockHistoryReport({
      start: "2026-01-01",
      end: "2026-01-03",
      snapshots: [],
      totals: [],
      firstCapturedDate: null,
      today: "2026-01-02",
      timeZone: "UTC",
    } as never),
  ],
  ["Stock on a past date", build(buildStockOnDateReport)],
  ["Stock on hand", build(buildStockOnHandReport)],
  ["Stockout days", build(buildStockoutDaysReport)],
  ["Suppliers", build(buildSuppliersReport)],
];

const isNumber = (kind: ColumnKind) =>
  kind === "integer" || kind === "money" || kind === "percent";

describe("phoneCard on the real report columns", () => {
  it("checks the reports it can build", () => {
    expect(REPORTS.length).toBeGreaterThanOrEqual(15);
  });

  for (const [title, data] of REPORTS) {
    it(`${title}: names the card by a label and shows a figure`, () => {
      const card = phoneCard(data.columns, data.defaultSort);
      const kinds = new Map(data.columns.map((c) => [c.key, c.kind]));
      const hasProduct = data.columns.some((c) => c.key === "product");
      const hasNumber = data.columns.some(
        (c) => c.key !== data.defaultSort.key && isNumber(c.kind),
      );

      if (hasProduct) expect(card.nameKey).toBe("product");
      if (kinds.get(card.nameKey) === "date") {
        // Only when there is no label to name it by (a day-by-day report).
        expect(
          data.columns.some(
            (c) =>
              c.kind === "text" && !["status", "capturedAt"].includes(c.key),
          ),
        ).toBe(false);
      }
      expect(card.figureKeys.length).toBeGreaterThan(0);
      expect(card.figureKeys.length).toBeLessThanOrEqual(3);
      expect(card.figureKeys).not.toContain(card.nameKey);
      for (const key of card.subtitleKeys) {
        expect(card.figureKeys).not.toContain(key);
      }
      if (hasNumber) {
        expect(
          card.figureKeys.some((key) => isNumber(kinds.get(key) as ColumnKind)),
          "a number or money column is on the closed card",
        ).toBe(true);
      }
    });
  }

  it("Stock on hand: product with variant and SKU, then quantities", () => {
    const data = REPORTS.find(([t]) => t === "Stock on hand")![1];
    const card = phoneCard(data.columns, data.defaultSort);
    expect(card.nameKey).toBe("product");
    expect(card.subtitleKeys).toEqual(["variant", "sku", "location"]);
    expect(card.figureKeys).toEqual(["available", "onHand", "committed"]);
    expect(card.foldedKeys).toEqual(["variant", "sku"]);
  });

  it("Inventory changes: the product names it and the date is a figure", () => {
    const data = REPORTS.find(([t]) => t === "Inventory changes")![1];
    const card = phoneCard(data.columns, data.defaultSort);
    expect(card.nameKey).toBe("product");
    expect(card.figureKeys).toEqual(["date", "change", "after"]);
  });

  it("Daily stock: the day names the card, however it is sorted", () => {
    const data = REPORTS.find(([t]) => t === "Daily stock")![1];
    for (const key of ["date", "onHand", "levelCount"]) {
      const card = phoneCard(data.columns, { key, direction: "desc" });
      expect(card.nameKey, key).toBe("date");
    }
  });

  it("Purchase orders: named by the PO number, not the date", () => {
    const data = REPORTS.find(([t]) => t === "Purchase orders")![1];
    const card = phoneCard(data.columns, data.defaultSort);
    expect(card.nameKey).toBe("po");
    expect(card.foldedKeys).toEqual([]);
  });
});

describe("phoneCard on column shapes", () => {
  const columns = [
    { key: "name", kind: "text" as const },
    { key: "units", kind: "integer" as const },
    { key: "rev", kind: "money" as const },
    { key: "note", kind: "text" as const },
  ];

  it("puts the sorted column first, even a text one", () => {
    expect(
      phoneCard(columns, { key: "note", direction: "asc" }).figureKeys,
    ).toEqual(["note", "units", "rev"]);
  });

  it("never names a card by its status, so a daily report falls back to the date", () => {
    const daily = [
      { key: "date", kind: "date" as const },
      { key: "status", kind: "text" as const },
      { key: "units", kind: "integer" as const },
    ];
    const card = phoneCard(daily, { key: "units", direction: "desc" });
    expect(card.nameKey).toBe("date");
    expect(card.figureKeys).toEqual(["units", "status"]);
  });

  it("falls back to the first column when nothing is text", () => {
    const numbers = [
      { key: "a", kind: "integer" as const },
      { key: "b", kind: "integer" as const },
    ];
    const card = phoneCard(numbers, { key: "a", direction: "asc" });
    expect(card.nameKey).toBe("a");
    expect(card.figureKeys).toEqual(["b"]);
  });
});
