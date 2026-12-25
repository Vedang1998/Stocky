import { useFetcher } from "react-router";
import { useChangesLocked } from "./changes-locked";
import { Fragment, type ReactNode } from "react";
import { formatDecimal, MISSING_VALUE } from "../../lib/decimal-format";
import { variantLabel } from "../../lib/replenishment/worksheet/labels";
import { MAX_QUANTITY, type WarningCode } from "../../lib/replenishment/types";
import {
  formatLocalDate,
  lineMargin,
  MARGIN_GAP_CELL,
  revenuePerDay,
  STOCK_STATUS_LABELS,
  WARNING_LABELS,
} from "../../lib/replenishment/worksheet/describe";
import type { WorksheetColumn } from "../../lib/replenishment/worksheet/columns";
import type { WorksheetLine } from "../../lib/replenishment/worksheet/store.server";
import type { WorksheetSortKey, WorksheetView } from "../../lib/replenishment/worksheet/view";
import type { SmartForecastColumn, WorksheetActionResult } from "./types";
import { lowestPlanWith } from "../../billing/plans";
import { money, percent, quantity, units } from "./format";
import type { LineDetailContext } from "./LineDetailModal";
import { viewHref } from "./WorksheetViewControls";

const STATUS_TONES = {
  OUT_OF_STOCK: "critical",
  LOW: "warning",
  OK: "success",
  UNKNOWN: "neutral",
} as const;

const WARNINGS_SHOWN = 2;

function SortableHeader({
  label,
  sortKey,
  view,
  path,
  numeric = false,
  listSlot,
}: {
  label: string;
  sortKey: WorksheetSortKey;
  view: WorksheetView;
  path: string;
  numeric?: boolean;
  /** "primary" makes this column the row's heading in the narrow list layout. */
  listSlot?: "primary";
}) {
  const active = view.sort.key === sortKey;
  const ascending = view.sort.direction === "asc";
  return (
    <s-table-header
      {...(numeric ? { format: "numeric" as const } : {})}
      {...(listSlot ? { listSlot } : {})}
    >
      <s-link
        href={viewHref(path, view, { sortKey })}
        accessibilityLabel={
          active
            ? `${label}, sorted ${ascending ? "ascending" : "descending"}. Reverse the order.`
            : `Sort by ${label}`
        }
      >
        {active ? `${label} ${ascending ? "↑" : "↓"}` : label}
      </s-link>
    </s-table-header>
  );
}

export function QuantityCell({ line }: { line: WorksheetLine }) {
  const fetcher = useFetcher<WorksheetActionResult>();
  const locked = useChangesLocked();
  const result = fetcher.data?.intent === "setQuantity" ? fetcher.data : null;

  if (line.purchaseOrderId) {
    return (
      <s-stack direction="block" gap="small-200">
        <s-text>{quantity(line.orderQuantity)}</s-text>
        <s-badge tone="success">On {line.purchaseOrderNumber ?? "a purchase order"}</s-badge>
      </s-stack>
    );
  }

  const save = (value: string) => {
    fetcher.submit({ intent: "setQuantity", lineId: line.id, quantity: value }, { method: "post" });
  };

  return (
    <s-stack direction="block" gap="small-200">
      <s-number-field
        label={`Order quantity for ${variantLabel(line)}`}
        labelAccessibilityVisibility="exclusive"
        min={0}
        max={MAX_QUANTITY}
        step={1}
        value={String(line.orderQuantity)}
        {...(locked ? { disabled: true } : {})}
        error={
          result && !result.ok
            ? `${result.message} Until then this row orders ${quantity(line.orderQuantity)}.`
            : undefined
        }
        onChange={(event) => {
          const value = event.currentTarget.value.trim();
          if (value !== String(line.orderQuantity)) save(value);
        }}
      />
      {line.finalQuantity != null && (
        <s-stack direction="inline" gap="small-200" alignItems="center">
          <s-badge tone="info">Edited</s-badge>
          <s-button
            variant="tertiary"
            accessibilityLabel={`Return ${variantLabel(line)} to the suggested quantity`}
            {...(locked ? { disabled: true } : {})}
            onClick={() => save("")}
          >
            Use suggestion
          </s-button>
        </s-stack>
      )}
    </s-stack>
  );
}

