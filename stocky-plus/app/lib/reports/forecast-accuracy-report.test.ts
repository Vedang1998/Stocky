import { describe, expect, it } from "vitest";
import { buildForecastAccuracyReport } from "./forecast-accuracy-report";
import type { ReportViewRequest } from "./params";
import { tablePage } from "./present";
import {
  catalogVariant,
  coverage,
  salesHistory,
  salesInput,
  unitEvent,
} from "./test-fixtures";

const VIEW: ReportViewRequest = {
  search: "",
  facets: {},
  sortKey: null,
  sortDirection: null,
  page: 1,
};

const CATALOG = [
  catalogVariant(1, { productTitle: "Steady" }),
  catalogVariant(2, { productTitle: "Surge" }),
  catalogVariant(3, { productTitle: "Faded" }),
  catalogVariant(4, { productTitle: "Returned" }),
];

// Range 2026-11-11..2026-11-20 (10 days); 10-day sample 2026-11-01..2026-11-10.
const EVENTS = [
  unitEvent({ variant: 1, order: 1, localDate: "2026-11-03", units: 10 }),
  unitEvent({ variant: 1, order: 2, localDate: "2026-11-15", units: 10 }),
  unitEvent({ variant: 2, order: 3, localDate: "2026-11-05", units: 5 }),
  unitEvent({ variant: 2, order: 4, localDate: "2026-11-12", units: 20 }),
  unitEvent({ variant: 3, order: 5, localDate: "2026-11-06", units: 8 }),
  unitEvent({ variant: 4, order: 6, localDate: "2026-11-14", units: 3 }),
  unitEvent({
    variant: 4,
    order: 6,
    localDate: "2026-11-14",
    kind: "REFUNDED",
    units: -3,
  }),
  // Before the sample window: must not count.
  unitEvent({ variant: 3, order: 7, localDate: "2026-10-20", units: 99 }),
];

function build(
  overrides: { today?: string; coverage?: Parameters<typeof coverage>[0] } = {},
) {
  return buildForecastAccuracyReport({
    ...salesInput(
      salesHistory({
        events: EVENTS,
        startLocalDate: "2026-11-01",
        endLocalDate: "2026-11-20",
        coverage: overrides.coverage,
      }),
      CATALOG,
    ),
    rangeStart: "2026-11-11",
    rangeEnd: "2026-11-20",
    sampleDays: 10,
    today: overrides.today ?? "2026-12-01",
  });
}

const byProduct = (data: ReturnType<typeof build>) =>
  Object.fromEntries(data.rows.map((r) => [r.info.product, r]));

describe("buildForecastAccuracyReport", () => {
  it("forecasts the sample's daily average over the range's days", () => {
    const rows = byProduct(build());
    expect(rows.Steady).toMatchObject({
      sampleUnits: 10,
      forecast: 10,
      actual: 10,
      error: 0,
    });
    expect(rows.Surge).toMatchObject({
      sampleUnits: 5,
      forecast: 5,
      actual: 20,
      error: -15,
    });
    expect(rows.Surge.absolutePercentError?.toFixed(2)).toBe("0.75");
  });

  it("over-forecasts a variant that stopped selling and gives no percent error", () => {
    const rows = byProduct(build());
    expect(rows.Faded).toMatchObject({ forecast: 8, actual: 0, error: 8 });
    expect(rows.Faded.absolutePercentError).toBeNull();
  });

  it("ignores sales before the sample window and nets out returns", () => {
    const rows = byProduct(build());
    expect(rows.Faded.sampleUnits).toBe(8);
    expect(rows.Returned).toBeUndefined();
  });

  it("rounds a fractional forecast half up to whole units", () => {
    const data = buildForecastAccuracyReport({
      ...salesInput(
        salesHistory({
          events: [
            unitEvent({
              variant: 1,
              order: 1,
              localDate: "2026-11-03",
              units: 5,
            }),
          ],
          startLocalDate: "2026-11-01",
          endLocalDate: "2026-11-15",
        }),
        CATALOG,
      ),
      rangeStart: "2026-11-11",
      rangeEnd: "2026-11-15",
      sampleDays: 10,
      today: "2026-12-01",
    });
    // 5 ÷ 10 × 5 days = 2.5 → 3
    expect(data.rows[0].forecast).toBe(3);
  });

  it("totals weighted error and bias over the rows shown", () => {
    const tiles = Object.fromEntries(
      tablePage(build(), VIEW, "USD").tiles.map((t) => [t.label, t.value]),
    );
    // forecast 10+5+8=23, actual 10+20+0=30, |errors| 0+15+8=23
    expect(tiles["Forecast units"]).toBe("23");
    expect(tiles["Actual units"]).toBe("30");
    expect(tiles["Weighted error"]).toBe("76.67%");
    expect(tiles["Bias"]).toBe("-23.33%");
  });

  it("warns when the range is not over", () => {
    const headings = (today: string) =>
      build({ today }).notices.map((n) => n.heading);
    expect(headings("2026-11-18")).toContain("The range is not over yet");
    expect(headings("2026-12-01")).not.toContain("The range is not over yet");
  });

  it("warns when the sample period starts before the imported history", () => {
    expect(
      build({ coverage: { startsBeforeCoverage: true } }).notices.map(
        (n) => n.heading,
      ),
    ).toContain(
      "Part of the sample period is before your imported order history",
    );
  });

  it("names both sides when the range itself starts before the history", () => {
    const headings = build({
      coverage: {
        startsBeforeCoverage: true,
        historyStartLocalDate: "2026-11-15",
      },
    }).notices.map((n) => n.heading);
    expect(headings).toContain(
      "Part of the range and its sample period are before your imported order history",
    );
  });
});
