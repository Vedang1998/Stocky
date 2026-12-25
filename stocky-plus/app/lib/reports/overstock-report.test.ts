import { describe, expect, it } from "vitest";
import { buildOverstockReport } from "./overstock-report";
import type { ReportViewRequest } from "./params";
import { tablePage } from "./present";
import {
  catalogVariant,
  cellsByColumn,
  excelDecimalCells,
  salesHistory,
  salesInput,
  stockLevel,
  unitEvent,
} from "./test-fixtures";

const VIEW: ReportViewRequest = {
  search: "",
  facets: {},
  sortKey: null,
  sortDirection: null,
  page: 1,
};

const CATALOG = [
  catalogVariant(1, { productTitle: "Trail Shoe" }),
  catalogVariant(2, { productTitle: "Laces" }),
  catalogVariant(3, { productTitle: "Dormant" }),
  catalogVariant(4, { productTitle: "Returned" }),
  catalogVariant(5, {
    productTitle: "Uncosted",
    unitCost: null,
    unitCostAccess: "NULL",
  }),
  catalogVariant(6, { productTitle: "Edge" }),
];

function sale(variant: number, order: number, units: number) {
  return unitEvent({ variant, order, localDate: "2026-11-05", units });
}

function build(
  overrides: {
    today?: string;
    endLocalDate?: string;
    coverDays?: number;
    historyStartLocalDate?: string | null;
  } = {},
) {
  return buildOverstockReport({
    ...salesInput(
      salesHistory({
        events: [
          sale(1, 1, 10),
          sale(2, 2, 10),
          sale(4, 3, 2),
          unitEvent({
            variant: 4,
            order: 3,
            localDate: "2026-11-05",
            kind: "REFUNDED",
            units: -3,
          }),
          sale(5, 4, 5),
          sale(6, 5, 10),
        ],
        startLocalDate: "2026-11-01",
        endLocalDate: overrides.endLocalDate ?? "2026-11-10",
        coverage:
          overrides.historyStartLocalDate === undefined
            ? undefined
            : { historyStartLocalDate: overrides.historyStartLocalDate },
      }),
      CATALOG,
    ),
    levels: [
      stockLevel(1, 1, 200),
      stockLevel(2, 1, 100),
      stockLevel(3, 1, 50),
      stockLevel(4, 1, 20),
      stockLevel(5, 1, 100),
      stockLevel(6, 1, 120),
    ],
    today: overrides.today ?? "2026-11-10",
    coverDays: overrides.coverDays ?? 120,
  });
}

function cells(data: ReturnType<typeof build>) {
  return new Map(
    data.rows.map((row) => [row.info.product, cellsByColumn(data, row)]),
  );
}

describe("buildOverstockReport", () => {
  it("lists variants whose cover is above the chosen days, and works out the excess", () => {
    const rows = cells(build());
    // Trail Shoe: 10 sold in 10 days = 1/day, 200 on hand = 200 days; excess 200 - 120.
    expect(rows.get("Trail Shoe")).toMatchObject({
      onHand: 200,
      netUnits: 10,
      unitsPerDay: "1.00",
      daysOfCover: "200.0",
      excessUnits: 80,
      excessAtCost: "640.00",
    });
    // Laces: 100 days of cover is under 120. Edge: exactly 120 is not above it.
    expect(rows.has("Laces")).toBe(false);
    expect(rows.has("Edge")).toBe(false);
  });

  it("blanks the cost of the excess without a cost in the shop currency", () => {
    const rows = cells(build());
    // Uncosted: 0.5/day, 100 on hand = 200 days; excess 100 - 60 = 40.
    expect(rows.get("Uncosted")).toMatchObject({
      excessUnits: 40,
      excessAtCost: null,
    });
    const tiles = Object.fromEntries(
      tablePage(build(), VIEW, "USD").tiles.map((t) => [t.label, t]),
    );
    expect(tiles["Excess at cost"]?.value).toBe("$640.00");
    expect(tiles["Excess at cost"]?.detail).toBe("1 of 2 rows have a cost");
    expect(tiles["Excess units"]?.value).toBe("120");
  });

  it("leaves stock with no sales to Dead stock and says so", () => {
    const data = build();
    const rows = cells(data);
    // Dormant never sold; Returned's refund outweighs its order.
    expect(rows.has("Dormant")).toBe(false);
    expect(rows.has("Returned")).toBe(false);
    expect(data.notices.map((n) => n.heading)).toContain(
      "2 variants have stock but no sales in the range",
    );
  });

  it("lists more variants at a lower cover threshold", () => {
    const rows = cells(build({ coverDays: 60 }));
    expect([...rows.keys()].sort()).toEqual([
      "Edge",
      "Laces",
      "Trail Shoe",
      "Uncosted",
    ]);
  });

  it("counts days from the start of the order history when the range starts before it", () => {
    // History begins 6 Nov: 5 days (6 to 10 Nov) carry the 10 units, not 10 days.
    const rows = cells(
      build({ historyStartLocalDate: "2026-11-06", coverDays: 60 }),
    );
    expect(rows.get("Trail Shoe")).toMatchObject({
      unitsPerDay: "2.00",
      daysOfCover: "100.0",
    });
    expect(rows.get("Uncosted")).toMatchObject({ unitsPerDay: "1.00" });
    // A history that began before the range changes nothing.
    expect(
      cells(build({ historyStartLocalDate: "2026-10-01", coverDays: 60 })).get(
        "Trail Shoe",
      ),
    ).toMatchObject({ unitsPerDay: "1.00" });
  });

  it("warns that stock is today's when the range ended earlier", () => {
    expect(
      build({ today: "2026-11-20" }).notices.map((n) => n.heading),
    ).toContain("Stock is today's, not the end of the range");
    expect(build().notices.map((n) => n.heading)).not.toContain(
      "Stock is today's, not the end of the range",
    );
  });
});

describe("overstock report: the Excel file", () => {
  it("writes every decimal column with a decimal comma", () => {
    const cells = excelDecimalCells(build(), ["unitsPerDay", "daysOfCover"]);
    for (const [key, texts] of Object.entries(cells)) {
      expect(texts.length, `${key} has filled cells`).toBeGreaterThan(0);
      for (const text of texts) {
        expect(text, key).toMatch(/^-?\d+,\d+$/);
      }
    }
  });
});
