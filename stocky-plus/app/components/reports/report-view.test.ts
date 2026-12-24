import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

// The filter form needs a router; its markup is all this test reads.
vi.mock("react-router", () => ({
  Form: ({ children }: { children: unknown }) =>
    createElement("form", null, children as never),
  useNavigate: () => () => {},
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
    screenFirst: [],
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

  it("does not tell a report about records made in ProPo to wait for an import", () => {
    const base = empty();
    const out = html({
      ...base,
      report: {
        ...base.report,
        id: "stocktake-variances",
        title: "Stocktake variances",
      },
      request: {
        ...base.request,
        range: { ...base.request.range, preset: "last_365_days" },
      },
    });
    expect(out).toContain("There is nothing to report yet.");
    expect(out).not.toContain("imported");
  });

  it("says there is nothing yet, not that the dates are wrong, once the widest range is chosen", () => {
    const base = empty();
    const out = html({
      ...base,
      request: {
        ...base.request,
        range: { ...base.request.range, preset: "last_365_days" },
      },
    });
    expect(out).toContain("There is nothing to report yet.");
    expect(out).not.toContain("match these dates");
    expect(out).not.toContain("imported");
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

describe("ReportView table on a phone", () => {
  const wide = () =>
    page({
      columns: [
        { key: "name", label: "Product", kind: "text", definition: null },
        { key: "units", label: "Units", kind: "integer", definition: null },
        { key: "rev", label: "Revenue", kind: "money", definition: null },
        { key: "cost", label: "Cost", kind: "money", definition: null },
        { key: "margin", label: "Margin", kind: "percent", definition: null },
      ],
      table: {
        rows: [
          {
            key: "r1",
            cells: ["Trail Shoe", "12", "$120.00", "$70.00", "41%"],
          },
          { key: "r2", cells: ["Wool Sock", "30", "$90.00", "$30.00", "66%"] },
        ],
        totalRows: 2,
        filteredRows: 2,
        page: 1,
        pageCount: 1,
        pageSize: 50,
        sort: { key: "margin", direction: "desc" },
        tiles: [],
      },
    });

  it("keeps the sort links on a computer and adds a sort list for a phone", () => {
    const out = html(wide());
    expect(out).toContain('accessibilityLabel="Sort by Revenue, descending"');
    expect(out).toContain('label="Sort rows by"');
    expect(out).toContain('value="margin|desc"');
    expect(out).toContain("Revenue, low to high");
    expect(out).toContain("Product, ascending");
    expect(out).not.toContain("A to Z");
  });

  it("puts the report's headline figures right after the name on screen, and nothing else moves", () => {
    const base = wide();
    const heads = (out: string) =>
      [...out.matchAll(/accessibilityLabel="Sort by ([^,"]+),/g)]
        .map((m) => m[1])
        .filter((label) => label !== "Product");
    expect(heads(html(base)).slice(0, 4)).toEqual([
      "Units",
      "Revenue",
      "Cost",
      "Margin",
    ]);
    const moved = heads(
      html({ ...base, screenFirst: ["margin", "cost"] }),
    );
    expect(moved.slice(0, 4)).toEqual(["Margin", "Cost", "Units", "Revenue"]);
    // A key the report does not show is ignored.
    expect(
      heads(html({ ...base, screenFirst: ["nope"] })).slice(0, 4),
    ).toEqual(["Units", "Revenue", "Cost", "Margin"]);
  });

  it("shows the sorted column and the first two others on each phone row", () => {
    const out = html(wide());
    const phone = out.slice(out.indexOf("none, auto"));
    const [firstRow] = phone.split("More details</s-button>");
    const open = firstRow.slice(0, firstRow.indexOf('<s-box display="none">'));
    expect(open).toContain(">Margin<");
    expect(open).toContain(">Units<");
    expect(open).toContain(">Revenue<");
    expect(open).not.toContain(">Cost<");
    expect(
      firstRow.slice(firstRow.indexOf('<s-box display="none">')),
    ).toContain(">Cost<");
  });

  it("names each phone row by its first column with no photo", () => {
    const out = html(wide());
    expect(out).not.toContain("<s-thumbnail");
    expect(out).toContain("Trail Shoe");
  });

  it("words date columns oldest first and newest first", () => {
    const out = html(
      page({
        columns: [
          { key: "name", label: "Thing", kind: "text", definition: null },
          { key: "day", label: "Date", kind: "date", definition: null },
        ],
        table: { ...wide().table, rows: [{ key: "r", cells: ["A", "x"] }] },
      }),
    );
    expect(out).toContain("Date, oldest first");
    expect(out).toContain("Date, newest first");
  });

  it("writes variant and SKU under the name on every screen, and the location on a phone only", () => {
    const out = html(
      page({
        columns: [
          { key: "product", label: "Product", kind: "text", definition: null },
          { key: "variant", label: "Variant", kind: "text", definition: null },
          { key: "sku", label: "SKU", kind: "text", definition: null },
          {
            key: "location",
            label: "Location",
            kind: "text",
            definition: null,
          },
          {
            key: "onHand",
            label: "On hand",
            kind: "integer",
            definition: null,
          },
        ],
        table: {
          ...wide().table,
          sort: { key: "product", direction: "asc" },
          rows: [
            {
              key: "r",
              cells: ["Trail Shoe", "Blue / 9", "TS-9", "Main shop", "14"],
            },
          ],
        },
      }),
    );
    const computer = out.slice(0, out.indexOf("none, auto"));
    const phone = out.slice(out.indexOf("none, auto"));
    // Folded under the name, so no Variant or SKU column on a computer.
    expect(computer).toContain("Blue / 9 · TS-9");
    expect(computer).not.toContain(">Variant</s-link>");
    expect(computer).not.toContain(">SKU</s-link>");
    // Sorting by them is still possible: the pick list is above the table on a computer too.
    expect(computer).toContain('label="Sort rows by"');
    expect(computer).toContain("SKU, ascending");
    // The location keeps its column on a computer and joins the subtitle on a phone.
    expect(computer).toContain(">Location</s-link>");
    expect(computer).not.toContain("Blue / 9 · TS-9 · Main shop");
    expect(phone).toContain("Blue / 9 · TS-9 · Main shop");
    expect(phone.slice(0, phone.indexOf("More details"))).toContain(
      ">On hand<",
    );
  });

  it("keeps variant and SKU as columns when the card is not named by a product", () => {
    const out = html(
      page({
        columns: [
          {
            key: "po",
            label: "Purchase order",
            kind: "text",
            definition: null,
          },
          { key: "sku", label: "SKU", kind: "text", definition: null },
          { key: "units", label: "Units", kind: "integer", definition: null },
        ],
        table: {
          ...wide().table,
          sort: { key: "po", direction: "asc" },
          rows: [{ key: "r", cells: ["PO-1", "TS-9", "5"] }],
        },
      }),
    );
    const computer = out.slice(0, out.indexOf("none, auto"));
    expect(computer).toContain(">SKU</s-link>");
    // A PO number is short, so the name column gets no extra width.
    expect(computer).toContain('minInlineSize="0px"');
  });

  it("leaves blank variant and SKU cells out of the subtitle", () => {
    const out = html(
      page({
        columns: [
          { key: "product", label: "Product", kind: "text", definition: null },
          { key: "variant", label: "Variant", kind: "text", definition: null },
          { key: "sku", label: "SKU", kind: "text", definition: null },
          {
            key: "onHand",
            label: "On hand",
            kind: "integer",
            definition: null,
          },
        ],
        table: {
          ...wide().table,
          sort: { key: "product", direction: "asc" },
          rows: [{ key: "r", cells: ["Gift card", "—", "—", "3"] }],
        },
      }),
    );
    expect(out).not.toContain("— · —");
    expect(out).not.toContain('subdued">—');
  });
});
