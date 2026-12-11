import { describe, expect, it } from "vitest";
import type { ReceiptLine } from "../analytics/stock-documents.server";
import type { ReportViewRequest } from "./params";
import { tablePage } from "./present";
import { buildReceiptsReport } from "./receipt-reports";
import {
  catalogVariant,
  cellsByColumn,
  locationGid,
  variantGid,
} from "./test-fixtures";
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
    [
      variantGid(1),
      catalogVariant(1, { productTitle: "Trail Shoe", variantTitle: "Size 9" }),
    ],
  ]),
);
const LOCATIONS = [
  { locationGid: locationGid(1), name: "Warehouse" },
] as unknown as Parameters<typeof buildReceiptsReport>[0]["locations"];

function line(id: string, overrides: Partial<ReceiptLine> = {}): ReceiptLine {
  return {
    lineId: id,
    receiptId: `r-${id}`,
    receiptNumber: 1,
    status: "POSTED",
    // 06:30Z is 01:30 in New York on the same day.
    createdAt: new Date("2026-11-04T06:30:00Z"),
    locationGid: locationGid(1),
    actorChannel: "ADMIN",
    supplierReference: "SLIP-77",
    purchaseOrderId: "po-1",
    poNumber: "PO-1",
    supplierName: "Acme",
    variantGid: variantGid(1),
    productTitle: "Old title",
    variantTitle: null,
    sku: null,
    orderedQty: 10,
    acceptedQty: 8,
    rejectedQty: 2,
    rejectReason: "Damaged",
    countedQty: 8,
    ...overrides,
  };
}

function report(lines: ReceiptLine[]) {
  return buildReceiptsReport({
    lines,
    directory: DIRECTORY,
    locations: LOCATIONS,
    timeZone: "America/New_York",
  });
}

function tiles<Row>(data: ReportData<Row>, search = "") {
  return Object.fromEntries(
    tablePage(data, { ...VIEW, search }, "USD").tiles.map((t) => [t.label, t]),
  );
}

function cells<Row>(data: ReportData<Row>) {
  return new Map(
    data.rows.map((row) => [data.rowKey(row), cellsByColumn(data, row)]),
  );
}

describe("buildReceiptsReport", () => {
  it("shows one row per received line with what was accepted, refused and counted", () => {
    expect(cells(report([line("a")])).get("a")).toMatchObject({
      received: "2026-11-04",
      po: "PO-1",
      receipt: 1,
      supplier: "Acme",
      status: "In stock",
      location: "Warehouse",
      product: "Trail Shoe",
      variant: "Size 9",
      ordered: 10,
      accepted: 8,
      rejected: 2,
      reason: "Damaged",
      counted: 8,
      reference: "SLIP-77",
      by: "Admin",
    });
  });

  it("dates a receipt by the shop's local day", () => {
    const row = cells(
      report([line("late", { createdAt: new Date("2026-11-04T03:30:00Z") })]),
    ).get("late");
    expect(row?.received).toBe("2026-11-03");
  });

  it("names an unknown location and a deleted item from what the order line saved", () => {
    const row = cells(
      report([
        line("x", {
          locationGid: locationGid(99),
          variantGid: variantGid(404),
          variantTitle: "Default Title",
          sku: "OLD-1",
        }),
      ]),
    ).get("x");
    expect(row).toMatchObject({
      location: "Unknown location",
      product: "Old title",
      variant: "",
      sku: "OLD-1",
    });
  });

  it("totals accepted and rejected units and the rejection rate", () => {
    const data = report([
      line("a"),
      line("b", { acceptedQty: 10, rejectedQty: 0, rejectReason: null }),
    ]);
    const t = tiles(data);
    expect(t["Receipts"]?.value).toBe("2");
    expect(t["Lines"]?.value).toBe("2");
    expect(t["Units accepted"]?.value).toBe("18");
    expect(t["Units rejected"]?.value).toBe("2");
    expect(t["Lines with rejections"]?.value).toBe("1");
    // 2 rejected out of 20 delivered.
    expect(t["Rejection rate"]?.value).toBe("10.00%");
  });

  it("has no rejection rate when nothing was delivered", () => {
    const t = tiles(
      report([line("z", { acceptedQty: 0, rejectedQty: 0, countedQty: 0 })]),
    );
    expect(t["Rejection rate"]?.value).toBe("—");
  });

  it("follows the search for its totals", () => {
    const data = report([
      line("a"),
      line("b", { supplierName: "Other", acceptedQty: 5, rejectedQty: 5 }),
    ]);
    const t = tiles(data, "Other");
    expect(t["Units accepted"]?.value).toBe("5");
    expect(t["Rejection rate"]?.value).toBe("50.00%");
  });

  it("warns once per receipt that Shopify has not settled, and not for settled ones", () => {
    expect(
      report([line("a"), line("b", { status: "REVERSED" })]).notices,
    ).toEqual([]);
    const notices = report([
      line("a", { status: "PENDING" }),
      line("b", { status: "PENDING", receiptId: "r-a" }),
      line("c", { status: "FAILED" }),
    ]).notices;
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({
      tone: "warning",
      heading: "Some receipts are not settled in Shopify",
    });
    expect(notices[0]?.body).toContain("2 receipts are");
  });

  it("labels every receipt status and channel in plain words", () => {
    const statuses = [
      "PENDING",
      "POSTED",
      "PARTIALLY_POSTED",
      "FAILED",
      "REVERSING",
      "REVERSED",
      "PARTIALLY_REVERSED",
      "REVERSAL_FAILED",
    ] as const;
    const data = report(statuses.map((status, i) => line(`s${i}`, { status })));
    const labels = [...cells(data).values()].map((r) => r.status);
    expect(labels).toEqual([
      "Waiting for Shopify",
      "In stock",
      "Partly in stock",
      "Failed",
      "Being taken back",
      "Taken back",
      "Partly taken back",
      "Take-back failed",
    ]);
    expect(
      cells(report([line("p", { actorChannel: "POS" })])).get("p")?.by,
    ).toBe("POS");
  });

  it("offers filters for status, supplier, location and rejections", () => {
    const data = report([line("a"), line("b", { rejectedQty: 0 })]);
    const facets = data.facets.map((f) => f.key);
    expect(facets).toEqual([
      "status",
      "supplier",
      "location",
      "rejections",
      "reason",
    ]);
    const rejections = data.facets.find((f) => f.key === "rejections")!;
    expect(data.rows.map((r) => rejections.value(r))).toEqual([
      "With rejections",
      "None",
    ]);
  });
});
