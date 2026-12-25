import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { SalesFrom } from "../../lib/replenishment/types";
import { MostlyOnlineWarning, SalesCounted, WholeStoreSalesWarning } from "./WorksheetNotices";

const SUMMARY = {
  salesPeriod: "Nov 24, 2026 to Dec 23, 2026",
  netUnits: 24,
  salesNotCounted: { withoutLocation: 21, atOtherLocations: 16 },
  coverage: "FULL" as const,
  historyStart: null,
  notStockedAtLocation: 0,
  excludedOrders: { test: 0, cancelled: 0, inconsistentUnits: 0, missingSalesRecords: 0 },
};

const line = (salesFrom: SalesFrom | null, summary = SUMMARY) =>
  renderToStaticMarkup(createElement(SalesCounted, { summary, salesFrom }));
const warning = (withoutLocation: number, netUnits: number | null = 24) =>
  renderToStaticMarkup(
    createElement(MostlyOnlineWarning, {
      location: "Main Street",
      summary: { ...SUMMARY, netUnits, salesNotCounted: { withoutLocation, atOtherLocations: 0 } },
    }),
  );

describe("a forecast for one location", () => {
  it("names what it counted and what it left out, with the number of units", () => {
    const html = line("LOCATION");
    expect(html).toContain("Sales counted: this location only, 24 units");
    expect(html).toContain("Not counted: 21 units sold online or without a store location");
    expect(html).toContain("Not counted: 16 units sold at other locations");
  });

  it("adds nothing for all locations together", () => {
    const html = renderToStaticMarkup(
      createElement(SalesCounted, {
        summary: { ...SUMMARY, salesNotCounted: null },
        salesFrom: null,
      }),
    );
    expect(html).not.toContain("ounted:");
  });

  it("explains a low suggestion when most units sold without a store location", () => {
    expect(warning(21)).toBe("");
    expect(warning(0, 0)).toBe("");
    expect(warning(24)).toContain("24 units were sold online or without a store location");
    expect(warning(1, 0)).toContain("1 unit was sold online or without a store location");
  });

  it("warns when the quantities cover the whole store's sales, and names both ways out", () => {
    const html = renderToStaticMarkup(
      createElement(WholeStoreSalesWarning, { location: "Harbor East" }),
    );
    expect(html).toContain("All locations together");
    expect(html).toContain("Only sales made at this location");
  });
});
