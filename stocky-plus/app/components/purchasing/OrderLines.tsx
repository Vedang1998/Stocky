import { memo, useEffect, useRef, useState } from "react";
import { useFetcher } from "react-router";
import { leftOutText } from "../../lib/analytics/recent-sales";
import { formatMoney, MISSING_VALUE } from "../../lib/decimal-format";
import { destinationName, formatMoment } from "../../lib/purchasing/display";
import {
  lineSalesNumbers,
  type LineSalesNumbers,
  type LineSalesRead,
} from "../../lib/purchasing/line-numbers";
import type { clientLoader } from "../../routes/app.purchase-orders_.$id_.sales";
import type { LineStock } from "../../services/purchasing/line-insights.server";
import type {
  PurchaseOrderLineView,
  PurchaseOrderView,
} from "../../services/purchasing/purchase-order-view.server";
import { LineTable, type LineColumn } from "../lines/LineTable";
import { quantity } from "../replenishment/format";
import {
  lineCodes,
  LineNotes,
  Margin,
  noProductsText,
  UNIT_COST_DIGITS,
  unitCostText,
} from "./line-cells";

const NUMBERS_MODAL_ID = "purchase-order-line-numbers";

/** Sales arrive after the page; "failed" when they could not be read. */
export type LineSalesState = LineSalesRead | "loading" | "failed";

/**
 * Recent sales of the order's products, asked for once the page is open and
 * again when a product is added. The earlier numbers stay until the new ones
 * arrive.
 */
export function useLineSales({ id, lines }: PurchaseOrderView): LineSalesState {
  const { data, load } = useFetcher<typeof clientLoader>();
  const asked = useRef<ReadonlySet<string>>(new Set());
  useEffect(() => {
    if (lines.every((line) => asked.current.has(line.variantGid))) return;
    asked.current = new Set(lines.map((line) => line.variantGid));
    void load(`/app/purchase-orders/${id}/sales`);
  }, [id, lines, load]);
  return data ?? "loading";
}

type OrderLinesProps = {
  order: PurchaseOrderView;
  /** Null when stock could not be read. */
  stock: ReadonlyMap<string, LineStock> | null;
  sales: LineSalesState;
  /** The shop's; dates the last order change behind the sales. */
  timeZone: string | null;
  editLineId: string | null;
  pageHref: string;
};

/**
 * The order's products across the full width, each with its stock and recent
 * sales beside the quantity and cost.
 */
export function OrderLines(props: OrderLinesProps) {
  const { order, stock, sales, timeZone } = props;
  const [openLineId, setOpenLineId] = useState<string | null>(null);
  const openLine = order.lines.find((line) => line.id === openLineId);

  if (order.lines.length === 0) {
    return (
      <s-paragraph>{noProductsText(order.permissions.editLines)}</s-paragraph>
    );
  }
  return (
    <s-stack direction="block" gap="base">
      <LinesTable {...props} onExplain={setOpenLineId} />
      <InsightNote
        stockRead={stock !== null}
        sales={sales}
        timeZone={timeZone}
      />
      <s-modal
        id={NUMBERS_MODAL_ID}
        heading={openLine?.name ?? "How these numbers are worked out"}
      >
        {openLine && (
          <LineNumbers
            order={order}
            line={openLine}
            stock={stock?.get(openLine.variantGid) ?? null}
            sales={sales}
          />
        )}
        <s-button
          slot="secondary-actions"
          commandFor={NUMBERS_MODAL_ID}
          command="--hide"
        >
          Close
        </s-button>
      </s-modal>
    </s-stack>
  );
}

function salesOf(
  sales: LineSalesState,
  line: PurchaseOrderLineView,
  stock: LineStock | null | undefined,
): LineSalesNumbers | null {
  if (typeof sales === "string") return null;
  return lineSalesNumbers(
    sales,
    line.variantGid,
    stock?.availableTotal ?? null,
  );
}

