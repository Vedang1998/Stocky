/**
 * Purchase orders that are past their expected date, for the Home page.
 *
 * Same rule as the Overdue column of the purchase-order reports: an order that
 * is sent, ordered or partly received, not archived, with an expected date
 * earlier than today in the shop's time zone. Nothing is changed or stored.
 */
import type { Prisma } from "@prisma/client";
import type { TenantDb } from "../../tenant/tenant-db.server";
import { diffLocalDays, type LocalDate } from "./shop-calendar";

/** Statuses that are still waiting on a delivery. */
const WAITING_ON_DELIVERY = ["SENT", "ORDERED", "PARTIAL"] as const;

type OverdueOrderRecord = {
  id: string;
  poNumber: string | null;
  expectedOn: Date | null;
  supplier: { name: string };
};

export type OverdueOrderLine = {
  id: string;
  poNumber: string;
  supplierName: string;
  expectedOn: LocalDate;
  daysLate: number;
};

export type OverdueOrdersPreview = {
  /** Every overdue order, not only the ones listed. */
  count: number;
  /** The orders expected longest ago first. */
  lines: OverdueOrderLine[];
};

export async function loadOverdueOrdersPreview(
  db: TenantDb,
  today: LocalDate,
  take: number,
): Promise<OverdueOrdersPreview> {
  // `expectedOn` is a calendar date, stored as that day at 00:00 UTC.
  const where: Prisma.PurchaseOrderWhereInput = {
    archivedAt: null,
    status: { in: [...WAITING_ON_DELIVERY] },
    expectedOn: { lt: new Date(`${today}T00:00:00.000Z`) },
  };
  const [count, orders]: [number, OverdueOrderRecord[]] = await Promise.all([
    db.purchaseOrder.count({ where }),
    db.purchaseOrder.findMany({
      where,
      orderBy: [{ expectedOn: "asc" }, { id: "asc" }],
      take,
      select: {
        id: true,
        poNumber: true,
        expectedOn: true,
        supplier: { select: { name: true } },
      },
    }),
  ]);
  return {
    count,
    lines: orders.map((order) => {
      const expectedOn = order
        .expectedOn!.toISOString()
        .slice(0, 10) as LocalDate;
      return {
        id: order.id,
        poNumber: order.poNumber ?? order.id,
        supplierName: order.supplier.name,
        expectedOn,
        daysLate: diffLocalDays(expectedOn, today),
      };
    }),
  };
}
