import { useMemo, useState } from "react";
import {
  formatDecimal,
  formatMoney,
  MISSING_VALUE,
} from "../../lib/decimal-format";
import type { RecentSales } from "../../lib/analytics/recent-sales";
import {
  lineSalesNumbers,
  type LineSalesNumbers,
} from "../../lib/purchasing/line-numbers";
import type { LineStock } from "../../services/purchasing/line-insights.server";
import type {
  PurchaseOrderLineView,
  PurchaseOrderView,
} from "../../services/purchasing/purchase-order-view.server";
import { LineTable, type LineColumn } from "../lines/LineTable";
import { destinationName } from "./PurchaseOrderDetailsForm";
import { lineCodes, UNIT_COST_DIGITS } from "./PurchaseOrderLines";

const NUMBERS_MODAL_ID = "purchase-order-line-numbers";

/** Sales arrive after the page; "failed" when they could not be read. */
export type LineSalesState = RecentSales | "loading" | "failed";

function marginText(line: PurchaseOrderLineView): string {
  if (line.marginPercent !== null)
    return `${formatDecimal(line.marginPercent)}%`;
  return line.missingCost ? "No cost" : MISSING_VALUE;
}

function LineBadges({ line }: { line: PurchaseOrderLineView }) {
  if (!line.note && !line.missingCost && line.cancelledQty === 0) return null;
  return (
    <>
      {line.note && <s-text color="subdued">{line.note}</s-text>}
      {(line.missingCost || line.cancelledQty > 0) && (
        <s-stack direction="inline" gap="small-200">
          {line.missingCost && (
            <s-badge tone="warning">No cost on file</s-badge>
          )}
          {line.cancelledQty > 0 && (
            <s-badge>{line.cancelledQty} cancelled</s-badge>
          )}
        </s-stack>
      )}
    </>
  );
}

/**
 * The order's products across the full width, each with its stock and recent
 * sales beside the quantity and cost.
 */
