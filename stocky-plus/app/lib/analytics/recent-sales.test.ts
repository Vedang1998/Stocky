import { describe, expect, it } from "vitest";
import {
  leftOutText,
  recentSalesRange,
  salesPace,
  soldText,
  summariseRecentSales,
  type DailyNetUnits,
} from "./recent-sales";
import { rational } from "../replenishment/rational";
import { computeStockHealth } from "../replenishment/stock-health";

const A = "gid://shopify/ProductVariant/1";
const B = "gid://shopify/ProductVariant/2";
const ASOF = "2026-12-22";

function day(
  variantGid: string,
  localDate: string,
  netUnits: number,
): DailyNetUnits {
  return { variantGid, localDate, netUnits };
}

describe("recentSalesRange", () => {
  it("covers the 90 complete days ending yesterday", () => {
    expect(recentSalesRange(ASOF)).toEqual({
      startLocalDate: "2026-09-23",
      endLocalDate: "2026-12-21",
    });
  });
});

const nothingLeftOut = {
  leftOut: { inconsistentOrders: 0, stillSyncing: 0 },
  latestOrderChangeAt: null,
};

describe("summariseRecentSales", () => {
  const fullHistory = "2026-01-01";

  it("adds each day into every window that contains it", () => {
    const sales = summariseRecentSales({
      asOf: ASOF,
      variantGids: [A],
      daily: [day(A, "2026-12-12", 5), day(A, "2026-11-02", 3)],
      historyStartLocalDate: fullHistory,
      ...nothingLeftOut,
    });
    expect(sales.byVariant.get(A)).toEqual({ 30: 5, 60: 8, 90: 8 });
    expect(sales.endLocalDate).toBe("2026-12-21");
    expect(sales.windows[30]).toEqual({
      days: 30,
      startLocalDate: "2026-11-22",
      coveredDays: 30,
    });
    expect(sales.windows[60].startLocalDate).toBe("2026-10-23");
  });

  it("counts the first and last day of a window and nothing outside the range", () => {
    const sales = summariseRecentSales({
      asOf: ASOF,
      variantGids: [A],
      daily: [
        day(A, "2026-12-22", 100),
        day(A, "2026-12-21", 1),
        day(A, "2026-11-22", 2),
        day(A, "2026-11-21", 4),
        day(A, "2026-09-23", 8),
        day(A, "2026-09-22", 100),
      ],
      historyStartLocalDate: fullHistory,
      ...nothingLeftOut,
    });
    expect(sales.byVariant.get(A)).toEqual({ 30: 3, 60: 7, 90: 15 });
  });

  it("lets refunds lower a window but never below zero", () => {
    const sales = summariseRecentSales({
      asOf: ASOF,
      variantGids: [A, B],
      daily: [
        day(A, "2026-12-10", 4),
        day(A, "2026-12-11", -1),
        day(B, "2026-12-10", -2),
      ],
      historyStartLocalDate: fullHistory,
      ...nothingLeftOut,
    });
    expect(sales.byVariant.get(A)).toEqual({ 30: 3, 60: 3, 90: 3 });
    expect(sales.byVariant.get(B)).toEqual({ 30: 0, 60: 0, 90: 0 });
  });

  it("reports every asked variant, and only those", () => {
    const sales = summariseRecentSales({
      asOf: ASOF,
      variantGids: [A],
      daily: [day(B, "2026-12-10", 9)],
      historyStartLocalDate: fullHistory,
      ...nothingLeftOut,
    });
    expect([...sales.byVariant.keys()]).toEqual([A]);
    expect(sales.byVariant.get(A)).toEqual({ 30: 0, 60: 0, 90: 0 });
  });

  it("carries the orders left out and how fresh the figures are (R322-5)", () => {
    const latestOrderChangeAt = new Date("2026-12-22T09:30:00Z");
    const leftOut = { inconsistentOrders: 2, stillSyncing: 5 };
    expect(
      summariseRecentSales({
        asOf: ASOF,
        variantGids: [A],
        daily: [],
        historyStartLocalDate: fullHistory,
        leftOut,
        latestOrderChangeAt,
      }),
    ).toMatchObject({ leftOut, latestOrderChangeAt });
  });

  it("counts only the days the order history covers", () => {
    const sales = summariseRecentSales({
      asOf: ASOF,
      variantGids: [A],
      daily: [],
      historyStartLocalDate: "2026-11-12",
      ...nothingLeftOut,
    });
    expect(sales.windows[30].coveredDays).toBe(30);
    expect(sales.windows[60].coveredDays).toBe(40);
    expect(sales.windows[90].coveredDays).toBe(40);
  });

  it("covers no days without history, or when it starts after yesterday", () => {
    for (const historyStartLocalDate of [null, "2026-12-22"]) {
      const sales = summariseRecentSales({
        asOf: ASOF,
        variantGids: [A],
        daily: [],
        historyStartLocalDate,
        ...nothingLeftOut,
      });
      expect(sales.windows[30].coveredDays).toBe(0);
      expect(sales.windows[90].coveredDays).toBe(0);
    }
  });
});

