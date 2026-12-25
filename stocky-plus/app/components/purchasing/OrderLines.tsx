import {
  memo,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useFetcher } from "react-router";
import { leftOutText } from "../../lib/analytics/recent-sales";
import { formatMoney, MISSING_VALUE } from "../../lib/decimal-format";
import { destinationName, formatMoment } from "../../lib/purchasing/display";
import {
  lineSalesNumbers,
  type LineSalesNumbers,
  type LineSalesRead,
} from "../../lib/purchasing/line-numbers";
import {
  LINES_PER_PAGE,
  matchingLines,
  pageCount,
  pageOfLine,
} from "../../lib/purchasing/line-pages";
import { undeliveredUnits } from "../../lib/purchasing/order-page";
import type { clientLoader } from "../../routes/app.purchase-orders_.$id_.sales";
import type { LineStock } from "../../services/purchasing/line-insights.server";
import type {
  PurchaseOrderLineView,
  PurchaseOrderView,
} from "../../services/purchasing/purchase-order-view.server";
import { revealFeedback } from "../ActionFeedback";
import { LineTable, type LineColumn } from "../lines/LineTable";
import { plural, quantity } from "../replenishment/format";
import {
  lineCodes,
  LineNotes,
  Margin,
  noProductsText,
  UNIT_COST_DIGITS,
  unitCostText,
} from "./line-cells";

const NUMBERS_MODAL_ID = "purchase-order-line-numbers";

/** The button that opens a line in the editor. */
export const editButtonId = (lineId: string) => `edit-line-${lineId}`;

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
};

/** What was typed to find a line, and which page of the matching ones shows. */
function useLinePages(
  lines: readonly PurchaseOrderLineView[],
  editLineId: string | null,
) {
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(() => pageOfLine(lines, editLineId));
  const [count, setCount] = useState(lines.length);
  if (count !== lines.length) {
    setCount(lines.length);
    // Products are added at the end: show the one just added.
    if (lines.length > count) {
      setQuery("");
      setPage(pageCount(lines.length));
    }
  }
  const long = lines.length > LINES_PER_PAGE;
  const sought = useDeferredValue(query);
  const matching = useMemo(
    () => (long ? matchingLines(lines, sought) : lines),
    [long, lines, sought],
  );
  const pages = pageCount(matching.length);
  const current = Math.min(page, pages);
  const start = (current - 1) * LINES_PER_PAGE;
  const shown = useMemo(
    () => matching.slice(start, start + LINES_PER_PAGE),
    [matching, start],
  );
  return {
    long,
    query,
    find: (typed: string) => {
      setQuery(typed);
      setPage(1);
    },
    matching: matching.length,
    shown,
    start,
    page: current,
    pages,
    setPage,
  };
}

/**
 * The order's products across the full width, each with its stock and recent
 * sales beside the quantity and cost.
 */
export function OrderLines(props: OrderLinesProps) {
  const { order, stock, sales, timeZone, editLineId } = props;
  const view = useLinePages(order.lines, editLineId);
  const top = useRef<HTMLDivElement>(null);
  const [openLineId, setOpenLineId] = useState<string | null>(null);
  const openLine = order.lines.find((line) => line.id === openLineId);

  if (order.lines.length === 0) {
    return (
      <s-paragraph>{noProductsText(order.permissions.editLines)}</s-paragraph>
    );
  }
  return (
    <s-stack direction="block" gap="base">
      {view.long && (
        <div ref={top} tabIndex={-1} style={{ outline: "none" }}>
          <s-query-container>
            <s-grid
              gridTemplateColumns="@container (inline-size > 700px) 1fr auto, 1fr"
              gap="base"
              alignItems="end"
            >
              <s-search-field
                label="Find a product on this order"
                placeholder="Product name, SKU, barcode or note"
                value={view.query}
                onInput={(event) => view.find(event.currentTarget.value)}
              />
              <LinePager view={view} onTurn={view.setPage} />
            </s-grid>
          </s-query-container>
        </div>
      )}
      {view.shown.length === 0 ? (
        <s-paragraph>
          No products on this order match “{view.query}”.
        </s-paragraph>
      ) : (
        <LinesTable
          order={order}
          lines={view.shown}
          stock={stock}
          sales={sales}
          editLineId={editLineId}
          onExplain={setOpenLineId}
        />
      )}
      {view.pages > 1 && (
        <LinePager
          view={view}
          onTurn={(page) => {
            view.setPage(page);
            // The next page is read from its first row.
            if (top.current) revealFeedback(top.current, true);
          }}
        />
      )}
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

function LinePager({
  view: { start, shown, matching, page, pages },
  onTurn,
}: {
  view: ReturnType<typeof useLinePages>;
  onTurn: (page: number) => void;
}) {
  return (
    <s-stack direction="inline" gap="base" alignItems="center">
      <s-text color="subdued">
        {pages > 1
          ? `${quantity(start + 1)} to ${quantity(start + shown.length)} of ${quantity(matching)} products`
          : plural(matching, "product", "products")}
      </s-text>
      {pages > 1 && (
        <s-stack direction="inline" gap="small-200">
          <s-button
            accessibilityLabel="Previous products"
            onClick={() => onTurn(page - 1)}
            {...(page <= 1 ? { disabled: true } : {})}
          >
            Previous
          </s-button>
          <s-button
            accessibilityLabel="Next products"
            onClick={() => onTurn(page + 1)}
            {...(page >= pages ? { disabled: true } : {})}
          >
            Next
          </s-button>
        </s-stack>
      )}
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

// Memoised: opening a line's explanation, the details form or typing in the
// search field changes none of the rows.
const LinesTable = memo(function LinesTable({
  order,
  lines,
  stock,
  sales,
  editLineId,
  onExplain,
}: Omit<OrderLinesProps, "timeZone"> & {
  /** The order's lines that show now. */
  lines: readonly PurchaseOrderLineView[];
  onExplain: (lineId: string) => void;
}) {
  const rows = lines.map((line) => {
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
      actions={({ line }) => (
        <s-grid gridTemplateColumns="auto auto" justifyContent="start">
          {order.permissions.editLines && (
            <s-button
              id={editButtonId(line.id)}
              variant="tertiary"
              href={`/app/purchase-orders/${order.id}?edit=${encodeURIComponent(line.id)}`}
              accessibilityLabel={`Edit ${line.name}`}
            >
              {line.id === editLineId ? "Editing" : "Edit"}
            </s-button>
          )}
          <s-button
            variant="tertiary"
            commandFor={NUMBERS_MODAL_ID}
            command="--show"
            accessibilityLabel={`How the numbers for ${line.name} are worked out`}
            onClick={() => onExplain(line.id)}
          >
            Why
          </s-button>
        </s-grid>
      )}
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
          {undeliveredUnits(order) > 0
            ? "Not delivered on this order"
            : "Still to come on this order"}
          : {quantity(line.remainingQty)}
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
