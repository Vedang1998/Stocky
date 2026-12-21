import { describe, expect, it } from "vitest";
import type { OutOfStockDay } from "../analytics/stock-history.server";
import type { ReportViewRequest } from "./params";
import { tablePage } from "./present";
import {
  buildStockoutDaysReport,
  type StockoutDaysInput,
} from "./stockout-days-report";
import { catalogVariant, cellsByColumn, variantGid } from "./test-fixtures";

const VIEW: ReportViewRequest = {
  search: "",
  facets: {},
  sortKey: null,
  sortDirection: null,
  page: 1,
};

function snapshots(dates: string[]) {
  return dates.map((localDate) => ({
    localDate,
    timeZone: "America/New_York",
    capturedAt: new Date(`${localDate}T09:00:00Z`),
    levelCount: 5,
  }));
}

const DAYS = [
  "2026-11-01",
  "2026-11-02",
  "2026-11-03",
  "2026-11-04",
  "2026-11-05",
];

function out(variant: number, ...dates: string[]): OutOfStockDay[] {
  return dates.map((localDate) => ({
    variantGid: variantGid(variant),
    localDate,
  }));
}

function build(overrides: Partial<StockoutDaysInput> = {}) {
  const catalog = new Map(
    [
      catalogVariant(1, { productTitle: "Trail Shoe" }),
      catalogVariant(2, { productTitle: "Laces" }),
    ].map((v) => [v.variantGid, v]),
  );
  return buildStockoutDaysReport({
    requestedStart: "2026-11-01",
    requestedEnd: "2026-11-05",
    snapshots: snapshots(DAYS),
    firstCapturedDate: "2026-11-01",
    outOfStock: [
      ...out(1, "2026-11-02", "2026-11-03", "2026-11-05"),
      ...out(2, "2026-11-04"),
    ],
    // Trail Shoe was tracked on four of the five saved days, Laces on all five.
    trackedDays: new Map([
      [variantGid(1), 4],
      [variantGid(2), 5],
    ]),
    catalog,
    ...overrides,
  });
}

function cells(data: ReturnType<typeof build>) {
  return new Map(
    data.rows.map((row) => [data.rowKey(row), cellsByColumn(data, row)]),
  );
}

describe("buildStockoutDaysReport", () => {
  it("counts days out, the longest run and whether the variant is out on the last saved day", () => {
    const rows = cells(build());
    expect(rows.get(variantGid(1))).toMatchObject({
      daysOut: 3,
      savedDays: 5,
      longestRun: 2,
      firstOut: "2026-11-02",
      lastOut: "2026-11-05",
      outNow: "Yes",
    });
    expect(rows.get(variantGid(2))).toMatchObject({
      daysOut: 1,
      longestRun: 1,
      outNow: "No",
    });
  });

  it("gives the share of saved days out as a fraction", () => {
    const data = build();
    const row = data.rows.find((r) => r.info.variantGid === variantGid(1))!;
    // 3 days out of the 4 days Trail Shoe was tracked, not of all 5 saved days.
    expect(row.shareOut.toFixed(2)).toBe("0.75");
    expect(row.trackedDays).toBe(4);
  });

  it("does not join days that are not consecutive calendar days into one run", () => {
    const rows = cells(
      build({ outOfStock: out(1, "2026-11-01", "2026-11-03", "2026-11-04") }),
    );
    expect(rows.get(variantGid(1))?.longestRun).toBe(2);
  });

  it("names days in the saved span that were not captured", () => {
    const data = build({
      snapshots: snapshots(["2026-11-01", "2026-11-02", "2026-11-05"]),
    });
    expect(data.notices.map((n) => n.heading)).toContain(
      "Some days in the saved span were not captured",
    );
  });

  it("says when the saved days are narrower than the range", () => {
    const data = build({ requestedStart: "2026-10-20" });
    expect(data.notices.map((n) => n.heading)).toContain(
      "Measured over the saved days only",
    );
  });

  it("explains an empty range when nothing was saved", () => {
    const data = build({
      snapshots: [],
      firstCapturedDate: null,
      outOfStock: [],
    });
    expect(data.rows).toEqual([]);
    expect(data.notices[0]?.heading).toBe("No saved stock days in this range");
    expect(data.dataAsOf).toBeNull();
  });

  it("leaves variants outside the catalogue out and says so", () => {
    const data = build({
      outOfStock: [...out(1, "2026-11-02"), ...out(9, "2026-11-02")],
    });
    expect(data.rows.map((r) => r.info.variantGid)).toEqual([variantGid(1)]);
    expect(data.notices.map((n) => n.heading)).toContain(
      "1 variant no longer in the catalogue",
    );
  });

  it("filters to variants out on the last saved day and totals the tiles", () => {
    const data = build();
    const page = tablePage(data, { ...VIEW, facets: { outNow: "Yes" } }, "USD");
    expect(page.rows.length).toBe(1);
    const tiles = Object.fromEntries(page.tiles.map((t) => [t.label, t.value]));
    expect(tiles["Days out of stock"]).toBe("3");
  });

  it("is as fresh as the last saved day's stock read", () => {
    expect(build().dataAsOf).toEqual(new Date("2026-11-05T09:00:00Z"));
  });
});
