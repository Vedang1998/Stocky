/**
 * Supplier cost changes: one row per item and supplier, comparing the unit cost
 * on the first and the latest purchase order created in the range.
 *
 * Only committed orders (not drafts, not cancelled) count, and only lines that
 * still have units on order. Costs are the unit cost typed on the line, before
 * discounts and tax. An order in another currency is left out: converting it
 * would show a change that is only the exchange rate, so such orders are
 * counted in a notice instead.
 */
import { currencyFractionDigits, Decimal } from "../analytics/money";
import type { PurchaseOrderFact } from "../analytics/purchase-orders.server";
import { countOf, formatCell } from "./present";
import { lineInfo } from "./purchase-order-reports";
import { IDENTITY_SEARCH_KEYS, identityColumns } from "./sales-reports";
import type { ReportData, ReportNotice } from "./types";
import type { VariantDirectory, VariantInfo } from "./variant-directory";

const NOT_COMMITTED = new Set(["DRAFT", "CANCELLED"]);

export type CostChangeInput = {
  orders: readonly PurchaseOrderFact[];
  directory: VariantDirectory;
  currencyCode: string;
};

export type CostChangeRow = {
  info: VariantInfo;
  supplierId: string;
  supplierName: string;
  orders: number;
  firstCost: Decimal;
  latestCost: Decimal;
  lowestCost: Decimal;
  highestCost: Decimal;
  change: Decimal;
  /** Change as a share of the first cost; null when the first cost was zero. */
  changeShare: Decimal | null;
  /** Decided on the change rounded to the currency's minor unit, as shown. */
  direction: "Went up" | "Went down" | "Unchanged" | "One order only";
};

type Point = { at: number; id: string; cost: Decimal };

function directionOf(
  orders: number,
  shownChange: Decimal,
): CostChangeRow["direction"] {
  if (orders === 1) return "One order only";
  if (shownChange.greaterThan(0)) return "Went up";
  if (shownChange.lessThan(0)) return "Went down";
  return "Unchanged";
}

export function buildCostChangeReport(
  input: CostChangeInput,
): ReportData<CostChangeRow> {
  let foreign = 0;
  const groups = new Map<
    string,
    {
      supplierId: string;
      supplierName: string;
      info: VariantInfo;
      points: Point[];
    }
  >();
  for (const order of input.orders) {
    if (NOT_COMMITTED.has(order.status)) continue;
    if (order.currency !== input.currencyCode) {
      foreign += 1;
      continue;
    }
    for (const line of order.lines) {
      if (line.orderedQty - line.cancelledQty <= 0) continue;
      const key = `${order.supplierId}|${line.variantGid}`;
      const group = groups.get(key) ?? {
        supplierId: order.supplierId,
        supplierName: order.supplierName,
        info: lineInfo(line, input.directory),
        points: [],
      };
      group.points.push({
        at: order.createdAt.getTime(),
        id: `${order.id}|${line.lineId}`,
        cost: line.unitCost,
      });
      groups.set(key, group);
    }
  }

  const rows = [...groups.values()].map((group): CostChangeRow => {
    const points = [...group.points].sort(
      (a, b) => a.at - b.at || (a.id < b.id ? -1 : 1),
    );
    const first = points[0]!.cost;
    const latest = points[points.length - 1]!.cost;
    const costs = points.map((p) => p.cost);
    const change = latest.minus(first);
    const shownChange = change.toDecimalPlaces(
      currencyFractionDigits(input.currencyCode),
      Decimal.ROUND_HALF_UP,
    );
    return {
      info: group.info,
      supplierId: group.supplierId,
      supplierName: group.supplierName,
      orders: points.length,
      firstCost: first,
      latestCost: latest,
      lowestCost: Decimal.min(...costs),
      highestCost: Decimal.max(...costs),
      change,
      changeShare: first.isZero() ? null : change.dividedBy(first),
      direction: directionOf(points.length, shownChange),
    };
  });

  const notices: ReportNotice[] =
    foreign === 0
      ? []
      : [
          {
            tone: "info",
            heading: "Orders in other currencies are left out",
            body: `${countOf(foreign, "order is", "orders are")} not in ${input.currencyCode}, so ${foreign === 1 ? "it is" : "they are"} not compared. A cost converted at each order's own exchange rate would show a change that is only the rate.`,
          },
        ];

  return {
    columns: [
      ...identityColumns<CostChangeRow>(),
      {
        key: "supplier",
        label: "Supplier",
        kind: "text",
        value: (r) => r.supplierName,
      },
      {
        key: "orders",
        label: "Orders",
        kind: "integer",
        definition:
          "Committed orders created in the range that include this item from this supplier.",
        value: (r) => r.orders,
      },
      {
        key: "firstCost",
        label: "First cost",
        kind: "money",
        definition:
          "Unit cost on the first order created in the range, before discounts and tax.",
        value: (r) => r.firstCost,
      },
      {
        key: "latestCost",
        label: "Latest cost",
        kind: "money",
        definition: "Unit cost on the most recent order created in the range.",
        value: (r) => r.latestCost,
      },
      {
        key: "change",
        label: "Change",
        kind: "money",
        definition:
          "Latest cost minus first cost. Negative when it got cheaper.",
        value: (r) => r.change,
      },
      {
        key: "changeShare",
        label: "Change %",
        kind: "percent",
        definition:
          "Change divided by the first cost. Blank when the first cost was zero.",
        value: (r) => r.changeShare,
      },
      {
        key: "lowestCost",
        label: "Lowest cost",
        kind: "money",
        value: (r) => r.lowestCost,
      },
      {
        key: "highestCost",
        label: "Highest cost",
        kind: "money",
        value: (r) => r.highestCost,
      },
    ],
    rows,
    rowKey: (row) => `${row.supplierId}|${row.info.variantGid}`,
    defaultSort: { key: "changeShare", direction: "desc" },
    facets: [
      { key: "direction", label: "Cost", value: (r) => r.direction },
      { key: "supplier", label: "Supplier", value: (r) => r.supplierName },
    ],
    searchKeys: ["supplier", ...IDENTITY_SEARCH_KEYS],
    summarize: (shown) => [
      { label: "Items", value: formatCell("integer", shown.length, "") },
      {
        label: "Went up",
        value: formatCell(
          "integer",
          shown.filter((r) => r.direction === "Went up").length,
          "",
        ),
      },
      {
        label: "Went down",
        value: formatCell(
          "integer",
          shown.filter((r) => r.direction === "Went down").length,
          "",
        ),
      },
    ],
    notices,
    dataAsOf: "live",
    methodNotes: [
      "Each row compares the first and the latest purchase order created in the range for one item and one supplier. Orders are ordered by the day they were created.",
      "Drafts, cancelled orders and lines with every unit cancelled are not counted. Orders in another currency are left out.",
      "The cost is the unit cost typed on the line before discounts, tax and landed charges; it is not Shopify's current cost.",
    ],
  };
}
