import { describe, expect, it } from "vitest";
import { Decimal } from "../analytics/money";
import type {
  PurchaseOrderFact,
  PurchaseOrderLineFact,
} from "../analytics/purchase-orders.server";
import { buildCostChangeReport } from "./cost-change-report";
import type { ReportViewRequest } from "./params";
import { tablePage } from "./present";
import { catalogVariant, cellsByColumn, variantGid } from "./test-fixtures";
import type { ReportData } from "./types";
import { buildVariantDirectory } from "./variant-directory";

const VIEW: ReportViewRequest = {
  search: "",
  facets: {},
  sortKey: null,
  sortDirection: null,
  page: 1,
};
const DIRECTORY = buildVariantDirectory(
  new Map([
    [variantGid(1), catalogVariant(1, { productTitle: "Trail Shoe" })],
    [variantGid(2), catalogVariant(2, { productTitle: "Road Shoe" })],
  ]),
);

function line(
  id: string,
  cost: string,
  overrides: Partial<PurchaseOrderLineFact> = {},
): PurchaseOrderLineFact {
  return {
    lineId: id,
    variantGid: variantGid(1),
    productTitle: null,
    variantTitle: null,
    sku: null,
    orderedQty: 10,
    cancelledQty: 0,
    receivedQty: 0,
    remainingQty: 10,
    unitCost: new Decimal(cost),
    netAmount: new Decimal(cost).times(10),
    taxAmount: new Decimal(0),
    landedUnitCost: new Decimal(cost),
    ...overrides,
  };
}

function order(
  id: string,
  day: string,
  lines: PurchaseOrderLineFact[],
  overrides: Partial<PurchaseOrderFact> = {},
): PurchaseOrderFact {
  return {
    id,
    poNumber: `PO-${id}`,
    status: "ORDERED",
    archived: false,
    supplierId: "s1",
    supplierName: "Acme",
    currency: "USD",
    exchangeRate: null,
    createdAt: new Date(`${day}T15:00:00Z`),
    expectedOn: null,
    fullyReceivedAt: null,
    orderedUnits: 10,
    receivedUnits: 0,
    remainingUnits: 10,
    merchandiseAmount: new Decimal(0),
    taxAmount: new Decimal(0),
    chargesAmount: new Decimal(0),
    totalAmount: new Decimal(0),
    lines,
    ...overrides,
  };
}

function build(orders: PurchaseOrderFact[]) {
  return buildCostChangeReport({
    orders,
    directory: DIRECTORY,
    currencyCode: "USD",
  });
}

function rowsOf<Row>(data: ReportData<Row>) {
  return new Map(
    data.rows.map((row) => [data.rowKey(row), cellsByColumn(data, row)]),
  );
}