export function OrderLines({
  order,
  stock,
  sales,
  editLineId,
  pageHref,
}: {
  order: PurchaseOrderView;
  /** Null when stock could not be read. */
  stock: ReadonlyMap<string, LineStock> | null;
  sales: LineSalesState;
  editLineId: string | null;
  pageHref: string;
}) {
  const [openLineId, setOpenLineId] = useState<string | null>(null);
  const salesByVariant = useMemo(() => {
    if (sales === "loading" || sales === "failed") return null;
    return new Map(
      order.lines.map((line) => [
        line.variantGid,
        lineSalesNumbers(
          sales,
          line.variantGid,
          stock?.get(line.variantGid)?.availableTotal ?? null,
        ),
      ]),
    );
  }, [order.lines, sales, stock]);

  const waiting = sales === "loading" ? "…" : MISSING_VALUE;
  const salesText =
    (pick: (numbers: LineSalesNumbers) => string | null) =>
    (line: PurchaseOrderLineView) => {
      const numbers = salesByVariant?.get(line.variantGid);
      return numbers ? (pick(numbers) ?? MISSING_VALUE) : waiting;
    };
  const stockText =
    (pick: (numbers: LineStock) => number | null) =>
    (line: PurchaseOrderLineView) => {
      const numbers = stock?.get(line.variantGid);
      return (numbers && pick(numbers)) ?? MISSING_VALUE;
    };
  const hasCharges = order.totals.chargesAmount !== "0.00";

  const columns: LineColumn<PurchaseOrderLineView>[] = [
    {
      key: "ordered",
      label: "Ordered",
      format: "numeric",
      phone: "key",
      render: (line) => line.orderedQty,
    },
    {
      key: "received",
      label: "Received",
      format: "numeric",
      render: (line) => line.receivedQty,
    },
    {
      key: "available",
      label: "Available",
      format: "numeric",
      phone: "key",
      render: stockText((numbers) => numbers.availableHere),
    },
    {
      key: "otherOrders",
      label: "On other orders",
      format: "numeric",
      render: stockText((numbers) => numbers.onOtherOrders),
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
      render: (line) =>
        `${formatMoney(line.unitCost, order.currency, UNIT_COST_DIGITS)}${
          line.discountPercentInput
            ? ` less ${formatDecimal(line.discountPercentInput)}%`
            : ""
        }`,
    },
    {
      key: "lineTotal",
      label: "Line total",
      format: "currency",
      render: (line) => formatMoney(line.netAmount, order.currency),
    },
    ...(hasCharges
      ? [
          {
            key: "landedCost",
            label: "Landed unit cost",
            format: "currency" as const,
            render: (line: PurchaseOrderLineView) =>
              formatMoney(
                line.landedUnitCost,
                order.currency,
                UNIT_COST_DIGITS,
              ),
          },
        ]
      : []),
    {
      key: "margin",
      label: "Margin",
      format: "numeric",
      render: marginText,
    },
    {
      key: "actions",
      label: "Actions",
      phone: "key",
      render: (line) => (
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
            onClick={() => setOpenLineId(line.id)}
          >
            Why
          </s-link>
        </s-stack>
      ),
    },
  ];

  const openLine = order.lines.find((line) => line.id === openLineId);
  return (
    <s-stack direction="block" gap="base">
      <LineTable
        rows={order.lines}
        rowKey={(line) => line.id}
        product={(line) => ({
          name: line.name,
          subtitle: lineCodes(line),
          imageUrl: stock?.get(line.variantGid)?.imageUrl,
          badges: <LineBadges line={line} />,
        })}
        columns={columns}
        phoneBelow={700}
        empty={
          <s-paragraph>
            {order.permissions.editLines
              ? "No products yet. Search below to add the first one."
              : "This purchase order has no products."}
          </s-paragraph>
        }
      />
      {order.lines.length > 0 && (
        <InsightNote stockRead={stock !== null} sales={sales} />
      )}
      <s-modal
        id={NUMBERS_MODAL_ID}
        heading={openLine?.name ?? "How these numbers are worked out"}
      >
        {openLine && (
          <LineNumbers
            order={order}
            line={openLine}
            stock={stock?.get(openLine.variantGid) ?? null}
            sales={salesByVariant?.get(openLine.variantGid) ?? null}
            waiting={sales === "loading"}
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

function InsightNote({
  stockRead,
  sales,
}: {
  stockRead: boolean;
  sales: LineSalesState;
}) {
  const problems = [
    stockRead ? null : "Stock levels could not be loaded.",
    sales === "failed" ? "Recent sales could not be loaded." : null,
  ].filter(Boolean);
  return (
    <s-text color="subdued">
      {problems.length > 0
        ? `${problems.join(" ")} The order itself is complete; reload the page to try again.`
        : "Sales are for the whole store, up to yesterday. Per day and days of stock use the last 30 days."}
    </s-text>
  );
}

/** "Why this number": where a line's stock and sales numbers come from. */
function LineNumbers({
  order,
  line,
  stock,
  sales,
  waiting,
}: {
  order: PurchaseOrderView;
  line: PurchaseOrderLineView;
  stock: LineStock | null;
  sales: LineSalesNumbers | null;
  waiting: boolean;
}) {
  const count = (units: number | null | undefined) => units ?? MISSING_VALUE;
  return (
    <s-stack direction="block" gap="base">
      <s-stack direction="block" gap="small-200">
        <s-heading>Stock</s-heading>
        <s-text>
          Available at {destinationName(order)}: {count(stock?.availableHere)}
        </s-text>
        <s-text>
          Available at all locations: {count(stock?.availableTotal)}
        </s-text>
        <s-text>Still to come on this order: {line.remainingQty}</s-text>
        <s-text>
          Still to come here on other orders: {count(stock?.onOtherOrders)}
        </s-text>
      </s-stack>
      <s-stack direction="block" gap="small-200">
        <s-heading>Sales</s-heading>
        {sales ? (
          <>
            <s-text>
              Sold in the last 30 days: {sales.sold[30]}, 60 days:{" "}
              {sales.sold[60]}, 90 days: {sales.sold[90]}
            </s-text>
            <s-ordered-list>
              {sales.steps.map((step) => (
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
            {waiting
              ? "Loading recent sales."
              : "Recent sales could not be loaded. Reload the page to try again."}
          </s-text>
        )}
      </s-stack>
    </s-stack>
  );
}