export function Suggested({ line }: { line: WorksheetLine }) {
  if (line.suggestedQuantity == null) return <s-text color="subdued">None</s-text>;
  if (line.parityQuantity != null && line.parityQuantity !== line.suggestedQuantity) {
    return (
      <s-stack direction="block" gap="small-200" alignItems="end">
        <s-text>{quantity(line.suggestedQuantity)}</s-text>
        <s-text color="subdued">{quantity(line.parityQuantity)} before supplier rules</s-text>
      </s-stack>
    );
  }
  return <s-text>{quantity(line.suggestedQuantity)}</s-text>;
}

function Warnings({ codes }: { codes: WarningCode[] }) {
  const shown = codes.slice(0, WARNINGS_SHOWN);
  const hidden = codes.length - shown.length;
  return (
    <>
      {shown.map((code) => (
        <s-badge key={code} tone="caution">
          {WARNING_LABELS[code] ?? code}
        </s-badge>
      ))}
      {hidden > 0 && <s-badge tone="caution">+{hidden} more</s-badge>}
    </>
  );
}

/** The row's minimum and shelf limit, when either is set, as "Min 4 · Max 12". */
function levelsLabel(line: WorksheetLine): string | null {
  const { minimumQuantity, shelfLimitQuantity } = line.detail.levels;
  const parts = [
    minimumQuantity != null ? `Min ${quantity(minimumQuantity)}` : null,
    shelfLimitQuantity != null ? `Max ${quantity(shelfLimitQuantity)}` : null,
  ].filter((part): part is string => part != null);
  return parts.length > 0 ? parts.join(" · ") : null;
}

/** Numbers of the open purchase orders each variant is on, by variant id. */
export type OpenOrders = Readonly<Record<string, readonly string[]>>;

/**
 * The row's state at a glance: stock status, whether it is waiting to be
 * ordered, other open orders it is already on, its planning levels and any
 * warnings.
 */
function StatusBadges({ line, openOrders }: { line: WorksheetLine; openOrders?: OpenOrders }) {
  const levels = levelsLabel(line);
  // Once this row is ordered, its own order shows in the order column.
  const alreadyOn = line.purchaseOrderId ? [] : (openOrders?.[line.variantGid] ?? []);
  return (
    <s-stack direction="inline" gap="small-200">
      <s-badge tone={STATUS_TONES[line.stockStatus]}>{STOCK_STATUS_LABELS[line.stockStatus]}</s-badge>
      {!line.purchaseOrderId && line.orderQuantity > 0 && <s-badge tone="info">Order now</s-badge>}
      {alreadyOn.length > 0 && (
        <s-badge tone="caution">
          Already on {alreadyOn[0]}
          {alreadyOn.length > 1 ? ` +${alreadyOn.length - 1}` : ""}
        </s-badge>
      )}
      {levels && <s-badge tone="neutral">{levels}</s-badge>}
      <Warnings codes={line.warningCodes} />
    </s-stack>
  );
}

/** Wraps "Out by Dec 26, 2026" once, before the date. */
const RUN_OUT_MIN_WIDTH = "88px";

/** Days of stock left and the day it runs out, when sales give one. */
export function DaysOfStock({ line }: { line: WorksheetLine }) {
  if (line.daysOfStock == null) return MISSING_VALUE;
  return (
    <s-stack direction="block" gap="none" alignItems="end">
      <s-text>{formatDecimal(line.daysOfStock)}</s-text>
      {line.depletionDate && (
        <s-box minInlineSize={RUN_OUT_MIN_WIDTH}>
          <s-text color="subdued">Out by {formatLocalDate(line.depletionDate)}</s-text>
        </s-box>
      )}
    </s-stack>
  );
}