// Memoised: an order can have 1,000 lines, and opening a line's explanation or
// the details form changes none of them.
const LinesTable = memo(function LinesTable({
  order,
  stock,
  sales,
  editLineId,
  pageHref,
  onExplain,
}: OrderLinesProps & { onExplain: (lineId: string) => void }) {
  const rows = order.lines.map((line) => {
    const lineStock = stock?.get(line.variantGid);
    return { line, stock: lineStock, sales: salesOf(sales, line, lineStock) };
  });
  type Row = (typeof rows)[number];
  // A product just added has no numbers until the next read of the sales.
  const noSales =
    sales === "failed" || sales === "tooMany" ? MISSING_VALUE : "…";
  const salesText =
    (pick: (numbers: LineSalesNumbers) => string | null) => (row: Row) =>
      row.sales ? (pick(row.sales) ?? MISSING_VALUE) : noSales;

  const hasCharges = order.totals.chargesAmount !== "0.00";

  const columns: LineColumn<Row>[] = [
    {
      key: "ordered",
      label: "Ordered",
      format: "numeric",
      phone: "key",
      render: ({ line }) => quantity(line.orderedQty),
    },
    {
      key: "received",
      label: "Received",
      format: "numeric",
      render: ({ line }) => quantity(line.receivedQty),
    },
    {
      key: "available",
      label: "Available",
      format: "numeric",
      phone: "key",
      render: (row) => quantity(row.stock?.availableHere ?? null),
    },
    {
      key: "otherOrders",
      label: "On other orders",
      format: "numeric",
      render: (row) => quantity(row.stock?.onOtherOrders ?? null),
    },
    {
      key: "sold30",
      label: "Sold 30 days",
      format: "numeric",
      phone: "key",
      render: salesText((numbers) => numbers.sold[30]),
    },
    {
      key: "sold60",
      label: "Sold 60 days",
      format: "numeric",
      render: salesText((numbers) => numbers.sold[60]),
    },
    {
      key: "sold90",
      label: "Sold 90 days",
      format: "numeric",
      render: salesText((numbers) => numbers.sold[90]),
    },
    {
      key: "perDay",
      label: "Per day",
      format: "numeric",
      render: salesText((numbers) => numbers.unitsPerDay),
    },
    {
      key: "daysOfStock",
      label: "Days of stock",
      format: "numeric",
      phone: "key",
      render: salesText((numbers) => numbers.daysOfStock),
    },
    {
      key: "unitCost",
      label: "Unit cost",
      format: "currency",
      phone: "key",
      // The landed cost shares the cell: a column more does not fit beside the
      // Shopify sidebar.
      render: ({ line }) => {
        const cost = unitCostText(line, order.currency);
        if (!hasCharges) return cost;
        const landed = formatMoney(
          line.landedUnitCost,
          order.currency,
          UNIT_COST_DIGITS,
        );
        return (
          <>
            {cost} <s-text color="subdued">landed {landed}</s-text>
          </>
        );
      },
    },
    {
      key: "lineTotal",
      label: "Line total",
      format: "currency",
      render: ({ line }) => formatMoney(line.netAmount, order.currency),
    },
    {
      key: "margin",
      label: "Margin",
      format: "numeric",
      render: ({ line }) => <Margin line={line} />,
    },
    {
      key: "actions",
      label: "Actions",
      phone: "key",
      render: ({ line }) => (
        <s-stack direction="inline" gap="small-200">
          {order.permissions.editLines &&
            (line.id === editLineId ? (
              <s-text color="subdued">Editing</s-text>
            ) : (
              <s-link
                href={`${pageHref}?edit=${encodeURIComponent(line.id)}`}
                accessibilityLabel={`Edit ${line.name}`}
              >
                Edit
              </s-link>
            ))}
          <s-link
            commandFor={NUMBERS_MODAL_ID}
            command="--show"
            accessibilityLabel={`How the numbers for ${line.name} are worked out`}
            onClick={() => onExplain(line.id)}
          >
            Why
          </s-link>
        </s-stack>
      ),
    },
  ];
  return (
    <LineTable
      rows={rows}
      rowKey={({ line }) => line.id}
      product={(row) => ({
        name: row.line.name,
        subtitle: lineCodes(row.line),
        imageUrl: row.stock?.imageUrl,
        badges: <LineNotes line={row.line} />,
      })}
      columns={columns}
      phoneBelow={700}
    />
  );
});

