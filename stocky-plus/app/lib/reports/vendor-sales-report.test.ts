import { describe, expect, it } from "vitest";
import type { ReportViewRequest } from "./params";
import { tablePage } from "./present";
import {
  catalogVariant,
  cellsByColumn,
  salesHistory,
  salesInput,
  unitEvent,
} from "./test-fixtures";
import { buildVendorSalesReport } from "./vendor-sales-report";

const VIEW: ReportViewRequest = {
  search: "",
  facets: {},
  sortKey: null,
  sortDirection: null,
  page: 1,
};

const CATALOG = [
  catalogVariant(1, { productTitle: "Trail Shoe", vendor: "Northwind" }),
  catalogVariant(2, { productTitle: "Trail Boot", vendor: "Northwind" }),
  catalogVariant(3, { productTitle: "Laces", vendor: "Acme" }),
  catalogVariant(4, { productTitle: "Mystery", vendor: null }),
];

function build(extra: ReturnType<typeof unitEvent>[] = []) {
  return buildVendorSalesReport(
    salesInput(
      salesHistory({
        events: [
          // Order 1 holds two Northwind variants and one Acme variant.
          unitEvent({
            variant: 1,
            order: 1,
            localDate: "2026-11-01",
            units: 3,
          }),
          unitEvent({
            variant: 2,
            order: 1,
            localDate: "2026-11-01",
            units: 1,
            unitPrice: "40.00",
          }),
          unitEvent({
            variant: 3,
            order: 1,
            localDate: "2026-11-01",
            units: 2,
            unitPrice: "5.00",
          }),
          unitEvent({
            variant: 1,
            order: 2,
            localDate: "2026-11-02",
            units: 2,
          }),
          unitEvent({
            variant: 4,
            order: 3,
            localDate: "2026-11-02",
            units: 1,
          }),
          ...extra,
        ],
        startLocalDate: "2026-11-01",
        endLocalDate: "2026-11-30",
      }),
      CATALOG,
    ),
  );
}

function rows(data: ReturnType<typeof build>) {
  return new Map(
    data.rows.map((row) => [row.vendor, cellsByColumn(data, row)]),
  );
}

describe("buildVendorSalesReport", () => {
  it("rolls variants and products up to their vendor", () => {
    const byVendor = rows(build());
    // Northwind: 3 + 1 + 2 = 6 units, 30 + 40 + 20 = 90.00, two variants, orders 1 and 2.
    expect(byVendor.get("Northwind")).toMatchObject({
      productsSold: 2,
      variantsSold: 2,
      netUnits: 6,
      revenue: "90.00",
      orders: 2,
    });
    expect(byVendor.get("Acme")).toMatchObject({
      netUnits: 2,
      revenue: "10.00",
      orders: 1,
    });
  });

  it("groups sales with no vendor under No vendor", () => {
    expect(rows(build()).get("No vendor")).toMatchObject({
      netUnits: 1,
      revenue: "10.00",
    });
  });

  it("matches vendors ignoring case and keeps a vendor named No vendor apart", () => {
    const data = buildVendorSalesReport(
      salesInput(
        salesHistory({
          events: [
            unitEvent({
              variant: 1,
              order: 1,
              localDate: "2026-11-01",
              units: 1,
            }),
            unitEvent({
              variant: 2,
              order: 2,
              localDate: "2026-11-01",
              units: 1,
            }),
            unitEvent({
              variant: 3,
              order: 3,
              localDate: "2026-11-01",
              units: 1,
            }),
            unitEvent({
              variant: 4,
              order: 4,
              localDate: "2026-11-01",
              units: 1,
            }),
          ],
          startLocalDate: "2026-11-01",
          endLocalDate: "2026-11-30",
        }),
        [
          catalogVariant(1, { vendor: "Acme" }),
          catalogVariant(2, { vendor: " ACME " }),
          catalogVariant(3, { vendor: "No vendor" }),
          catalogVariant(4, { vendor: null }),
        ],
      ),
    );
    expect(data.rows).toHaveLength(3);
    const acme = data.rows.find((r) => r.vendor === "Acme");
    expect(acme?.netUnits).toBe(2);
    expect(data.rows.filter((r) => r.vendor === "No vendor")).toHaveLength(2);
  });

  it("gives each vendor its share of revenue", () => {
    const byVendor = rows(build());
    // 90 + 10 + 10 = 110.
    expect(byVendor.get("Northwind")?.revenueShare).toBe("0.82");
    expect(byVendor.get("Acme")?.revenueShare).toBe("0.09");
  });

  it("counts an order once for each vendor in it, and not for a fully refunded vendor", () => {
    const data = build([
      unitEvent({
        variant: 3,
        order: 1,
        localDate: "2026-11-01",
        kind: "REFUNDED",
        units: -2,
        unitPrice: "5.00",
      }),
    ]);
    const byVendor = rows(data);
    expect(byVendor.get("Acme")).toMatchObject({
      netUnits: 0,
      revenue: "0.00",
      orders: 0,
      revenueShare: null,
    });
    expect(byVendor.get("Northwind")?.orders).toBe(2);
  });

  it("totals the rows shown in the tiles", () => {
    const tiles = Object.fromEntries(
      tablePage(build(), VIEW, "USD").tiles.map((t) => [t.label, t.value]),
    );
    expect(tiles).toEqual({
      "Net revenue": "$110.00",
      "Net units": "9",
      Vendors: "3",
    });
  });
});
