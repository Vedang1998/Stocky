import { describe, expect, it } from "vitest";
import type { SalesHistory } from "../analytics/sales-history.server";
import { salesInPlan } from "./location-sales";

const MAIN = "gid://shopify/Location/301";
const EAST = "gid://shopify/Location/303";

const SOLD: Array<{ order: string; at: string | null; variant: string; units: number }> = [
  { order: "till-1", at: MAIN, variant: "soy", units: 3 },
  // Returned on a later day: an event of the same order.
  { order: "till-1", at: MAIN, variant: "soy", units: -1 },
  { order: "till-2", at: EAST, variant: "soy", units: 4 },
  { order: "web-1", at: null, variant: "soy", units: 5 },
  { order: "web-2", at: null, variant: "towel", units: 2 },
];

const history = {
  events: SOLD.map(({ order, variant, units }) => ({ orderGid: order, variantGid: variant, units })),
  orders: new Map(SOLD.map(({ order, at }) => [order, { retailLocationGid: at }])),
} as unknown as SalesHistory;

const units = (plan: ReturnType<typeof salesInPlan>) =>
  plan.events.reduce((total, event) => total + event.units, 0);

describe("salesInPlan", () => {
  it("counts a location's own sales less their returns, and names every other unit", () => {
    const plan = salesInPlan(history, MAIN, "LOCATION");
    expect(units(plan)).toBe(2);
    expect(plan.notCounted).toEqual({ withoutLocation: 7, atOtherLocations: 4 });
    expect(Object.fromEntries(plan.withoutLocation)).toEqual({ soy: 5, towel: 2 });
  });

  it("adds sales without a store location when asked, never another location's", () => {
    const plan = salesInPlan(history, MAIN, "LOCATION_AND_ONLINE");
    expect(units(plan)).toBe(9);
    expect(plan.notCounted).toEqual({ withoutLocation: 0, atOtherLocations: 4 });
  });

  it("covers every sale once when one location also counts online sales", () => {
    const main = units(salesInPlan(history, MAIN, "LOCATION_AND_ONLINE"));
    const east = units(salesInPlan(history, EAST, "LOCATION"));
    expect(main + east).toBe(13);
  });

  it.each([
    ["SHOP", "LOCATION"],
    [MAIN, "WHOLE_STORE"],
  ] as const)("counts every sale for %s with %s", (scopeKey, salesFrom) => {
    const plan = salesInPlan(history, scopeKey, salesFrom);
    expect(units(plan)).toBe(13);
    expect(plan.notCounted).toBeNull();
  });
});