describe("leftOutText", () => {
  it("says nothing when every order is counted", () => {
    expect(leftOutText({ inconsistentOrders: 0, stillSyncing: 0 })).toBeNull();
  });

  it("names the orders left out and those still syncing", () => {
    expect(leftOutText({ inconsistentOrders: 2, stillSyncing: 0 })).toBe(
      "Orders left out because Shopify's records of them contradict each other: 2.",
    );
    expect(leftOutText({ inconsistentOrders: 1, stillSyncing: 1200 })).toBe(
      "Orders left out because Shopify's records of them contradict each other: 1. Orders or sales still syncing, and so not counted yet: 1,200.",
    );
  });
});

describe("salesPace", () => {
  it("divides units by the covered days, then stock by the pace", () => {
    expect(
      salesPace({ asOf: ASOF, unitsSold: 15, coveredDays: 30, available: 20 }),
    ).toMatchObject({
      unitsPerDay: "0.50",
      daysOfStock: "40.0",
    });
    expect(
      salesPace({ asOf: ASOF, unitsSold: 10, coveredDays: 30, available: 7 }),
    ).toMatchObject({
      unitsPerDay: "0.33",
      daysOfStock: "21.0",
    });
  });

  it("uses only the days the history covers", () => {
    expect(
      salesPace({ asOf: ASOF, unitsSold: 10, coveredDays: 10, available: 5 }),
    ).toMatchObject({
      unitsPerDay: "1.00",
      daysOfStock: "5.0",
    });
  });

  it("differs from the worksheet, which divides by the whole sample, only while history is short (R322-7)", () => {
    const worksheetDays = (unitsSold: number) =>
      computeStockHealth({
        asOf: ASOF,
        available: 20,
        incoming: null,
        velocity: rational(unitsSold, 30),
        leadTime: null,
        safetyStock: null,
        manualReorderPoint: null,
        minimumQuantity: null,
      }).daysOfStock;
    const pace = (coveredDays: number) =>
      salesPace({ asOf: ASOF, unitsSold: 6, coveredDays, available: 20 });

    expect(pace(30).daysOfStock).toBe(worksheetDays(6));
    expect(pace(12)).toMatchObject({ unitsPerDay: "0.50", daysOfStock: "40.0" });
    expect(worksheetDays(6)).toBe("100.0");
  });

  it("copes with stock typed as unlimited over a slow seller (R322-3)", () => {
    expect(
      salesPace({
        asOf: ASOF,
        unitsSold: 1,
        coveredDays: 30,
        available: 9_999_999,
      }),
    ).toMatchObject({ unitsPerDay: "0.03", daysOfStock: "299999970.0" });
  });

  it("has no days of stock while the product is not selling", () => {
    expect(
      salesPace({ asOf: ASOF, unitsSold: 0, coveredDays: 30, available: 12 }),
    ).toMatchObject({
      unitsPerDay: "0.00",
      daysOfStock: null,
    });
  });

  it("is out of stock now when nothing is available", () => {
    expect(
      salesPace({ asOf: ASOF, unitsSold: 6, coveredDays: 30, available: 0 }),
    ).toMatchObject({
      unitsPerDay: "0.20",
      daysOfStock: "0.0",
    });
    expect(
      salesPace({ asOf: ASOF, unitsSold: 6, coveredDays: 30, available: -3 }),
    ).toMatchObject({
      unitsPerDay: "0.20",
      daysOfStock: "0.0",
    });
  });

  it("says nothing it cannot know", () => {
    expect(
      salesPace({ asOf: ASOF, unitsSold: 6, coveredDays: 0, available: 10 }),
    ).toMatchObject({
      unitsPerDay: null,
      daysOfStock: null,
    });
    expect(
      salesPace({ asOf: ASOF, unitsSold: 6, coveredDays: 30, available: null }),
    ).toMatchObject({
      unitsPerDay: "0.20",
      daysOfStock: null,
    });
  });

  it("explains the numbers in words", () => {
    expect(
      salesPace({ asOf: ASOF, unitsSold: 15, coveredDays: 30, available: 20 })
        .steps,
    ).toEqual([
      "15 sold ÷ 30 days = 0.50 per day.",
      "20 available ÷ 0.50 per day = 40.0 days of stock (runs out around 2027-01-31).",
    ]);
    expect(
      salesPace({ asOf: ASOF, unitsSold: 0, coveredDays: 1, available: 20 })
        .steps,
    ).toEqual([
      "0 sold ÷ 1 day = 0.00 per day.",
      "No net sales in the window, so stock isn't depleting.",
    ]);
    expect(
      salesPace({ asOf: ASOF, unitsSold: 0, coveredDays: 0, available: 20 })
        .steps,
    ).toEqual(["No order history covers these days yet."]);
  });
});

describe("soldText", () => {
  const window = (coveredDays: number) => ({
    days: 30 as const,
    startLocalDate: "2026-11-22",
    coveredDays,
  });

  it("shows the count when the history covers the whole window", () => {
    expect(soldText(12, window(30))).toBe("12");
    expect(soldText(0, window(30))).toBe("0");
  });

  it("names the covered days when only part of the window has history", () => {
    expect(soldText(5, window(12))).toBe("5 in 12\u00a0days");
    expect(soldText(0, window(1))).toBe("0 in 1\u00a0day");
  });

  it("shows a dash without any history", () => {
    expect(soldText(0, window(0))).toBe("—");
  });
});
