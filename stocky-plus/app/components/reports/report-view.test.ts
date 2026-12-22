import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

// The filter form needs a router; its markup is all this test reads.
vi.mock("react-router", () => ({
  Form: ({ children }: { children: unknown }) =>
    createElement("form", null, children as never),
}));

import type { ReportPage } from "../../lib/reports/registry.server";
import { ReportView } from "./ReportView";

function page(overrides: Partial<ReportPage> = {}): ReportPage {
  return {
    report: {
      id: "x",
      title: "Example report",
      description: "What this report shows.",
      group: "Sales",
      usesDateRange: true,
      options: [],
    },
    request: {
      range: {
        preset: "last_30_days",
        startLocalDate: "2026-11-22",
        endLocalDate: "2026-12-21",
      },
      options: {},
    },
    view: {
      search: "",
      facets: {},
      sortKey: null,
      sortDirection: null,
      page: 1,
    },
    problems: [],
    columns: [{ key: "a", label: "Thing", kind: "text", definition: null }],
    facets: [],
    table: {
      rows: [{ key: "r1", cells: ["Row one"] }],
      totalRows: 1,
      filteredRows: 1,
      page: 1,
      pageCount: 1,
      pageSize: 50,
      sort: { key: "a", direction: "asc" },
      tiles: [{ label: "Net units", value: "12" }],
    },
    searchLabels: ["Thing"],
    notices: [],
    methodNotes: ["A method note."],
    freshness: "Reflects Shopify changes up to 21 Dec 2026.",
    timeZone: "America/New_York",
    exportRowLimit: 5000,
    ...overrides,
  };
}

const html = (p: ReportPage) =>
  renderToStaticMarkup(createElement(ReportView, { page: p }));

describe("ReportView order", () => {
  it("puts every notice, whatever its tone, and range problems above the totals", () => {
    const out = html(
      page({
        problems: ["Range was shortened."],
        notices: [
          {
            tone: "info",
            heading: "Measured over the saved days only",
            body: "b",
          },
          { tone: "warning", heading: "Orders are left out", body: "b" },
          { tone: "critical", heading: "History not imported", body: "b" },
        ],
      }),
    );
    const totals = out.indexOf("Totals");
    expect(totals).toBeGreaterThan(-1);
    for (const heading of [
      "Range was shortened.",
      "Measured over the saved days only",
      "Orders are left out",
      "History not imported",
    ]) {
      const at = out.indexOf(heading);
      expect(at, heading).toBeGreaterThan(-1);
      expect(at, heading).toBeLessThan(totals);
    }
  });

  it("shows the totals before the filters, the filters before the table", () => {
    const out = html(page());
    const totals = out.indexOf("Totals");
    const filters = out.indexOf("Date range");
    const table = out.indexOf("Row one");
    expect(totals).toBeGreaterThan(-1);
    expect(filters).toBeGreaterThan(totals);
    expect(table).toBeGreaterThan(filters);
  });

  it("keeps the explanation after the table", () => {
    const out = html(page());
    expect(out.indexOf("About this report")).toBeGreaterThan(
      out.indexOf("Row one"),
    );
  });

  it("states the time zone with and without a date range", () => {
    expect(html(page())).toContain("America/New_York time");
    const live = page({
      report: { ...page().report, usesDateRange: false },
    });
    expect(html(live)).toContain("America/New_York time");
  });
});

describe("ReportView empty states", () => {
  const empty = (overrides: Partial<ReportPage> = {}) =>
    page({
      table: {
        ...page().table,
        rows: [],
        totalRows: 0,
        filteredRows: 0,
      },
      ...overrides,
    });

  it("offers the last 365 days on a date range report", () => {
    const out = html(empty());
    expect(out).toContain("Nothing to show yet");
    expect(out).toContain("Show the last 365 days");
    expect(out).toContain("range=last_365_days");
  });

  it("does not offer a longer range where it cannot help", () => {
    const out = html(
      empty({
        report: {
          ...page().report,
          empty: { text: "Pick a saved day.", widenRange: false },
        },
      }),
    );
    expect(out).toContain("Pick a saved day.");
    expect(out).not.toContain("Show the last 365 days");
  });

  it("uses a report's own empty text", () => {
    const out = html(
      empty({
        report: {
          ...page().report,
          usesDateRange: false,
          empty: { text: "Run a forecast first." },
        },
      }),
    );
    expect(out).toContain("Run a forecast first.");
    expect(out).not.toContain("next sync");
  });
});