const TOO_MANY_ORDERS =
  "These products are on too many recent orders to count on this page. A replenishment worksheet or the Sales by variant report shows their sales.";

/** What the numbers cover, what they leave out, and what could not be read. */
function InsightNote({
  stockRead,
  sales,
  timeZone,
}: {
  stockRead: boolean;
  sales: LineSalesState;
  timeZone: string | null;
}) {
  const failures = [
    stockRead ? null : "Stock levels could not be loaded.",
    sales === "failed" ? "Recent sales could not be loaded." : null,
  ].filter(Boolean);
  const read = typeof sales === "string" ? null : sales;
  const leftOut = read && leftOutText(read.leftOut);
  return (
    <s-stack direction="block" gap="small-200">
      {failures.length > 0 && (
        <s-text color="subdued">
          {failures.join(" ")} The order itself is complete; reload the page to
          try again.
        </s-text>
      )}
      {sales === "tooMany" && (
        <s-text color="subdued">{TOO_MANY_ORDERS}</s-text>
      )}
      {(read || sales === "loading") && (
        <s-text color="subdued">
          Sales are for the whole store, up to yesterday. Per day uses the last
          30 days. Days of stock counts the stock at every location.
          {read?.latestOrderChangeAt &&
            ` Last order change: ${formatMoment(read.latestOrderChangeAt, timeZone)}.`}
        </s-text>
      )}
      {leftOut && <s-text tone="caution">{leftOut}</s-text>}
    </s-stack>
  );
}

const NO_SALES_TEXT = {
  loading: "Loading recent sales.",
  failed: "Recent sales could not be loaded. Reload the page to try again.",
  tooMany: TOO_MANY_ORDERS,
} as const;

/** "Why this number": where a line's stock and sales numbers come from. */
function LineNumbers({
  order,
  line,
  stock,
  sales,
}: {
  order: PurchaseOrderView;
  line: PurchaseOrderLineView;
  stock: LineStock | null;
  sales: LineSalesState;
}) {
  const numbers = salesOf(sales, line, stock);
  return (
    <s-stack direction="block" gap="base">
      <s-stack direction="block" gap="small-200">
        <s-heading>Stock</s-heading>
        <s-text>
          Available at {destinationName(order)}:{" "}
          {quantity(stock?.availableHere ?? null)}
        </s-text>
        <s-text>
          Available at all locations: {quantity(stock?.availableTotal ?? null)}
        </s-text>
        <s-text>
          Still to come on this order: {quantity(line.remainingQty)}
        </s-text>
        <s-text>
          Still to come here on other orders:{" "}
          {quantity(stock?.onOtherOrders ?? null)}
        </s-text>
      </s-stack>
      <s-stack direction="block" gap="small-200">
        <s-heading>Sales</s-heading>
        {numbers ? (
          <>
            <s-text>
              Sold in the last 30 days: {numbers.sold[30]}, 60 days:{" "}
              {numbers.sold[60]}, 90 days: {numbers.sold[90]}
            </s-text>
            <s-ordered-list>
              {numbers.steps.map((step) => (
                <s-list-item key={step}>{step}</s-list-item>
              ))}
            </s-ordered-list>
            <s-text color="subdued">
              Sales are counted for the whole store because Shopify does not say
              which location made each sale, so days of stock uses the stock at
              all locations. Today&apos;s sales count from tomorrow.
            </s-text>
          </>
        ) : (
          <s-text color="subdued">
            {NO_SALES_TEXT[typeof sales === "string" ? sales : "loading"]}
          </s-text>
        )}
      </s-stack>
    </s-stack>
  );
}
