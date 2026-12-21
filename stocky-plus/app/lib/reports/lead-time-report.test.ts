import { describe, expect, it } from "vitest";
import type { ReceivedOrderTimes } from "../analytics/lead-times.server";
import type { ReportViewRequest } from "./params";
import { buildLeadTimeReport, medianDays } from "./lead-time-report";
import { tablePage } from "./present";
import { cellsByColumn } from "./test-fixtures";
import type { ReportData } from "./types";

const VIEW: ReportViewRequest = {
  search: "",
  facets: {},
  sortKey: null,
  sortDirection: null,
  page: 1,
};

function order(
  id: string,
  placedAt: string | null,
  receivedAt: string,
  expectedOn: string | null = null,
  supplier: { id: string; name: string } = { id: "s1", name: "Acme" },
): ReceivedOrderTimes {
  return {
    id,
    poNumber: `PO-${id}`,
    supplierId: supplier.id,
    supplierName: supplier.name,
    placedAt: placedAt ? new Date(placedAt) : null,
    expectedOn: expectedOn ? new Date(expectedOn) : null,
    fullyReceivedAt: new Date(receivedAt),
  };
}

function build(orders: ReceivedOrderTimes[]) {
  return buildLeadTimeReport({ orders, timeZone: "America/New_York" });
}

function bySupplier<Row>(data: ReportData<Row>) {
  return new Map(
    data.rows.map((row) => [data.rowKey(row), cellsByColumn(data, row)]),
  );
}

describe("medianDays", () => {
  it("takes the middle of an odd count", () => {
    expect(medianDays([9, 1, 4])).toBe(4);
  });
  it("averages the two middles of an even count and rounds half up", () => {
    expect(medianDays([2, 3])).toBe(3);
    expect(medianDays([2, 4, 6, 10])).toBe(5);
    expect(medianDays([1, 2])).toBe(2);
  });
});

describe("buildLeadTimeReport", () => {
  it("measures shortest, typical and longest in whole days", () => {
    const rows = bySupplier(
      build([
        order("a", "2026-11-01T15:00:00Z", "2026-11-04T15:00:00Z"),
        order("b", "2026-11-01T15:00:00Z", "2026-11-11T15:00:00Z"),
        order("c", "2026-11-01T15:00:00Z", "2026-11-08T15:00:00Z"),
      ]),
    );
    expect(rows.get("s1")).toMatchObject({
      supplier: "Acme",
      orders: 3,
      shortest: 3,
      median: 7,
      longest: 10,
    });
  });

  it("counts days in the shop time zone, not UTC", () => {
    // 23:30 New York on 1 Nov is 04:30Z on 2 Nov; received 00:30 New York on 2 Nov.
    const rows = bySupplier(
      build([order("a", "2026-11-02T04:30:00Z", "2026-11-02T05:30:00Z")]),
    );
    expect(rows.get("s1")?.shortest).toBe(1);
  });

  it("never reports a negative lead time", () => {
    const rows = bySupplier(
      build([order("a", "2026-11-05T15:00:00Z", "2026-11-03T15:00:00Z")]),
    );
    expect(rows.get("s1")?.shortest).toBe(0);
  });

  it("counts an order received on its expected day as on time, later as late", () => {
    const rows = bySupplier(
      build([
        order(
          "a",
          "2026-11-01T15:00:00Z",
          "2026-11-10T15:00:00Z",
          "2026-11-10",
        ),
        order(
          "b",
          "2026-11-01T15:00:00Z",
          "2026-11-13T15:00:00Z",
          "2026-11-10",
        ),
        order(
          "c",
          "2026-11-01T15:00:00Z",
          "2026-11-12T15:00:00Z",
          "2026-11-10",
        ),
        order("d", "2026-11-01T15:00:00Z", "2026-11-20T15:00:00Z", null),
      ]),
    );
    const row = rows.get("s1");
    expect(row?.onTime).toBe("0.33");
    expect(row?.late).toBe(2);
    // 3 and 2 days late average 2.5, rounded half up.
    expect(row?.daysLate).toBe(3);
    expect(row?.orders).toBe(4);
  });

  it("leaves on time and days late blank when nothing has an expected date or is late", () => {
    const rows = bySupplier(
      build([order("a", "2026-11-01T15:00:00Z", "2026-11-04T15:00:00Z")]),
    );
    expect(rows.get("s1")?.onTime).toBeNull();
    expect(rows.get("s1")?.daysLate).toBeNull();
  });

  it("leaves out orders with no placing day and says so", () => {
    const data = build([
      order("a", "2026-11-01T15:00:00Z", "2026-11-04T15:00:00Z"),
      order("b", null, "2026-11-05T15:00:00Z"),
      order("c", null, "2026-11-06T15:00:00Z", null, {
        id: "s2",
        name: "Beta",
      }),
    ]);
    expect([...bySupplier(data).keys()]).toEqual(["s1"]);
    expect(data.notices).toHaveLength(1);
    expect(data.notices?.[0]?.body).toContain("2 orders were");
  });

  it("shows no notice when every order has a placing day", () => {
    const data = build([
      order("a", "2026-11-01T15:00:00Z", "2026-11-04T15:00:00Z"),
    ]);
    expect(data.notices).toEqual([]);
  });

  it("rolls up per supplier and totals the tiles", () => {
    const data = build([
      order("a", "2026-11-01T15:00:00Z", "2026-11-04T15:00:00Z", "2026-11-05"),
      order("b", "2026-11-01T15:00:00Z", "2026-11-09T15:00:00Z", "2026-11-05", {
        id: "s2",
        name: "Beta",
      }),
    ]);
    expect(bySupplier(data).size).toBe(2);
    const tiles = tablePage(data, VIEW, "USD").tiles;
    const tile = (label: string) => tiles.find((t) => t.label === label)?.value;
    expect(tile("Suppliers")).toBe("2");
    expect(tile("Orders received")).toBe("2");
    expect(tile("Late orders")).toBe("1");
  });

  it("returns no rows for no orders", () => {
    expect(build([]).rows).toEqual([]);
  });
});