/** Photo, name and variant, with the row's badges under them when asked. */
export function ProductCell({
  line,
  badges,
  openOrders,
}: {
  line: WorksheetLine;
  badges: boolean;
  openOrders?: OpenOrders;
}) {
  return (
    <s-grid gridTemplateColumns="auto 1fr" gap="small-200" alignItems="center">
      <s-thumbnail size="small" src={line.imageUrl ?? undefined} alt="" />
      <s-stack direction="block" gap="small-400">
        <s-text type="strong">{line.productTitle}</s-text>
        {variantLabel(line) !== line.productTitle && (
          <s-text color="subdued">{line.variantTitle}</s-text>
        )}
        {badges && <StatusBadges line={line} openOrders={openOrders} />}
      </s-stack>
    </s-grid>
  );
}

/** A tick box that puts the row on the next purchase order. */
export function TickCell({ line, name }: { line: WorksheetLine; name: string }) {
  const locked = useChangesLocked();
  const orderable = !line.purchaseOrderId && line.orderQuantity > 0;
  return (
    <s-checkbox
      name={name}
      value={line.id}
      accessibilityLabel={`Order ${variantLabel(line)}`}
      {...(!orderable || locked ? { disabled: true } : {})}
    />
  );
}

/** What a cell needs to know about the worksheet beyond its own row. */
type CellContext = Pick<LineDetailContext, "currencyCode" | "salesDays"> & {
  smartForecast: SmartForecastColumn;
};

/** The product column's narrowest width: a thumbnail and a readable name. */
const PRODUCT_MIN_WIDTH = "240px";

const SMART_FORECAST_STATUS_TEXT = {
  PLAN: `${lowestPlanWith("forecast.smart")?.displayName ?? "Higher"} plan`,
  METHOD: "Last X days only",
  SETTINGS: "Make a new worksheet",
  UNAVAILABLE: "Not available now",
} as const;

/**
 * A row's Smart Forecast: the units expected over the days to cover and the
 * method used. Advice beside the parity suggestion, which it never changes.
 */
function SmartForecastCellView({
  line,
  column,
}: {
  line: WorksheetLine;
  column: SmartForecastColumn;
}) {
  if (column.status === "OFF") return MISSING_VALUE;
  if (column.status !== "OK") {
    return <s-text color="subdued">{SMART_FORECAST_STATUS_TEXT[column.status]}</s-text>;
  }
  const cell = column.byRow[line.id];
  if (!cell || cell.forecastUnits == null) return MISSING_VALUE;
  // When the recent average is kept, the worksheet's own Forecast demand is
  // the figure to read; a recalculated one beside it would only differ.
  if (cell.outcome !== "SELECTED") {
    return <s-text color="subdued">Recent average kept</s-text>;
  }
  return (
    <s-stack direction="block" gap="none">
      <s-text>{units(cell.forecastUnits)}</s-text>
      <s-text color="subdued">{cell.label}</s-text>
    </s-stack>
  );
}

type ColumnSpec = {
  label: string;
  /** Null for a column the database does not sort by. */
  sortKey: WorksheetSortKey | null;
  numeric: boolean;
  cell: (line: WorksheetLine, context: CellContext) => ReactNode;
};

/**
 * A margin or markup figure, or the reason there is none, so a blank for a
 * missing cost reads differently from one for a price in another currency.
 */
function marginCell(line: WorksheetLine, field: "margin" | "markup"): ReactNode {
  const result = lineMargin(line);
  const value = result[field];
  if (value != null || result.gap == null) return percent(value);
  return <s-text color="subdued">{MARGIN_GAP_CELL[result.gap]}</s-text>;
}

