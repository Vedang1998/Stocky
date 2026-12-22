/**
 * Delivery lead times: one row per supplier over the purchase orders that
 * arrived in full in the range (by the shop-local day of the last delivery).
 *
 * Lead time is whole shop-local calendar days from the day the order was
 * first placed (sent or marked as ordered, whichever came first) to the day
 * it was fully received. Orders never sent or marked as ordered have no
 * placing day; they are left out of the figures and named in a notice.
 */
import { Decimal } from "../analytics/money";
import type { ReceivedOrderTimes } from "../analytics/lead-times.server";
import {
  compareLocalDates,
  diffLocalDays,
  localDateOf,
  type LocalDate,
} from "../analytics/shop-calendar";
import { countOf, formatCell } from "./present";
import type { ReportData, ReportNotice } from "./types";

export type LeadTimeInput = {
  orders: readonly ReceivedOrderTimes[];
  timeZone: string;
};

export type LeadTimeRow = {
  supplierId: string;
  supplierName: string;
  /** Orders with a placing day. */
  orders: number;
  shortestDays: number;
  medianDays: number;
  longestDays: number;
  /** Orders with an expected date. */
  promised: number;
  onTime: number;
  lateOrders: number;
  /** Whole days, rounded half up, over late orders; null when none was late. */
  averageDaysLate: number | null;
  onTimeRate: Decimal | null;
};

/** Middle value; two middle values are averaged and rounded half up. */
export function medianDays(days: readonly number[]): number {
  const sorted = [...days].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[middle]!;
  return new Decimal(sorted[middle - 1]! + sorted[middle]!)
    .dividedBy(2)
    .toDecimalPlaces(0, Decimal.ROUND_HALF_UP)
    .toNumber();
}

function expectedDay(order: ReceivedOrderTimes): LocalDate | null {
  return order.expectedOn
    ? (order.expectedOn.toISOString().slice(0, 10) as LocalDate)
    : null;
}

function summarize(
  orders: readonly ReceivedOrderTimes[],
  timeZone: string,
): LeadTimeRow {
  const days: number[] = [];
  let promised = 0;
  let onTime = 0;
  const lateBy: number[] = [];
  for (const order of orders) {
    const received = localDateOf(order.fullyReceivedAt, timeZone);
    days.push(
      Math.max(
        0,
        diffLocalDays(localDateOf(order.placedAt!, timeZone), received),
      ),
    );
    const expected = expectedDay(order);
    if (expected === null) continue;
    promised += 1;
    if (compareLocalDates(received, expected) <= 0) onTime += 1;
    else lateBy.push(diffLocalDays(expected, received));
  }
  return {
    supplierId: orders[0]!.supplierId,
    supplierName: orders[0]!.supplierName,
    orders: orders.length,
    shortestDays: Math.min(...days),
    medianDays: medianDays(days),
    longestDays: Math.max(...days),
    promised,
    onTime,
    lateOrders: lateBy.length,
    averageDaysLate:
      lateBy.length === 0
        ? null
        : new Decimal(lateBy.reduce((t, d) => t + d, 0))
            .dividedBy(lateBy.length)
            .toDecimalPlaces(0, Decimal.ROUND_HALF_UP)
            .toNumber(),
    onTimeRate: promised === 0 ? null : new Decimal(onTime).dividedBy(promised),
  };
}

export function buildLeadTimeReport(
  input: LeadTimeInput,
): ReportData<LeadTimeRow> {
  const measured = input.orders.filter((order) => order.placedAt !== null);
  const unplaced = input.orders.length - measured.length;

  const bySupplier = new Map<string, ReceivedOrderTimes[]>();
  for (const order of measured) {
    const list = bySupplier.get(order.supplierId) ?? [];
    list.push(order);
    bySupplier.set(order.supplierId, list);
  }
  const rows = [...bySupplier.values()].map((orders) =>
    summarize(orders, input.timeZone),
  );

  const notices: ReportNotice[] =
    unplaced === 0
      ? []
      : [
          {
            tone: "info",
            heading: "Some orders are left out",
            body: `${countOf(unplaced, "order was", "orders were")} received in this range but never sent or marked as ordered, so there is no day to count from. ${unplaced === 1 ? "It is" : "They are"} not in the figures below.`,
          },
        ];

  return {
    columns: [
      {
        key: "supplier",
        label: "Supplier",
        kind: "text",
        value: (r) => r.supplierName,
      },
      {
        key: "orders",
        label: "Orders received",
        kind: "integer",
        definition:
          "Orders fully received in the range that were sent or marked as ordered. Cancelled orders are not counted.",
        value: (r) => r.orders,
      },
      {
        key: "shortest",
        label: "Shortest (days)",
        kind: "integer",
        definition:
          "Fewest whole days, in your store's time zone, from the day an order was first sent or marked as ordered to the day it was fully received.",
        value: (r) => r.shortestDays,
      },
      {
        key: "median",
        label: "Typical (days)",
        kind: "integer",
        definition:
          "The middle lead time of the supplier's orders. With an even number of orders, the two middle ones averaged and rounded half up.",
        value: (r) => r.medianDays,
      },
      {
        key: "longest",
        label: "Longest (days)",
        kind: "integer",
        definition: "Most whole days any one of the supplier's orders took.",
        value: (r) => r.longestDays,
      },
      {
        key: "onTime",
        label: "On time",
        kind: "percent",
        definition:
          "Share of orders with an expected date that were fully received on or before it. Blank when none has an expected date.",
        value: (r) => r.onTimeRate,
      },
      {
        key: "late",
        label: "Late orders",
        kind: "integer",
        definition:
          "Orders with an expected date that were fully received after it.",
        value: (r) => r.lateOrders,
      },
      {
        key: "daysLate",
        label: "Average days late",
        kind: "integer",
        definition:
          "Average whole days after the expected date, over late orders only, rounded half up. Blank when none was late.",
        value: (r) => r.averageDaysLate,
      },
    ],
    rows,
    rowKey: (row) => row.supplierId,
    defaultSort: { key: "orders", direction: "desc" },
    facets: [],
    searchKeys: ["supplier"],
    summarize: (shown) => {
      const promised = shown.reduce((t, r) => t + r.promised, 0);
      const onTime = shown.reduce((t, r) => t + r.onTime, 0);
      return [
        { label: "Suppliers", value: formatCell("integer", shown.length, "") },
        {
          label: "Orders received",
          value: formatCell(
            "integer",
            shown.reduce((t, r) => t + r.orders, 0),
            "",
          ),
        },
        {
          label: "On time",
          value: formatCell(
            "percent",
            promised === 0 ? null : new Decimal(onTime).dividedBy(promised),
            "",
          ),
        },
        {
          label: "Late orders",
          value: formatCell(
            "integer",
            shown.reduce((t, r) => t + r.lateOrders, 0),
            "",
          ),
        },
      ];
    },
    notices,
    dataAsOf: "live",
    methodNotes: [
      "An order is counted in the range where it was fully received, by the day in your store's time zone. Orders received in part, drafts and cancelled orders are not counted.",
      "Lead time runs from the first day the order was sent or marked as ordered, not from when the draft was created.",
      "The expected date is the one saved on the order now; it is not kept as a history, so a later change to it changes this report.",
    ],
  };
}
