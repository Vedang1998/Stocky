import { Prisma } from "@prisma/client";
import { describe, expect, it } from "vitest";
import type { StockyPurchaseOrder } from "./stocky-export.server";
import { stockyOrderOutcome } from "./stocky-purchase-orders.server";

const ORDERED_AT = new Date("2026-11-01T15:00:00Z");

function order(
  lines: Array<{ ordered: number; received: number; cancelled?: number; receivedAt?: Date | null }>,
  orderedAt: Date | null = ORDERED_AT,
  archived = false,
): StockyPurchaseOrder {
  return {
    archived,
    orderedAt,
    lines: lines.map((line) => ({
      orderedQty: line.ordered,
      receivedQty: line.received,
      cancelledQty: line.cancelled ?? 0,
      unitCost: new Prisma.Decimal(0),
      receivedAt: line.receivedAt ?? null,
    })),
  } as unknown as StockyPurchaseOrder;
}

describe("stockyOrderOutcome", () => {
  it("dates a fully received order by its last delivery", () => {
    const outcome = stockyOrderOutcome(
      order([
        { ordered: 5, received: 5, receivedAt: new Date("2026-11-08T10:00:00Z") },
        { ordered: 2, received: 1, cancelled: 1, receivedAt: new Date("2026-11-11T10:00:00Z") },
      ]),
    );
    expect(outcome).toEqual({
      status: "RECEIVED",
      open: false,
      fullyReceivedAt: new Date("2026-11-11T10:00:00Z"),
    });
  });

  it("leaves the received time unset when the export has none, instead of the ordered time", () => {
    expect(stockyOrderOutcome(order([{ ordered: 3, received: 3 }]))).toEqual({
      status: "RECEIVED",
      open: false,
      fullyReceivedAt: null,
    });
  });

  it("keeps orders with units still to come open, and unplaced ones as drafts", () => {
    expect(stockyOrderOutcome(order([{ ordered: 3, received: 1 }])).status).toBe("PARTIAL");
    expect(stockyOrderOutcome(order([{ ordered: 3, received: 0 }])).status).toBe("ORDERED");
    expect(stockyOrderOutcome(order([{ ordered: 3, received: 0 }], null)).status).toBe("DRAFT");
    expect(stockyOrderOutcome(order([{ ordered: 3, received: 0, cancelled: 3 }])).status).toBe("CANCELLED");
  });

  it("finishes an archived order that still has units to come, so it is not incoming (R264-3)", () => {
    const closed = stockyOrderOutcome(order([{ ordered: 3, received: 1 }], ORDERED_AT, true));
    expect(closed).toEqual({ status: "CLOSED", open: false, fullyReceivedAt: null });
    const cancelled = stockyOrderOutcome(order([{ ordered: 3, received: 0 }], ORDERED_AT, true));
    expect(cancelled).toEqual({ status: "CANCELLED", open: false, fullyReceivedAt: null });
    expect(stockyOrderOutcome(order([{ ordered: 3, received: 3 }], ORDERED_AT, true)).status).toBe("RECEIVED");
  });
});
