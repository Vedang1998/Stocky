import { describe, expect, it } from "vitest";
import type { BundlePart } from "../analytics/bundle-parts";
import { tablePage } from "./present";
import { buildSellThroughReport } from "./sell-through-report";
import {
  catalogVariant,
  cellsByColumn,
  salesHistory,
  salesInput,
  stockTotal,
  bundlePart,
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
  bundleParts: BundlePart[] = [],
) {
  return buildSellThroughReport({
    bundleParts,
    ...salesInput(
      salesHistory({
        events,
        endLocalDate: overrides.endLocalDate ?? "2026-11-03",
      }),
      CATALOG,
    ),
    stock: [
      stockTotal(1, 4),
      stockTotal(2, 10),
      stockTotal(3, 7),
      stockTotal(5, 3),
    ],
    today: overrides.today ?? "2026-11-03",
  });
}

describe("buildSellThroughReport", () => {
  describe("with a bundle of two laces and one shoe", () => {
    // The bundle is variant 5, with stock of its own; two were sold.
    const events = [unitEvent({ variant: 5, order: 1, localDate: "2026-11-02", units: 2 })];
    const data = build({}, events, [bundlePart(5, 2, 2), bundlePart(5, 1, 1)]);

    it("counts the parts as sold, on their own rows", () => {
      expect(
        Object.fromEntries(data.rows.map((row) => [row.info.product, row.netUnits])),
      ).toEqual({ Returned: 2, Laces: 4, "Trail Shoe": 2 });
      expect(data.methodNotes.join(" ")).toContain("When a bundle on the Bundles page sells");
    });

    it("adds the sale up once in the totals", () => {
      const sold = (rows = data.rows) =>
        data.summarize!(rows).find((tile) => tile.label === "Net units sold")?.value;
      expect(sold()).toBe("2");
      // Without the bundle's row, its parts are what the rows shown sold.
      expect(sold(data.rows.filter((row) => row.info.product !== "Returned"))).toBe("6");
    });
  });

  it("says nothing about bundles to a shop that lists none", () => {
    expect(build().methodNotes.join(" ")).not.toContain("undle");
  });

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
