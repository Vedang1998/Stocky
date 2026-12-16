import { describe, expect, it } from "vitest";
import { tablePage } from "./present";
import { buildSellThroughReport } from "./sell-through-report";
import {
  catalogVariant,
  cellsByColumn,
  salesHistory,
  salesInput,
  stockLevel,
  unitEvent,
} from "./test-fixtures";
import type { ReportViewRequest } from "./params";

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
  catalogVariant(3, { productTitle: "Gift wrap", tracked: false }),
  catalogVariant(4, { productTitle: "Dormant" }),
  catalogVariant(5, { productTitle: "Returned" }),
];

function build(
  overrides: { today?: string; endLocalDate?: string } = {},
  events = [
    unitEvent({ variant: 1, order: 1, localDate: "2026-11-02", units: 6 }),
    unitEvent({ variant: 3, order: 2, localDate: "2026-11-02", units: 4 }),
    unitEvent({ variant: 5, order: 3, localDate: "2026-11-02", units: 2 }),
    unitEvent({
      variant: 5,
      order: 3,
      localDate: "2026-11-02",
      kind: "REFUNDED",
      units: -2,
    }),
  ],
) {
  return buildSellThroughReport({
    ...salesInput(
      salesHistory({
        events,
        endLocalDate: overrides.endLocalDate ?? "2026-11-03",
      }),
      CATALOG,
    ),
    levels: [
      stockLevel(1, 1, 4),
      stockLevel(1, 2, 0),
      stockLevel(2, 1, 10),
      stockLevel(3, 1, 7),
      stockLevel(5, 1, 3),
    ],
    today: overrides.today ?? "2026-11-03",
  });
}

describe("buildSellThroughReport", () => {
  it("divides units sold by units sold plus units on hand", () => {
    const rows = Object.fromEntries(
      build().rows.map((row) => [
        row.info.product,
        cellsByColumn(build(), row),
      ]),
    );
    expect(rows["Trail Shoe"]).toMatchObject({
      netUnits: 6,
      onHand: 4,
      sellThrough: "0.60",
    });
  });

  it("lists stocked variants that did not sell at 0%", () => {
    const data = build();
    const laces = data.rows.find((r) => r.info.product === "Laces");
    expect(laces?.netUnits).toBe(0);
    expect(laces?.sellThrough?.toFixed(2)).toBe("0.00");
  });

  it("counts returns outweighing orders as nothing sold", () => {
    const data = build();
    const row = data.rows.find((r) => r.info.product === "Returned");
    expect(row?.netUnits).toBe(0);
    expect(row?.onHand).toBe(3);
  });

  it("leaves out untracked variants and variants with no sales and no stock", () => {
    const names = build().rows.map((r) => r.info.product);
    expect(names).not.toContain("Gift wrap");
    expect(names).not.toContain("Dormant");
  });

  it("shows the four totals", () => {
    const data = build({}, [
      unitEvent({ variant: 1, order: 1, localDate: "2026-11-02", units: 1 }),
    ]);
    const page = tablePage(data, VIEW, "USD");
    expect(page.tiles.map((t) => t.label)).toEqual([
      "Variants",
      "Net units sold",
      "On hand now",
      "Sell-through",
    ]);
  });

  it("totals the rows shown", () => {
    const page = tablePage(build(), VIEW, "USD");
    const tiles = Object.fromEntries(page.tiles.map((t) => [t.label, t.value]));
    // sold 6, on hand 4 + 10 + 3 = 17
    expect(tiles["Net units sold"]).toBe("6");
    expect(tiles["On hand now"]).toBe("17");
  });

  it("warns when the range ended before today", () => {
    expect(
      build({ today: "2026-11-09" }).notices.map((n) => n.heading),
    ).toContain("Stock is today's, not the end of the range");
    expect(build().notices.map((n) => n.heading)).not.toContain(
      "Stock is today's, not the end of the range",
    );
  });
});
