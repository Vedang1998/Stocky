import { describe, expect, it } from "vitest";
import type { CatalogVariant } from "../analytics/catalog.server";
import { Decimal } from "../analytics/money";
import { buildDataQualityReport } from "./data-quality-report";
import type { ReportViewRequest } from "./params";
import { tablePage } from "./present";
import { catalogVariant, cellsByColumn, variantGid } from "./test-fixtures";
import type { ReportData } from "./types";

const VIEW: ReportViewRequest = {
  search: "",
  facets: {},
  sortKey: null,
  sortDirection: null,
  page: 1,
};

/** A variant with nothing wrong. */
function clean(n: number, overrides: Partial<CatalogVariant> = {}) {
  return catalogVariant(n, { barcode: `BAR-${n}`, ...overrides });
}

function rowsOf<Row>(data: ReportData<Row>) {
  return new Map(
    data.rows.map((row) => [data.rowKey(row), cellsByColumn(data, row)]),
  );
}

function build(catalog: CatalogVariant[]) {
  return buildDataQualityReport({ catalog });
}

describe("buildDataQualityReport", () => {
  it("lists only variants with a problem", () => {
    const rows = rowsOf(build([clean(1), clean(2, { barcode: null })]));
    expect([...rows.keys()]).toEqual([variantGid(2)]);
    expect(rows.get(variantGid(2))).toMatchObject({
      barcodeCheck: "Missing",
      skuCheck: "OK",
      vendorCheck: "OK",
      costCheck: "OK",
      problems: 1,
    });
  });

  it("flags a missing or blank SKU and vendor", () => {
    const rows = rowsOf(
      build([clean(1, { sku: "  ", vendor: null }), clean(2, { sku: null })]),
    );
    expect(rows.get(variantGid(1))).toMatchObject({
      skuCheck: "Missing",
      vendorCheck: "Missing",
      problems: 2,
    });
    expect(rows.get(variantGid(2))?.skuCheck).toBe("Missing");
  });

  it("flags every variant that shares a SKU, ignoring capitals and spaces", () => {
    const rows = rowsOf(
      build([
        clean(1, { sku: "ABC-1" }),
        clean(2, { sku: " abc-1 " }),
        clean(3, { sku: "ABC-2" }),
      ]),
    );
    expect(rows.get(variantGid(1))?.skuCheck).toBe("Duplicate");
    expect(rows.get(variantGid(2))?.skuCheck).toBe("Duplicate");
    expect(rows.has(variantGid(3))).toBe(false);
  });

  it("leaves draft and archived products out, including from the duplicate check", () => {
    const data = build([
      clean(1, { sku: "SAME" }),
      clean(2, { sku: "SAME", productStatus: "ARCHIVED" }),
      clean(3, { productStatus: "DRAFT", barcode: null }),
    ]);
    expect(data.rows).toEqual([]);
    const tiles = Object.fromEntries(
      tablePage(data, VIEW, "USD").tiles.map((t) => [t.label, t.value]),
    );
    expect(tiles["Variants checked"]).toBe("1");
  });

  it("flags a missing or zero cost, and treats an unreadable cost as unknown, not a problem", () => {
    const data = build([
      clean(1, { unitCost: null, unitCostAccess: "NULL" }),
      clean(2, { unitCost: new Decimal("0") }),
      clean(3, { unitCost: null, unitCostAccess: "OMITTED_NO_PERMISSION" }),
      clean(4, { unitCost: null, unitCostAccess: null }),
    ]);
    const rows = rowsOf(data);
    expect(rows.get(variantGid(1))?.costCheck).toBe("Missing");
    expect(rows.get(variantGid(2))?.costCheck).toBe("Zero");
    expect(rows.has(variantGid(3))).toBe(false);
    expect(rows.has(variantGid(4))).toBe(false);
    expect(data.notices).toHaveLength(1);
    expect(data.notices[0]?.body).toContain("2 variants have");
  });

  it("shows no notice when every cost could be read", () => {
    expect(build([clean(1)]).notices).toEqual([]);
  });

  it("counts problems across all four checks", () => {
    const rows = rowsOf(
      build([
        clean(1, {
          sku: null,
          barcode: null,
          vendor: null,
          unitCost: null,
          unitCostAccess: "NULL",
        }),
      ]),
    );
    expect(rows.get(variantGid(1))?.problems).toBe(4);
  });

  it("filters by check and totals the tiles", () => {
    const data = build([
      clean(1, { unitCost: null, unitCostAccess: "NULL" }),
      clean(2, { barcode: null }),
    ]);
    const page = tablePage(
      data,
      { ...VIEW, facets: { cost: "Missing" } },
      "USD",
    );
    expect(page.rows).toHaveLength(1);
    const tiles = Object.fromEntries(
      tablePage(data, VIEW, "USD").tiles.map((t) => [t.label, t.value]),
    );
    expect(tiles["With problems"]).toBe("2");
    expect(tiles["Missing cost"]).toBe("1");
    expect(tiles["Duplicate SKUs"]).toBe("0");
  });

  it("reports the latest Shopify change it read", () => {
    const data = build([
      clean(1, { shopifyUpdatedAt: new Date("2026-12-01T10:00:00Z") }),
      clean(2, { shopifyUpdatedAt: new Date("2026-12-05T10:00:00Z") }),
    ]);
    expect(data.dataAsOf).toEqual(new Date("2026-12-05T10:00:00Z"));
    const withDraft = build([
      clean(1, { shopifyUpdatedAt: new Date("2026-12-01T10:00:00Z") }),
      clean(2, {
        productStatus: "DRAFT",
        shopifyUpdatedAt: new Date("2026-12-09T10:00:00Z"),
      }),
    ]);
    expect(withDraft.dataAsOf).toEqual(new Date("2026-12-01T10:00:00Z"));
  });
});