const COLUMNS: Record<WorksheetColumn, ColumnSpec> = {
  sku: {
    label: "SKU",
    sortKey: "sku",
    numeric: false,
    cell: (line) => line.sku ?? MISSING_VALUE,
  },
  barcode: {
    label: "Barcode",
    sortKey: null,
    numeric: false,
    cell: (line) => line.barcode ?? MISSING_VALUE,
  },
  supplier: {
    label: "Supplier",
    sortKey: "supplier",
    numeric: false,
    cell: (line) =>
      line.supplierName ?? (
        <s-text color="subdued">
          {line.supplierCount > 1 ? `${line.supplierCount} suppliers, none preferred` : "None"}
        </s-text>
      ),
  },
  vendorSku: {
    label: "Supplier SKU",
    sortKey: null,
    numeric: false,
    cell: (line) => line.vendorSku ?? MISSING_VALUE,
  },
  abc: {
    label: "ABC",
    sortKey: "abc",
    numeric: false,
    cell: (line) =>
      line.abcClass ? <s-badge tone="neutral">{line.abcClass}</s-badge> : MISSING_VALUE,
  },
  price: {
    label: "Price",
    sortKey: null,
    numeric: true,
    cell: (line) => money(line.priceAmount, line.priceCurrencyCode),
  },
  shopifyCost: {
    label: "Shopify unit cost",
    sortKey: null,
    numeric: true,
    cell: (line) => money(line.unitCostAmount, line.unitCostCurrencyCode, 4),
  },
  supplierCost: {
    label: "Supplier cost",
    sortKey: null,
    numeric: true,
    cell: (line) => money(line.supplierCostAmount, line.supplierCostCurrencyCode, 4),
  },
  margin: {
    label: "Margin",
    sortKey: null,
    numeric: true,
    cell: (line) => marginCell(line, "margin"),
  },
  markup: {
    label: "Markup",
    sortKey: null,
    numeric: true,
    cell: (line) => marginCell(line, "markup"),
  },
  available: {
    label: "Available",
    sortKey: "available",
    numeric: true,
    cell: (line) => quantity(line.availableQuantity),
  },
  onHand: {
    label: "On hand",
    sortKey: null,
    numeric: true,
    cell: (line) => quantity(line.onHandQuantity),
  },
  committed: {
    label: "Committed",
    sortKey: null,
    numeric: true,
    cell: (line) => quantity(line.committedQuantity),
  },
  incoming: {
    label: "Incoming",
    sortKey: "incoming",
    numeric: true,
    cell: (line) => quantity(line.incomingQuantity),
  },
  netUnits: {
    label: "Net sold",
    sortKey: "netUnits",
    numeric: true,
    cell: (line) => quantity(line.netUnits),
  },
  orders: {
    label: "Sales orders",
    sortKey: null,
    numeric: true,
    cell: (line) => quantity(line.distinctOrders),
  },
  revenue: {
    label: "Net sales",
    sortKey: null,
    numeric: true,
    cell: (line, { currencyCode }) => money(line.revenueAmount, currencyCode),
  },
  unitsPerDay: {
    label: "Per day",
    sortKey: "unitsPerDay",
    numeric: true,
    cell: (line) => formatDecimal(line.unitsPerDay),
  },
  revenuePerDay: {
    label: "Net sales per day",
    sortKey: null,
    numeric: true,
    cell: (line, { currencyCode, salesDays }) =>
      money(revenuePerDay(line.revenueAmount, salesDays), currencyCode),
  },
  daysOfStock: {
    label: "Days of stock",
    sortKey: "daysOfStock",
    numeric: true,
    cell: (line) => <DaysOfStock line={line} />,
  },
  leadTime: {
    label: "Lead time",
    sortKey: null,
    numeric: true,
    cell: (line) =>
      line.leadTimeDays == null
        ? MISSING_VALUE
        : line.leadTimeDays === 1
          ? "1 day"
          : `${line.leadTimeDays.toLocaleString("en-US")} days`,
  },
  reorderPoint: {
    label: "Reorder point",
    sortKey: null,
    numeric: true,
    cell: (line) => quantity(line.reorderPoint),
  },
  forecastDemand: {
    label: "Forecast demand",
    sortKey: null,
    numeric: true,
    cell: (line) => formatDecimal(line.forecastDemand),
  },
  smartForecast: {
    label: "Smart Forecast",
    sortKey: null,
    numeric: true,
    cell: (line, { smartForecast }) => <SmartForecastCellView line={line} column={smartForecast} />,
  },
  packSize: {
    label: "Pack size",
    sortKey: null,
    numeric: true,
    cell: (line) => quantity(line.packSize),
  },
};

