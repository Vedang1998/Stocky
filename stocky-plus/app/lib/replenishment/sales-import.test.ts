import { describe, expect, it } from "vitest";
import { salesImportOf, suggestsFromSales } from "./sales-import";
import { PARITY_METHODS } from "./types";
import { sampleWindowFor } from "./windows";

describe("what a forecast is missing", () => {
  it.each([
    ["importing", "importing", "importing"],
    ["importing", "not_started", "not_started"],
    // The import finished, but the saved numbers do not change.
    ["importing", "ready", "arrived"],
    ["not_started", "importing", "importing"],
    ["not_started", "ready", "arrived"],
    ["ready", "ready", null],
    // Complete when it was run, whatever happened to the import since.
    ["ready", "importing", null],
    // Saved by a version that did not record it.
    [undefined, "importing", "importing"],
    [undefined, "ready", null],
  ] as const)("run while %s, seen while %s: %s", (atRun, now, expected) => {
    expect(salesImportOf(atRun, now)).toBe(expected);
  });

  it("knows which methods suggest from sales: those with a sales period", () => {
    const params = {
      LAST_X_DAYS: { sampleDays: 30, suggestDays: 30 },
      CUSTOM_RANGE: { startDate: "2026-11-01", endDate: "2026-11-30", suggestDays: 30 },
      SAME_PERIOD_LAST_YEAR: { suggestDays: 30 },
      FILL_SHELVES: {},
      FILL_SHELVES_IF_BELOW_MIN: {},
      TARGET_STOCK_LEVEL: { targetQuantity: 5 },
    };
    for (const method of PARITY_METHODS) {
      const window = sampleWindowFor(
        { method, ...params[method] } as Parameters<typeof sampleWindowFor>[0],
        "2026-12-24",
      );
      expect(suggestsFromSales(method), method).toBe(window !== null);
    }
  });
});
