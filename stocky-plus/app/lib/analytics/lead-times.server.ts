/**
 * Purchase orders that arrived in full, with the times needed to measure how
 * long each supplier took. Read only; nothing is stored or changed.
 *
 * An order's lead time starts when it was first placed with the supplier:
 * the earlier of the time it was sent and the time it was marked as ordered
 * (an order can be marked as ordered straight from Draft, so either may be
 * missing). The creation time is not used: a draft can sit for weeks.
 */
import type { TenantDb } from "../../tenant/tenant-db.server";
import type { UtcRange } from "./shop-calendar";

const PAGE_SIZE = 500;

export type ReceivedOrderTimes = {
  id: string;
  poNumber: string;
  supplierId: string;
  supplierName: string;
  /** When the order was first placed; null when it was never sent or ordered. */
  placedAt: Date | null;
  /** Calendar date the supplier was expected to deliver, if set. */
  expectedOn: Date | null;
  fullyReceivedAt: Date;
};

type ReceivedOrderRecord = {
  id: string;
  poNumber: string | null;
  supplierId: string;
  sentAt: Date | null;
  orderedAt: Date | null;
  expectedOn: Date | null;
  fullyReceivedAt: Date | null;
  supplier: { name: string };
};

export function placedAtOf(order: {
  sentAt: Date | null;
  orderedAt: Date | null;
}): Date | null {
  const times = [order.sentAt, order.orderedAt].filter(
    (time): time is Date => time !== null,
  );
  if (times.length === 0) return null;
  return times.reduce((first, time) => (time < first ? time : first));
}

/** Orders whose last unit arrived in the range, not cancelled, oldest first. */
export async function loadReceivedOrderTimes(
  db: TenantDb,
  range: UtcRange,
): Promise<ReceivedOrderTimes[]> {
  const orders: ReceivedOrderTimes[] = [];
  let afterId: string | null = null;
  for (;;) {
    const page: ReceivedOrderRecord[] = await db.purchaseOrder.findMany({
      where: {
        status: { not: "CANCELLED" },
        fullyReceivedAt: { gte: range.startUtc, lt: range.endUtcExclusive },
        ...(afterId ? { id: { gt: afterId } } : {}),
      },
      select: {
        id: true,
        poNumber: true,
        supplierId: true,
        sentAt: true,
        orderedAt: true,
        expectedOn: true,
        fullyReceivedAt: true,
        supplier: { select: { name: true } },
      },
      orderBy: { id: "asc" },
      take: PAGE_SIZE,
    });
    for (const order of page) {
      orders.push({
        id: order.id,
        poNumber: order.poNumber ?? order.id,
        supplierId: order.supplierId,
        supplierName: order.supplier.name,
        placedAt: placedAtOf(order),
        expectedOn: order.expectedOn,
        fullyReceivedAt: order.fullyReceivedAt!,
      });
    }
    if (page.length < PAGE_SIZE) return orders;
    afterId = page[page.length - 1]!.id;
  }
}