export function WorksheetTable({
  lines,
  columns,
  currencyCode,
  salesDays,
  smartForecast,
  view,
  path,
  detailModalId,
  onOpenDetail,
  tickName,
  openOrders,
}: {
  lines: WorksheetLine[];
  /** The optional columns to show, in table order. */
  columns: readonly WorksheetColumn[];
  currencyCode: string | null;
  /** Days in the sales period, for sales per day; null when not recorded. */
  salesDays: number | null;
  /** The Smart Forecast column's data; only read when that column is shown. */
  smartForecast: SmartForecastColumn;
  view: WorksheetView;
  path: string;
  detailModalId: string;
  onOpenDetail: (line: WorksheetLine) => void;
  /**
   * When set, a first column of tick boxes submitted under this name. The
   * order columns then come before the data columns, so a table wider than the
   * window scrolls the data, never the order box, out of sight, and the row's
   * badges sit under the product name.
   */
  tickName?: string;
  /** Marks rows whose variant is already on an open purchase order. */
  openOrders?: OpenOrders;
}) {
  const header = { view, path };
  const cellContext: CellContext = { currencyCode, salesDays, smartForecast };
  const dataHeaders = (
    <Fragment key="data">
      {columns.map((column) => {
        const spec = COLUMNS[column];
        return spec.sortKey ? (
          <SortableHeader
            key={column}
            label={spec.label}
            sortKey={spec.sortKey}
            numeric={spec.numeric}
            {...header}
          />
        ) : (
          <s-table-header key={column} {...(spec.numeric ? { format: "numeric" as const } : {})}>
            {spec.label}
          </s-table-header>
        );
      })}
    </Fragment>
  );
  const orderHeaders = (
    <Fragment key="order">
      <SortableHeader label="Suggested" sortKey="suggested" numeric {...header} />
      <SortableHeader label="Order" sortKey="order" numeric {...header} />
      {!tickName && <s-table-header>Status</s-table-header>}
      <s-table-header>Details</s-table-header>
    </Fragment>
  );
  const dataCells = (line: WorksheetLine) => (
    <Fragment key="data">
      {columns.map((column) => (
        <s-table-cell key={column}>{COLUMNS[column].cell(line, cellContext)}</s-table-cell>
      ))}
    </Fragment>
  );
  const orderCells = (line: WorksheetLine) => (
    <Fragment key="order">
      <s-table-cell>
        <Suggested line={line} />
      </s-table-cell>
      <s-table-cell>
        <QuantityCell line={line} />
      </s-table-cell>
      {!tickName && (
        <s-table-cell>
          <StatusBadges line={line} />
        </s-table-cell>
      )}
      <s-table-cell>
        <s-button
          variant="tertiary"
          commandFor={detailModalId}
          command="--show"
          accessibilityLabel={`How the quantity for ${variantLabel(line)} was calculated`}
          onClick={() => onOpenDetail(line)}
        >
          View
        </s-button>
      </s-table-cell>
    </Fragment>
  );
  return (
    <s-table>
      <s-table-header-row>
        {tickName && (
          <s-table-header>
            <s-text accessibilityVisibility="exclusive">Select</s-text>
          </s-table-header>
        )}
        <SortableHeader label="Product" sortKey="product" listSlot="primary" {...header} />
        {tickName ? [orderHeaders, dataHeaders] : [dataHeaders, orderHeaders]}
      </s-table-header-row>
      <s-table-body>
        {lines.map((line) => (
          <s-table-row key={line.id}>
            {tickName && (
              <s-table-cell>
                <TickCell line={line} name={tickName} />
              </s-table-cell>
            )}
            <s-table-cell>
              {/* A floor on the product column: with many columns on, the
                  table scrolls sideways instead of squeezing the name into
                  the next column. */}
              <s-box minInlineSize={PRODUCT_MIN_WIDTH}>
                <ProductCell line={line} badges={tickName != null} openOrders={openOrders} />
              </s-box>
            </s-table-cell>
            {tickName ? [orderCells(line), dataCells(line)] : [dataCells(line), orderCells(line)]}
          </s-table-row>
        ))}
      </s-table-body>
    </s-table>
  );
}
