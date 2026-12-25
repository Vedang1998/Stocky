import { describe, expect, it } from "vitest";
import { RESERVED_QUERY_KEYS, type ReportViewRequest } from "./params";
import { FACET_NONE } from "./present";
import {
  REPORT_GROUPS,
  dropUnknownFacetValues,
  findReport,
  freshnessOf,
  ignoredFilterNotices,
  listReports,
} from "./registry.server";

// Query keys Shopify adds to embedded app URLs.
const SHOPIFY_QUERY_KEYS = [
  "shop",
  "host",
  "embedded",
  "hmac",
  "id_token",
  "locale",
  "session",
  "timestamp",
];

describe("report registry", () => {
  const reports = listReports();

  it("offers the Stocky-parity reports", () => {
    expect(reports.map((report) => report.id)).toEqual([
      "best-sellers",
      "sales-by-variant",
      "sales-by-product",
      "sales-by-vendor",
      "sale-items",
      "orders",
      "sales-statistics",
      "gross-profit",
      "forecast-accuracy",
      "abc-analysis",
      "stock-on-hand",
      "stock-history",
      "stock-on-date",
      "dead-stock",
      "sell-through",
      "overstock",
      "transfers",
      "stocktake-variances",
      "inventory-adjustments",
      "purchase-orders",
      "purchase-order-items",
      "receiving",
      "low-stock",
      "suppliers",
      "lead-times",
      "cost-changes",
      "data-quality",
      "count-accuracy",
      "stockout-days",
      "inventory-turns",
    ]);
  });

  it("gives every report a unique, URL-safe id and a listed group", () => {
    const ids = reports.map((report) => report.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const report of reports) {
      expect(report.id).toMatch(/^[a-z][a-z-]*[a-z]$/);
      expect(REPORT_GROUPS).toContain(report.group);
      expect(report.title).not.toBe("");
      expect(report.description).not.toBe("");
    }
  });

  it("leaves no group empty, so the Reports home never shows a bare heading", () => {
    for (const group of REPORT_GROUPS) {
      const inGroup = reports.filter((report) => report.group === group);
      expect(inGroup.length).toBeGreaterThan(0);
    }
  });

  it("words the empty states of Low stock and Stock on a past date for every way they come up", () => {
    const lowStock = findReport("low-stock")?.empty;
    // A shop with a worksheet and nothing low is also empty.
    expect(lowStock?.text).toContain("Nothing is low or out of stock");
    expect(lowStock?.text).toContain("If you have not made one yet");
    const onDate = findReport("stock-on-date")?.empty;
    expect(onDate?.widenRange).toBe(false);
    expect(onDate?.text).toContain("already ended");
  });

  it("keeps report options clear of the engine's and Shopify's query keys", () => {
    const taken = new Set<string>([
      ...RESERVED_QUERY_KEYS,
      ...SHOPIFY_QUERY_KEYS,
    ]);
    for (const report of reports) {
      for (const option of report.options) {
        expect(taken.has(option.key), `${report.id}.${option.key}`).toBe(false);
        expect(option.choices.map((choice) => choice.value)).toContain(
          option.defaultValue,
        );
      }
    }
  });

  it("finds a report by id and nothing else", () => {
    expect(findReport("dead-stock")?.title).toBe("Dead stock");
    expect(findReport("Dead-Stock")).toBeNull();
    expect(findReport("toString")).toBeNull();
    expect(findReport(undefined)).toBeNull();
  });
});

describe("filters that match nothing", () => {
  const data = {
    rows: [{ vendor: "Northwind" }, { vendor: null }],
    facets: [
      {
        key: "vendor",
        label: "Vendor",
        value: (row: { vendor: string | null }) => row.vendor,
      },
    ],
  };
  const view = (vendor: string): ReportViewRequest => ({
    search: "",
    facets: { vendor },
    sortKey: null,
    sortDirection: null,
    page: 1,
  });

  it("keeps a value that some row has, and the choice for rows with none", () => {
    for (const vendor of ["Northwind", FACET_NONE]) {
      expect(dropUnknownFacetValues(data, view(vendor))).toEqual({
        view: view(vendor),
        ignored: [],
      });
    }
  });

  it("drops a value no row has and names the filter", () => {
    const result = dropUnknownFacetValues(data, view("All"));
    expect(result.view.facets).toEqual({});
    expect(result.ignored).toEqual(["Vendor"]);
    expect(ignoredFilterNotices(result.ignored)).toEqual([
      {
        tone: "info",
        heading: "A filter was not applied",
        body: "Vendor did not match anything in this report, so it was ignored.",
      },
    ]);
  });

  it("shows no notice when nothing was ignored", () => {
    expect(ignoredFilterNotices([])).toEqual([]);
  });
});

describe("freshnessOf", () => {
  const zone = "America/New_York";

  it("uses the report's own sentence when nothing has a date", () => {
    expect(
      freshnessOf(
        {
          dataAsOf: null,
          noDataNote: "There is no replenishment worksheet yet.",
        },
        null,
        zone,
      ),
    ).toBe("There is no replenishment worksheet yet.");
  });

  it("keeps the sync sentence for a report without its own", () => {
    expect(freshnessOf({ dataAsOf: null }, null, zone)).toBe(
      "No Shopify data has been synced for this report yet.",
    );
  });

  it("ignores the report's own sentence once there is a date", () => {
    expect(
      freshnessOf(
        {
          dataAsOf: new Date("2026-11-09T15:00:00Z"),
          noDataNote: "There is no replenishment worksheet yet.",
        },
        null,
        zone,
      ),
    ).toBe("Includes Shopify changes up to Nov 9, 2026, 10:00 AM EST.");
  });
});
