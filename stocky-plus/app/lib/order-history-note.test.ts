import { describe, expect, it } from "vitest";
import { orderHistoryNote } from "./order-history-note";

const days = { from: "2025-03-04", target: "2024-12-23" };

describe("orderHistoryNote", () => {
  it("says nothing until the history import has started", () => {
    expect(orderHistoryNote(null)).toBeNull();
  });

  it("names the day reached and the day it is working back to", () => {
    expect(orderHistoryNote({ ...days, progress: "filling" })).toBe(
      "Your order history goes back to Mar 4, 2025. ProPo is still adding older orders, back to Dec 23, 2024. Forecasts and reports use a day once all its orders are in.",
    );
  });

  it("names only the day reached when complete", () => {
    expect(orderHistoryNote({ ...days, progress: "complete" })).toBe(
      "Your order history goes back to Mar 4, 2025.",
    );
  });

  it("says why nothing older arrives when Shopify limits the store", () => {
    expect(orderHistoryNote({ ...days, progress: "limited" })).toBe(
      "Your order history goes back to Mar 4, 2025. Shopify does not give ProPo this store's older orders.",
    );
  });
});
