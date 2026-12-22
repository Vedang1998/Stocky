import { describe, expect, it } from "vitest";
import { nextAverageCost } from "./average-cost";

describe("nextAverageCost", () => {
  it("weights a delivery with the stock on hand (Stocky's example)", () => {
    // 30 units at 10, receive 15 at 8: ((10×30)+(8×15))/45 = 9.333333
    const step = nextAverageCost({ average: "10", stock: 30, quantity: 15, unitCost: "8" });
    expect(step).toEqual({ average: expect.anything(), rule: "WEIGHTED" });
    expect(step!.average.toString()).toBe("9.333333");
  });

  it("takes the delivery's cost when stock is zero", () => {
    const step = nextAverageCost({ average: "10", stock: 0, quantity: 5, unitCost: "7.5" });
    expect(step!.rule).toBe("WEIGHTED");
    expect(step!.average.toString()).toBe("7.5");
  });

  it("starts from the delivery's cost when there is no average yet", () => {
    const step = nextAverageCost({ average: null, stock: 12, quantity: 3, unitCost: "4.25" });
    expect(step!.rule).toBe("FIRST_COST");
    expect(step!.average.toString()).toBe("4.25");
  });

  it("sets the average to the delivery's cost when stock was below zero", () => {
    const step = nextAverageCost({ average: "10", stock: -4, quantity: 10, unitCost: "6" });
    expect(step!.rule).toBe("NEGATIVE_STOCK_RESET");
    expect(step!.average.toString()).toBe("6");
  });

  it("reverses a delivery back out of the average", () => {
    // 45 units at 9.333333 after the example; take the 15 at 8 back out.
    const step = nextAverageCost({ average: "9.333333", stock: 45, quantity: -15, unitCost: "8" });
    expect(step!.rule).toBe("WEIGHTED");
    expect(step!.average.toString()).toBe("10");
  });

  it("keeps the average when taking units out would leave stock below zero", () => {
    const step = nextAverageCost({ average: "10", stock: 3, quantity: -5, unitCost: "8" });
    expect(step).toEqual({ average: expect.anything(), rule: "KEPT_STOCK_WOULD_BE_NEGATIVE" });
    expect(step!.average.toString()).toBe("10");
  });

  it("keeps the average when taking units out leaves no stock", () => {
    const step = nextAverageCost({ average: "10", stock: 5, quantity: -5, unitCost: "8" });
    expect(step!.rule).toBe("KEPT_NO_STOCK_LEFT");
    expect(step!.average.toString()).toBe("10");
  });

  it("keeps the average when taking units out would make it negative", () => {
    const step = nextAverageCost({ average: "1", stock: 10, quantity: -9, unitCost: "5" });
    expect(step!.rule).toBe("KEPT_COST_WOULD_BE_NEGATIVE");
    expect(step!.average.toString()).toBe("1");
  });

  it("records nothing when units come out of a variant with no average", () => {
    expect(nextAverageCost({ average: null, stock: 5, quantity: -2, unitCost: "3" })).toBeNull();
  });

  it("counts a free delivery at zero cost", () => {
    const step = nextAverageCost({ average: "10", stock: 10, quantity: 10, unitCost: "0" });
    expect(step!.average.toString()).toBe("5");
  });

  it("refuses fractional quantities, zero quantity and negative cost", () => {
    expect(() => nextAverageCost({ average: "1", stock: 1, quantity: 0, unitCost: "1" })).toThrow(RangeError);
    expect(() => nextAverageCost({ average: "1", stock: 1.5, quantity: 1, unitCost: "1" })).toThrow(RangeError);
    expect(() => nextAverageCost({ average: "1", stock: 1, quantity: 1, unitCost: "-1" })).toThrow(RangeError);
  });
});
