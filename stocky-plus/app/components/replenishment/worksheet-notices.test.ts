import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { SalesCounted, WholeStoreSalesWarning } from "./WorksheetNotices";

const SUMMARY = {
  salesPeriod: "Nov 24, 2026 to Dec 23, 2026",
  coverage: "FULL" as const,
  historyStart: null,
  notStockedAtLocation: 0,
  excludedOrders: { test: 0, cancelled: 0, inconsistentUnits: 0, missingSalesRecords: 0 },
};

describe("a forecast for one location", () => {
  it("warns that its quantities cover the whole store's sales, and names both ways out", () => {
    const html = renderToStaticMarkup(
      createElement(WholeStoreSalesWarning, { location: "Harbor East" }),
    );
    expect(html).toContain("not only Harbor East");
    expect(html).toContain("All locations together");
    expect(html).toContain("Target stock level");
  });

  it("says beside the sales period whose sales they are", () => {
    const line = (oneLocation: boolean) =>
      renderToStaticMarkup(createElement(SalesCounted, { summary: SUMMARY, oneLocation }));
    expect(line(true)).toContain("Dec 23, 2026, for the whole store");
    expect(line(false)).not.toContain("whole store");
  });
});
