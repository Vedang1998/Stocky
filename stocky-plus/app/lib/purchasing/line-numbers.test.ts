import { describe, expect, it } from "vitest";
import { summariseRecentSales } from "../analytics/recent-sales";
import { lineSalesNumbers } from "./line-numbers";

const SHOE = "gid://shopify/ProductVariant/1";
const asOf = "2026-12-22";

function sales(historyStart: string | null, sold: Array<[string, number]>) {
  return summariseRecentSales({
    asOf,
    variantGids: [SHOE],
    daily: sold.map(([localDate, netUnits]) => ({
      variantGid: SHOE,
      localDate: localDate,
      netUnits,
    })),
    historyStartLocalDate: historyStart,
    leftOut: { inconsistentOrders: 0, stillSyncing: 0 },
    latestOrderChangeAt: null,
  });
}

describe("lineSalesNumbers", () => {
  it("works out the pace from the last 30 days and the stock everywhere", () => {
    const read = sales("2026-01-01", [
      ["2026-12-12", 15],
      ["2026-11-01", 30],
    ]);
    expect(lineSalesNumbers(read, SHOE, 12)).toMatchObject({
      sold: { 30: "15", 60: "45", 90: "45" },
      unitsPerDay: "0.50",
      daysOfStock: "24.0",
    });
  });

  it("names the days covered when the order history is short", () => {
    const read = sales("2026-12-12", [["2026-12-13", 5]]);
    const numbers = lineSalesNumbers(read, SHOE, 10);
    expect(numbers?.sold[30]).toBe("5 in 10\u00a0days");
    expect(numbers?.sold[90]).toBe("5 in 10\u00a0days");
    expect(numbers?.unitsPerDay).toBe("0.50");
  });

  it("has no numbers for a product added after the sales were read", () => {
    const read = sales("2026-01-01", []);
    expect(
      lineSalesNumbers(read, "gid://shopify/ProductVariant/2", 12),
    ).toBeNull();
  });

  it("shows no days of stock without a stock level, sales or history", () => {
    const sold = sales("2026-01-01", [["2026-12-12", 15]]);
    expect(lineSalesNumbers(sold, SHOE, null)?.daysOfStock).toBeNull();
    expect(lineSalesNumbers(sales("2026-01-01", []), SHOE, 12)).toMatchObject({
      unitsPerDay: "0.00",
      daysOfStock: null,
    });
    expect(lineSalesNumbers(sales(null, []), SHOE, 12)).toMatchObject({
      sold: { 30: "—", 60: "—", 90: "—" },
      unitsPerDay: null,
      daysOfStock: null,
    });
  });
});
