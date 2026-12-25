import { describe, expect, it } from "vitest";
import { INITIAL_DEFAULTS } from "../settings.server";
import {
  choiceOf,
  forecastAge,
  forecastSettings,
  liveChoiceSearch,
  newestForecast,
  parseLiveChoice,
  type LiveChoice,
} from "./live";
import type { WorksheetSettings } from "./settings";

const MAIN = "gid://shopify/Location/1";
const ALL: LiveChoice = { scopeKey: "SHOP", supplierId: null, vendor: null };

function settings(overrides: Partial<WorksheetSettings> = {}): WorksheetSettings {
  return {
    params: { method: "LAST_X_DAYS", sampleDays: 60, suggestDays: 45 },
    scopeKey: "SHOP",
    incomingSource: "SHOPIFY_INCOMING",
    rounding: { applyMinimumOrderQuantity: true, roundUpToPackSize: false },
    selection: { vendor: null, productType: null, supplierId: null },
    ...overrides,
  };
}

const header = (id: string, own: Partial<WorksheetSettings> | null) => ({
  id,
  scopeKey: own?.scopeKey ?? "SHOP",
  settings: own ? settings(own) : null,
});

describe("the choice in the URL", () => {
  it("names nothing when no location or products are given", () => {
    expect(parseLiveChoice(new URLSearchParams())).toBeNull();
  });

  it("reads a location, a supplier or a vendor, and a supplier wins over a vendor", () => {
    expect(parseLiveChoice(new URLSearchParams({ scope: MAIN, vendor: "Acme" }))).toEqual({
      scopeKey: MAIN,
      supplierId: null,
      vendor: "Acme",
    });
    expect(parseLiveChoice(new URLSearchParams({ supplier: "sup_1", vendor: "Acme" }))).toEqual({
      scopeKey: "SHOP",
      supplierId: "sup_1",
      vendor: null,
    });
  });

  it("falls back to all locations for a location that is not one", () => {
    expect(parseLiveChoice(new URLSearchParams({ scope: "elsewhere", vendor: "Acme" }))).toEqual({
      scopeKey: "SHOP",
      supplierId: null,
      vendor: "Acme",
    });
  });

  it("ignores blank and overlong values", () => {
    expect(parseLiveChoice(new URLSearchParams({ vendor: "  " }))).toBeNull();
    expect(parseLiveChoice(new URLSearchParams({ vendor: "x".repeat(256) }))).toBeNull();
  });

  it("writes a choice back so that reading it gives the same choice", () => {
    const choice = { scopeKey: MAIN, supplierId: "sup_1", vendor: null };
    expect(parseLiveChoice(liveChoiceSearch(choice))).toEqual(choice);
    // All locations with all products is a choice too, not "nothing chosen".
    expect(parseLiveChoice(liveChoiceSearch(ALL))).toEqual(ALL);
  });
});

describe("which forecast is shown", () => {
  const headers = [
    header("newest-vendor", { selection: { vendor: "Acme", productType: null, supplierId: null } }),
    header("main-all", { scopeKey: MAIN }),
    header("by-type", { selection: { vendor: null, productType: "Wine", supplierId: null } }),
    header("unreadable", null),
    header("shop-all", {}),
  ];

  it("shows the newest forecast of any kind when nothing is chosen", () => {
    expect(newestForecast(headers, null)?.id).toBe("newest-vendor");
  });

  it("shows the newest forecast for exactly the chosen location and products", () => {
    expect(newestForecast(headers, ALL)?.id).toBe("shop-all");
    expect(newestForecast(headers, { ...ALL, scopeKey: MAIN })?.id).toBe("main-all");
    expect(newestForecast(headers, { ...ALL, vendor: "Acme" })?.id).toBe("newest-vendor");
    expect(newestForecast(headers, { ...ALL, supplierId: "sup_9" })).toBeNull();
  });

  it("never matches a forecast filtered by product type or one it can't read", () => {
    expect(choiceOf(headers[2])).toBeNull();
    expect(choiceOf(headers[3])).toBeNull();
  });

  it("never takes one vendor's part of a supplier for the whole supplier", () => {
    const part = header("part", {
      selection: { vendor: "Merlot House", productType: null, supplierId: "sup_1" },
    });
    expect(choiceOf(part)).toBeNull();
    expect(newestForecast([part], { ...ALL, supplierId: "sup_1" })).toBeNull();
    expect(newestForecast([part], { ...ALL, vendor: "Merlot House" })).toBeNull();
  });

  it("has nothing to show for a shop without forecasts", () => {
    expect(newestForecast([], null)).toBeNull();
  });
});

