import { describe, expect, it } from "vitest";
import { Decimal } from "../analytics/money";
import type { HistoricalStockLevel } from "../analytics/stock-history.server";
import {
  buildInventoryTurnsReport,
  type InventoryTurnsInput,
  type InventoryTurnsRow,
} from "./inventory-turns-report";
import type { ReportViewRequest } from "./params";
import { tablePage } from "./present";
import {
  catalogVariant,
  cellsByColumn,
  excelDecimalCells,
  salesHistory,
  salesInput,
  unitEvent,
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

const CATALOG = [
  catalogVariant(1, {
    productTitle: "Trail Shoe",
    unitCost: new Decimal("8.00"),
  }),
  catalogVariant(2, {
    productTitle: "Laces",
    unitCost: null,
    unitCostAccess: "NULL",
  }),
  catalogVariant(3, { productTitle: "Dormant" }),
];

function level(
  variant: number,
  onHand: number | null,
  location = 1,
): HistoricalStockLevel {
  return {
    variantGid: variantGid(variant),
    locationGid: `gid://shopify/Location/${location}`,
    available: onHand,
    onHand,
    unitCost: null,
    unitCostCurrencyCode: null,
    price: new Decimal("20.00"),
    priceCurrencyCode: "USD",
  };
}

function build(
  overrides: Partial<InventoryTurnsInput> = {},
  events = [
    unitEvent({ variant: 1, order: 1, localDate: "2026-11-05", units: 6 }),
    unitEvent({ variant: 2, order: 2, localDate: "2026-11-05", units: 3 }),
  ],
  levels?: {
    open: HistoricalStockLevel[];
    close: HistoricalStockLevel[];
  },
  capturedAt = new Date("2026-11-12T03:00:00Z"),
): ReportData<InventoryTurnsRow> {
  return buildInventoryTurnsReport({
    requestedStart: "2026-11-01",
    requestedEnd: "2026-11-11",
    firstCapturedDate: "2026-11-01",
    currencyCode: "USD",
    window: {
      openDate: "2026-11-01",
      closeDate: "2026-11-11",
      closeCapturedAt: capturedAt,
      openLevels: levels?.open ?? [level(1, 10), level(2, 4), level(3, 0)],
      closeLevels: levels?.close ?? [level(1, 6), level(2, 2), level(3, 0)],
      sales: salesInput(
        salesHistory({
          events,
          startLocalDate: "2026-11-02",
          endLocalDate: "2026-11-11",
        }),
        CATALOG,
      ),
    },
    ...overrides,
  });
}

function rowsOf<Row>(data: ReportData<Row>) {
  return new Map(
    data.rows.map((row) => [data.rowKey(row), cellsByColumn(data, row)]),
  );
}

describe("buildInventoryTurnsReport", () => {
  it("shows turns, gross profit and GMROI first on screen, leaving the CSV order alone", () => {
    const data = build();
    const keys = data.columns.map((c) => c.key);
    expect(data.screenFirst).toEqual(["turns", "grossProfit", "gmroi"]);
    for (const key of data.screenFirst ?? []) expect(keys).toContain(key);
    expect(keys.indexOf("gmroi")).toBeGreaterThan(keys.indexOf("turns"));
  });

  it("divides net units sold by the average of opening and closing units", () => {
    const rows = rowsOf(build());
    // Trail Shoe: sold 6, average (10 + 6) / 2 = 8, 10 days.
    expect(rows.get(variantGid(1))).toMatchObject({
      sold: 6,
      opening: 10,
      closing: 6,
      average: "8.0",
      turns: "0.75",
      yearlyTurns: "27.4",
      daysOfStock: "13.3",
    });
  });

  it("leaves a variant with no stock and no sales out, and turns blank at zero average", () => {
    const rows = rowsOf(
      build(
        {},
        [
          unitEvent({
            variant: 3,
            order: 9,
            localDate: "2026-11-05",
            units: 2,
          }),
        ],
        {
          open: [level(3, 0)],
          close: [level(3, 0)],
        },
      ),
    );
    expect(rows.get(variantGid(3))).toMatchObject({ sold: 2, turns: null });
    expect(rows.has(variantGid(1))).toBe(false);
  });

  it("leaves days of stock blank when nothing sold", () => {
    const rows = rowsOf(build({}, []));
    expect(rows.get(variantGid(1))?.daysOfStock).toBeNull();
    expect(rows.get(variantGid(1))?.turns).toBe("0.00");
  });

  it("adds stock across locations and counts negative stock as zero", () => {
    const rows = rowsOf(
      build({}, [], {
        open: [level(1, 7, 1), level(1, 3, 2), level(2, -5, 1)],
        close: [level(1, 4, 1), level(1, null, 2)],
      }),
    );
    expect(rows.get(variantGid(1))).toMatchObject({ opening: 10, closing: 4 });
    expect(rows.has(variantGid(2))).toBe(false);
  });

  it("counts a variant whose returns outweigh orders as nothing sold", () => {
    const rows = rowsOf(
      build({}, [
        unitEvent({ variant: 1, order: 1, localDate: "2026-11-05", units: 2 }),
        unitEvent({
          variant: 1,
          order: 2,
          localDate: "2026-11-05",
          kind: "REFUNDED",
          units: -5,
        }),
      ]),
    );
    expect(rows.get(variantGid(1))?.sold).toBe(0);
  });

  it("computes cost figures at today's cost and blanks them without a cost", () => {
    const rows = rowsOf(build());
    expect(rows.get(variantGid(1))).toMatchObject({
      cogs: "48.00",
      averageValue: "64.00",
    });
    expect(rows.get(variantGid(2))?.cogs).toBeNull();
    const tiles = Object.fromEntries(
      tablePage(build(), VIEW, "USD").tiles.map((t) => [t.label, t]),
    );
    // Only the priced row: 48 / 64 = 0.75 over 10 days.
    expect(tiles["Turns at cost"]?.value).toBe("0.75");
    expect(tiles["Turns at cost"]?.detail).toBe("1 of 2 rows have a cost");
    expect(tiles["Turns per year"]?.value).toBe("27.4");
  });

  it("computes gross profit and GMROI from revenue, cost and average stock at cost", () => {
    const rows = rowsOf(build());
    // Trail Shoe: revenue 6 x 10 = 60, cost 48, profit 12, average stock 64.
    expect(rows.get(variantGid(1))).toMatchObject({
      revenue: "60.00",
      grossProfit: "12.00",
      gmroi: "0.19",
    });
    // Laces has no cost: profit and GMROI blank.
    expect(rows.get(variantGid(2))?.grossProfit).toBeNull();
    expect(rows.get(variantGid(2))?.gmroi).toBeNull();
    const tiles = Object.fromEntries(
      tablePage(build(), VIEW, "USD").tiles.map((t) => [t.label, t]),
    );
    expect(tiles["GMROI"]?.value).toBe("0.19");
    expect(tiles["GMROI"]?.detail).toBe("1 of 2 rows have a profit");
  });

  it("uses signed net units for gross profit when returns outweigh orders, as the profit report does", () => {
    const rows = rowsOf(
      build({}, [
        unitEvent({
          variant: 1,
          order: 1,
          localDate: "2026-11-05",
          kind: "REFUNDED",
          units: -2,
          unitPrice: "20.00",
        }),
      ]),
    );
    // Net units -2, revenue -40, cost 8 each: -40 - (-16) = -24.
    expect(rows.get(variantGid(1))).toMatchObject({
      sold: 0,
      cogs: "0.00",
      revenue: "-40.00",
      grossProfit: "-24.00",
    });
  });

  it("leaves gross profit blank when a sale has no revenue", () => {
    const rows = rowsOf(
      build({}, [
        unitEvent({
          variant: 1,
          order: 1,
          localDate: "2026-11-05",
          units: 6,
          unitPrice: null,
        }),
      ]),
    );
    expect(rows.get(variantGid(1))?.grossProfit).toBeNull();
    expect(rows.get(variantGid(1))?.gmroi).toBeNull();
  });

  it("asks for two saved days when the range has fewer", () => {
    const none = build({ window: null, firstCapturedDate: null });
    expect(none.rows).toEqual([]);
    expect(none.notices[0]?.body).toContain("not saved any stock history");
    const late = build({ window: null, firstCapturedDate: "2026-11-10" });
    expect(late.notices[0]?.body).toContain("history starts 2026-11-10");
  });

  it("says when the saved days are narrower than the range asked for", () => {
    const data = build({ requestedStart: "2026-10-20" });
    expect(
      data.notices.some(
        (n) => n.heading === "Measured over the saved days only",
      ),
    ).toBe(true);
    expect(
      build().notices.some(
        (n) => n.heading === "Measured over the saved days only",
      ),
    ).toBe(false);
  });

  it("filters to variants with no sales", () => {
    const page = tablePage(
      build({}, [
        unitEvent({ variant: 1, order: 1, localDate: "2026-11-05", units: 6 }),
      ]),
      { ...VIEW, facets: { movement: "No sales" } },
      "USD",
    );
    expect(page.rows).toHaveLength(1);
  });

  it("is as fresh as the older of the order history and the stock copy", () => {
    // The fixture's orders last changed 2026-11-09T15:00Z.
    const stockNewer = build(
      {},
      undefined,
      undefined,
      new Date("2026-11-12T03:00:00Z"),
    );
    expect(stockNewer.dataAsOf).toEqual(new Date("2026-11-09T15:00:00Z"));
    const stockOlder = build(
      {},
      undefined,
      undefined,
      new Date("2026-11-08T03:00:00Z"),
    );
    expect(stockOlder.dataAsOf).toEqual(new Date("2026-11-08T03:00:00Z"));
  });

  it("has no freshness date when no stock was saved", () => {
    expect(build({ window: null }).dataAsOf).toBeNull();
  });

  it("warns that stock is read shortly after midnight", () => {
    expect(build().methodNotes.join(" ")).toContain(
      "up to six hours after the day ends",
    );
  });
});

describe("inventory turns report: the Excel file", () => {
  it("writes every decimal column with a decimal comma", () => {
    const cells = excelDecimalCells(build(), ["average", "turns", "yearlyTurns", "daysOfStock", "gmroi"]);
    for (const [key, texts] of Object.entries(cells)) {
      expect(texts.length, `${key} has filled cells`).toBeGreaterThan(0);
      for (const text of texts) {
        expect(text, key).toMatch(/^-?\d+,\d+$/);
      }
    }
  });
});