describe("buildCostChangeReport", () => {
  it("compares the first and latest order by creation day, whatever order they arrive in", () => {
    const rows = rowsOf(
      build([
        order("c", "2026-11-20", [line("c1", "6.00")]),
        order("a", "2026-11-01", [line("a1", "5.00")]),
        order("b", "2026-11-10", [line("b1", "7.50")]),
      ]),
    );
    expect(rows.get("s1|" + variantGid(1))).toMatchObject({
      product: "Trail Shoe",
      supplier: "Acme",
      orders: 3,
      firstCost: "5.00",
      latestCost: "6.00",
      change: "1.00",
      changeShare: "0.20",
      lowestCost: "5.00",
      highestCost: "7.50",
    });
  });

  it("shows a cost drop as a negative change", () => {
    const rows = rowsOf(
      build([
        order("a", "2026-11-01", [line("a1", "8.00")]),
        order("b", "2026-11-10", [line("b1", "6.00")]),
      ]),
    );
    const row = rows.get("s1|" + variantGid(1));
    expect(row?.change).toBe("-2.00");
    expect(row?.changeShare).toBe("-0.25");
  });

  it("keeps suppliers apart, so a different supplier's price is not a change", () => {
    const rows = rowsOf(
      build([
        order("a", "2026-11-01", [line("a1", "5.00")]),
        order("b", "2026-11-10", [line("b1", "9.00")], {
          supplierId: "s2",
          supplierName: "Beta",
        }),
      ]),
    );
    expect(rows.size).toBe(2);
    expect(rows.get("s1|" + variantGid(1))?.orders).toBe(1);
    expect(rows.get("s2|" + variantGid(1))?.change).toBe("0.00");
  });

  it("leaves out drafts, cancelled orders and fully cancelled lines", () => {
    const rows = rowsOf(
      build([
        order("a", "2026-11-01", [line("a1", "5.00")]),
        order("d", "2026-11-05", [line("d1", "9.00")], { status: "DRAFT" }),
        order("x", "2026-11-06", [line("x1", "9.00")], { status: "CANCELLED" }),
        order("b", "2026-11-10", [
          line("b1", "9.00", { cancelledQty: 10 }),
          line("b2", "4.00", { variantGid: variantGid(2) }),
        ]),
      ]),
    );
    expect(rows.get("s1|" + variantGid(1))).toMatchObject({
      orders: 1,
      latestCost: "5.00",
    });
    expect(rows.get("s1|" + variantGid(2))?.orders).toBe(1);
  });

  it("leaves out other-currency orders and says how many", () => {
    const data = build([
      order("a", "2026-11-01", [line("a1", "5.00")]),
      order("e", "2026-11-05", [line("e1", "9.00")], {
        currency: "EUR",
        exchangeRate: new Decimal("1.1"),
      }),
    ]);
    expect(rowsOf(data).get("s1|" + variantGid(1))?.orders).toBe(1);
    expect(data.notices).toHaveLength(1);
    expect(data.notices[0]?.body).toContain("1 order is not in USD");
  });

  it("leaves the percentage blank when the first cost was zero", () => {
    const rows = rowsOf(
      build([
        order("a", "2026-11-01", [line("a1", "0.00")]),
        order("b", "2026-11-10", [line("b1", "3.00")]),
      ]),
    );
    expect(rows.get("s1|" + variantGid(1))?.changeShare).toBeNull();
    expect(rows.get("s1|" + variantGid(1))?.change).toBe("3.00");
  });

  it("counts items that went up and down in the tiles, not single orders", () => {
    const data = build([
      order("a", "2026-11-01", [
        line("a1", "5.00"),
        line("a2", "5.00", { variantGid: variantGid(2) }),
      ]),
      order("b", "2026-11-10", [line("b1", "6.00")]),
    ]);
    const tiles = Object.fromEntries(
      tablePage(data, VIEW, "USD").tiles.map((t) => [t.label, t.value]),
    );
    expect(tiles["Items"]).toBe("2");
    expect(tiles["Went up"]).toBe("1");
    expect(tiles["Went down"]).toBe("0");
  });

  it("filters by direction", () => {
    const data = build([
      order("a", "2026-11-01", [
        line("a1", "5.00"),
        line("a2", "5.00", { variantGid: variantGid(2) }),
      ]),
      order("b", "2026-11-10", [line("b1", "6.00")]),
    ]);
    const page = tablePage(
      data,
      { ...VIEW, facets: { direction: "Went up" } },
      "USD",
    );
    expect(page.rows).toHaveLength(1);
  });
  it("labels a change by the amount shown, so a tenth of a cent is unchanged", () => {
    const data = build([
      order("a", "2026-11-01", [line("a1", "5.0000")]),
      order("b", "2026-11-10", [line("b1", "5.0010")]),
    ]);
    const row = rowsOf(data).get("s1|" + variantGid(1));
    expect(row?.change).toBe("0.00");
    expect(data.rows[0]?.direction).toBe("Unchanged");
    const tiles = Object.fromEntries(
      tablePage(data, VIEW, "USD").tiles.map((t) => [t.label, t.value]),
    );
    expect(tiles["Went up"]).toBe("0");
    expect(tiles["Went down"]).toBe("0");
  });

  it("calls a change that rounds to a cent up, and one that rounds to zero downward unchanged", () => {
    const up = build([
      order("a", "2026-11-01", [line("a1", "5.0000")]),
      order("b", "2026-11-10", [line("b1", "5.0050")]),
    ]);
    expect(up.rows[0]?.direction).toBe("Went up");
    const down = build([
      order("a", "2026-11-01", [line("a1", "5.0000")]),
      order("b", "2026-11-10", [line("b1", "4.9960")]),
    ]);
    expect(down.rows[0]?.direction).toBe("Unchanged");
  });
});