describe("what Run forecast runs", () => {
  it("keeps the shown forecast's method and rules for the chosen location and products", () => {
    const base = settings({ selection: { vendor: null, productType: "Wine", supplierId: null } });
    expect(
      forecastSettings(base, INITIAL_DEFAULTS, {
        scopeKey: MAIN,
        supplierId: "sup_1",
        vendor: null,
      }),
    ).toEqual({
      ...base,
      scopeKey: MAIN,
      salesFrom: "LOCATION",
      selection: { vendor: null, productType: null, supplierId: "sup_1" },
    });
  });

  it("keeps the sales a location's own forecast counts, and starts another location anew", () => {
    const online = settings({ scopeKey: MAIN, salesFrom: "LOCATION_AND_ONLINE" });
    const counted = (scopeKey: string, base: WorksheetSettings | null = online) =>
      forecastSettings(base, INITIAL_DEFAULTS, { ...ALL, scopeKey })?.salesFrom;
    expect(counted(MAIN)).toBe("LOCATION_AND_ONLINE");
    expect(counted("gid://shopify/Location/2")).toBe("LOCATION");
    expect(counted("SHOP")).toBeUndefined();
    expect(counted(MAIN, null)).toBe("LOCATION");
    // The only location of a store ships its online orders.
    expect(
      forecastSettings(null, INITIAL_DEFAULTS, { ...ALL, scopeKey: MAIN }, "WHOLE_STORE")?.salesFrom,
    ).toBe("WHOLE_STORE");
  });

  it("uses the shop's defaults when no forecast is shown", () => {
    const defaults = {
      ...INITIAL_DEFAULTS,
      defaultMethod: "LAST_X_DAYS" as const,
      sampleDays: 90,
      suggestDays: 30,
      roundUpToPackSize: true,
    };
    expect(forecastSettings(null, defaults, { ...ALL, vendor: "Acme" })).toEqual({
      params: { method: "LAST_X_DAYS", sampleDays: 90, suggestDays: 30 },
      scopeKey: "SHOP",
      incomingSource: defaults.incomingSource,
      rounding: {
        applyMinimumOrderQuantity: defaults.applyMinimumOrderQuantity,
        roundUpToPackSize: true,
      },
      selection: { vendor: "Acme", productType: null, supplierId: null },
    });
  });

  it.each([
    ["SAME_PERIOD_LAST_YEAR", { method: "SAME_PERIOD_LAST_YEAR", suggestDays: 30 }],
    ["FILL_SHELVES", { method: "FILL_SHELVES" }],
    ["FILL_SHELVES_IF_BELOW_MIN", { method: "FILL_SHELVES_IF_BELOW_MIN" }],
    ["TARGET_STOCK_LEVEL", { method: "TARGET_STOCK_LEVEL", targetQuantity: 12 }],
  ] as const)("runs the default method %s", (defaultMethod, params) => {
    const defaults = { ...INITIAL_DEFAULTS, defaultMethod, suggestDays: 30, targetQuantity: 12 };
    expect(forecastSettings(null, defaults, ALL)?.params).toEqual(params);
  });

  it("can't run a default target stock level that has no target", () => {
    const defaults = {
      ...INITIAL_DEFAULTS,
      defaultMethod: "TARGET_STOCK_LEVEL" as const,
      targetQuantity: null,
    };
    expect(forecastSettings(null, defaults, ALL)).toBeNull();
  });
});

describe("how old a forecast is", () => {
  it("is current on the day it was run", () => {
    expect(forecastAge("2026-12-22", "2026-12-22")).toEqual({
      label: "today",
      badge: "Today",
      stale: false,
    });
  });

  it("is out of date from the next day", () => {
    expect(forecastAge("2026-12-21", "2026-12-22")).toEqual({
      label: "yesterday",
      badge: "Yesterday",
      stale: true,
    });
    expect(forecastAge("2026-12-01", "2026-12-22")).toEqual({
      label: "21 days ago",
      badge: "21 days ago",
      stale: true,
    });
  });

  it("never reads as from the future when clocks disagree", () => {
    expect(forecastAge("2026-12-23", "2026-12-22").label).toBe("today");
  });
});
