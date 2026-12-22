import { describe, expect, it } from "vitest";
import { Decimal } from "../analytics/money";
import type { StocktakeLine } from "../analytics/stock-documents.server";
import type { StockLocation } from "../analytics/stock-levels.server";
import { buildCountAccuracyReport } from "./count-accuracy-report";
import type { ReportViewRequest } from "./params";
import { tablePage } from "./present";
import {
  catalogVariant,
  cellsByColumn,
  locationGid,
  variantGid,
} from "./test-fixtures";
import type { ReportData } from "./types";

const VIEW: ReportViewRequest = {
  search: "",
  facets: {},
  sortKey: null,
  sortDirection: null,
  page: 1,
};
const LOCATIONS: StockLocation[] = [
  { locationGid: locationGid(1), name: "Main warehouse", isActive: true },
  { locationGid: locationGid(2), name: "Downtown store", isActive: true },
];
const CATALOG = new Map(
  [
    catalogVariant(1, { unitCost: new Decimal("5.00") }),
    catalogVariant(2, { unitCost: null, unitCostAccess: "NULL" }),
  ].map((v) => [v.variantGid, v]),
);

let seq = 0;
function line(
  stocktake: string,
  variant: number,
  expected: number,
  counted: number | null,
  overrides: Partial<StocktakeLine> = {},
): StocktakeLine {
  seq += 1;
  return {
    lineId: `l${seq}`,
    stocktakeId: stocktake,
    stocktakeName: `Count ${stocktake}`,
    locationGid: locationGid(1),
    completedAt: new Date("2026-11-05T15:00:00Z"),
    variantGid: variantGid(variant),
    expectedQty: expected,
    countedQty: counted,
    movementBaselineQty: null,
    unitCostAmount: null,
    unitCostCurrencyCode: null,
    ...overrides,
  };
}

function build(lines: StocktakeLine[]) {
  return buildCountAccuracyReport({
    lines,
    catalog: CATALOG,
    locations: LOCATIONS,
    timeZone: "America/New_York",
    currencyCode: "USD",
  });
}

function rowsOf<Row>(data: ReportData<Row>) {
  return new Map(
    data.rows.map((row) => [data.rowKey(row), cellsByColumn(data, row)]),
  );
}

describe("buildCountAccuracyReport", () => {
  it("counts exact lines, units over and short, and values them at today's cost", () => {
    const rows = rowsOf(
      build([
        line("a", 1, 10, 10),
        line("a", 1, 4, 6), // 2 over
        line("a", 1, 8, 5), // 3 short
        line("a", 1, 2, 2),
      ]),
    );
    expect(rows.get("a")).toMatchObject({
      stocktake: "Count a",
      location: "Main warehouse",
      completed: "2026-11-05",
      counted: 4,
      exact: 2,
      accuracy: "0.50",
      unitsOver: 2,
      unitsShort: 3,
      valueOver: "10.00",
      valueShort: "15.00",
    });
  });

  it("keeps stocktakes apart and uses the shop time zone for the completed day", () => {
    const rows = rowsOf(
      build([
        line("a", 1, 1, 1),
        line("b", 1, 1, 0, {
          locationGid: locationGid(2),
          completedAt: new Date("2026-11-06T03:00:00Z"),
        }),
      ]),
    );
    expect(rows.size).toBe(2);
    expect(rows.get("b")).toMatchObject({
      location: "Downtown store",
      completed: "2026-11-05",
      accuracy: "0.00",
      unitsShort: 1,
    });
  });

  it("leaves uncounted lines out of the figures and names them", () => {
    const data = build([line("a", 1, 3, 3), line("a", 1, 9, null)]);
    expect(rowsOf(data).get("a")).toMatchObject({
      counted: 1,
      accuracy: "1.00",
    });
    expect(data.notices[0]?.heading).toBe("1 line was never counted");
  });

  it("drops a stocktake with nothing counted", () => {
    expect(build([line("a", 1, 3, null)]).rows).toEqual([]);
  });

  it("leaves value blank for a variant without a cost and says so", () => {
    const data = build([line("a", 2, 5, 3), line("a", 2, 5, 5)]);
    const row = rowsOf(data).get("a");
    expect(row).toMatchObject({ unitsShort: 2, valueShort: null });
    expect(data.notices.map((n) => n.heading)).toContain(
      "1 line with a variance has no cost",
    );
  });

  it("totals the tiles over the rows shown", () => {
    const data = build([
      line("a", 1, 10, 10),
      line("a", 1, 4, 3),
      line("b", 1, 1, 1),
      line("b", 1, 1, 1),
    ]);
    const tiles = Object.fromEntries(
      tablePage(data, VIEW, "USD").tiles.map((t) => [t.label, t.value]),
    );
    expect(tiles["Stocktakes"]).toBe("2");
    expect(tiles["Lines counted"]).toBe("4");
    expect(tiles["Accuracy"]).toBe("75.00%");
  });

  it("measures a line counted after stock moved from the quantity Shopify showed then", () => {
    const rows = rowsOf(
      build([
        // Expected 10, two sold during the count, Shopify showed 8, staff counted 8: exact.
        line("a", 1, 10, 8, { movementBaselineQty: 8 }),
        // Counted 7 after the same movement: one short, not three.
        line("a", 1, 10, 7, { movementBaselineQty: 8 }),
      ]),
    );
    expect(rows.get("a")).toMatchObject({
      counted: 2,
      exact: 1,
      accuracy: "0.50",
      unitsOver: 0,
      unitsShort: 1,
      valueShort: "5.00",
    });
  });

  it("values a line at the cost saved when the count was completed, else today's cost", () => {
    const rows = rowsOf(
      build([
        // Saved cost 4.00 beats today's 5.00.
        line("a", 1, 5, 3, {
          unitCostAmount: new Decimal("4.00"),
          unitCostCurrencyCode: "USD",
        }),
        // Saved cost in another currency is ignored; today's 5.00 is used.
        line("b", 1, 5, 3, {
          unitCostAmount: new Decimal("4.00"),
          unitCostCurrencyCode: "EUR",
        }),
        // No saved cost and no cost today: blank, and a warning.
        line("c", 2, 5, 3),
      ]),
    );
    expect(rows.get("a")?.valueShort).toBe("8.00");
    expect(rows.get("b")?.valueShort).toBe("10.00");
    expect(rows.get("c")?.valueShort).toBeNull();
  });
});
