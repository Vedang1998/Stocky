import { describe, expect, it } from "vitest";
import type { BundlePart } from "../analytics/bundle-parts";
import { buildOverstockReport } from "./overstock-report";
import type { ReportViewRequest } from "./params";
import { tablePage } from "./present";
import {
  catalogVariant,
  cellsByColumn,
  salesHistory,
  salesInput,
  stockTotal,
  bundlePart,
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

function sale(
  variant: number,
  order: number,
  units: number,
  localDate = "2026-11-08",
) {
  return unitEvent({ variant, order, localDate, units });
}

function build(
  overrides: {
    today?: string;
    endLocalDate?: string;
    coverDays?: number;
    historyStartLocalDate?: string | null;
    bundleParts?: BundlePart[];
    earlierSale?: ReturnType<typeof sale>;
  } = {},
) {
  return buildOverstockReport({
    bundleParts: overrides.bundleParts ?? [],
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
          ...(overrides.earlierSale ? [overrides.earlierSale] : []),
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
    stock: [
      stockTotal(1, 200),
      stockTotal(2, 100),
      stockTotal(3, 50),
      stockTotal(4, 20),
      stockTotal(5, 100),
      stockTotal(6, 120),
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

  it("leaves out units of a day before the order history begins", () => {
    // An order of 2 November is stored because it changed after the 6th.
    const rows = cells(
      build({
        historyStartLocalDate: "2026-11-06",
        coverDays: 60,
        earlierSale: sale(1, 9, 90, "2026-11-02"),
      }),
    );
    expect(rows.get("Trail Shoe")).toMatchObject({
      netUnits: 10,
      unitsPerDay: "2.00",
      daysOfCover: "100.0",
    });
  });

  it("dates its figures by the newest stock change", () => {
    expect(build().dataAsOf).toEqual(new Date("2026-11-08T10:00:00Z"));
  });

  it("warns that stock is today's when the range ended earlier", () => {
    expect(
      build({ today: "2026-11-20" }).notices.map((n) => n.heading),
    ).toContain("Stock is today's, not the end of the range");
    expect(build().notices.map((n) => n.heading)).not.toContain(
      "Stock is today's, not the end of the range",
    );
  });

  it("counts what left in bundles in a part's pace", () => {
    // Each of variant 1's 10 sales holds one Dormant: 10 units in 10 days.
    const report = build({ coverDays: 25, bundleParts: [bundlePart(1, 3, 1)] });
    const alone = build({ coverDays: 25 });
    expect(cells(alone).has("Dormant")).toBe(false);
    expect(report.methodNotes.join(" ")).toContain("When a bundle on the Bundles page sells");
    expect(alone.methodNotes.join(" ")).not.toContain("undle");
    expect(cells(report).get("Trail Shoe")).toEqual(cells(alone).get("Trail Shoe"));
    expect(cells(report).get("Dormant")).toMatchObject({ unitsPerDay: "1.00" });
  });
});
