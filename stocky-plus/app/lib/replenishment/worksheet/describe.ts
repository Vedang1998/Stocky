/**
 * Merchant-facing wording for worksheets. Shared by the screens and the
 * export so the same run is described the same way everywhere.
 */
import type { AbcClass } from "../../analytics/abc-parity";
import type { LocalDate } from "../local-date";
import { div, mul, rational, sign, sub, toFixed, type Rational } from "../rational";
import type { StockStatus } from "../stock-health";
import {
  INCOMING_SOURCE_LABELS,
  type IncomingNotCounted,
  type IncomingSource,
  type MethodParameters,
  type WarningCode,
} from "../types";

const DATE_FORMAT = new Intl.DateTimeFormat("en-US", {
  dateStyle: "medium",
  timeZone: "UTC",
});

/** "2026-11-09" as "Nov 9, 2026". The date is already in the shop's calendar. */
export function formatLocalDate(date: LocalDate): string {
  return DATE_FORMAT.format(new Date(`${date}T00:00:00Z`));
}

export function formatInstant(instant: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-US", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone,
  }).format(instant);
}

function days(count: number): string {
  return count === 1 ? "1 day" : `${count} days`;
}

export function describeMethod(params: MethodParameters): string {
  switch (params.method) {
    case "LAST_X_DAYS":
      return `Sales from the last ${days(params.sampleDays)}, to cover ${days(params.suggestDays)}`;
    case "CUSTOM_RANGE":
      return `Sales from ${formatLocalDate(params.startDate)} to ${formatLocalDate(params.endDate)}, to cover ${days(params.suggestDays)}`;
    case "SAME_PERIOD_LAST_YEAR":
      return `Sales from the same ${days(params.suggestDays)} last year`;
    case "FILL_SHELVES":
      return "Fill shelves to each variant's shelf limit";
    case "FILL_SHELVES_IF_BELOW_MIN":
      return "Fill shelves when stock is below the minimum";
    case "TARGET_STOCK_LEVEL":
      return `Bring every variant to ${params.targetQuantity.toLocaleString("en-US")} in stock`;
  }
}

const NOT_COUNTED_LABELS: Record<IncomingNotCounted["source"], string> = {
  SHOPIFY_INCOMING: "in Shopify incoming",
  APP_PURCHASE_ORDERS: "on open ProPo purchase orders",
  APP_TRANSFERS: "on ProPo transfers",
};

function units(count: number): string {
  return `${count.toLocaleString("en-US")} ${count === 1 ? "unit" : "units"}`;
}

/** The incoming stock a worksheet counted, and what else is on its way. */
export function describeIncoming(
  source: IncomingSource,
  notCounted: readonly IncomingNotCounted[] = [],
  onTransfers = 0,
): string {
  const label =
    onTransfers > 0
      ? `${INCOMING_SOURCE_LABELS[source]} and ${units(onTransfers)} on ProPo transfers`
      : INCOMING_SOURCE_LABELS[source];
  if (notCounted.length === 0) return label;
  const parts = notCounted.map(
    ({ source: other, units: left }) => `${units(left)} ${NOT_COUNTED_LABELS[other]}`,
  );
  return `${label} (not counted: ${parts.join(", ")})`;
}

export function describeSelection(
  selection: { vendor: string | null; productType: string | null },
  supplierName: string | null,
): string {
  const parts = [
    selection.vendor ? `Vendor: ${selection.vendor}` : null,
    selection.productType ? `Type: ${selection.productType}` : null,
    supplierName ? `Supplier: ${supplierName}` : null,
  ].filter((part): part is string => part != null);
  return parts.length > 0 ? parts.join(", ") : "All products";
}

export const STOCK_STATUS_LABELS: Record<StockStatus, string> = {
  OUT_OF_STOCK: "Out of stock",
  LOW: "Low",
  OK: "In stock",
  UNKNOWN: "Unknown",
};

/** Short labels for the row; the full sentence is in the row's detail. */
export const WARNING_LABELS: Record<WarningCode, string> = {
  NOT_TRACKED: "Not tracked",
  INVENTORY_UNKNOWN: "Stock unknown",
  INCOMING_UNKNOWN: "Incoming unknown",
  HISTORY_UNAVAILABLE: "No sales history",
  HISTORY_PARTIAL: "Partial sales history",
  SALES_EVIDENCE_UNTRUSTED: "Check sales",
  NEGATIVE_NET_SALES: "More returned than sold",
  NEGATIVE_AVAILABLE: "Oversold",
  SHELF_LIMIT_MISSING: "No shelf limit",
  MINIMUM_MISSING: "No minimum",
  MINIMUM_ABOVE_SHELF_LIMIT: "Minimum above shelf limit",
  PACK_SIZE_MISSING: "No pack size",
  MOQ_MISSING: "No minimum order",
  LEAD_TIME_MISSING: "No lead time",
};

function parseDecimal(text: string | null): Rational | null {
  const match = text == null ? null : /^(-?)(\d+)(?:\.(\d+))?$/.exec(text);
  if (!match) return null;
  const [, minus, whole, fraction = ""] = match;
  const digits = BigInt(whole + fraction);
  return rational(minus ? -digits : digits, 10n ** BigInt(fraction.length));
}

/**
 * Net sales per day over the worksheet's sales period, to two decimals.
 * Null when the row has no sales figure or the period is unknown.
 */
export function revenuePerDay(revenue: string | null, days: number | null): string | null {
  const value = parseDecimal(revenue);
  if (!value || days == null || !Number.isSafeInteger(days) || days <= 0) return null;
  return toFixed(div(value, rational(days)), 2);
}

/** What each ABC/U class means, for the row's detail. */
export const ABC_CLASS_DESCRIPTIONS: Record<AbcClass, string> = {
  A: "Among the variants that make the first 80% of the shop's net sales over the last eight weeks",
  B: "Among the variants that make the next 15% of the shop's net sales over the last eight weeks",
  C: "Among the variants that make the last 5% of the shop's net sales over the last eight weeks, or sold nothing",
  U: "Not ranked: the variant, or the shop's order history in this app, is newer than eight weeks",
};

/**
 * Margin (profit as a share of price) and markup (profit as a share of
 * cost), as percentages to one decimal. Null when the base is not positive,
 * where a percentage would mean nothing.
 */
export function marginAndMarkup(
  price: string | null,
  cost: string | null,
): { margin: string | null; markup: string | null } {
  const priceValue = parseDecimal(price);
  const costValue = parseDecimal(cost);
  if (!priceValue || !costValue) return { margin: null, markup: null };
  const profit = sub(priceValue, costValue);
  const percent = (base: Rational) =>
    sign(base) > 0 ? toFixed(mul(div(profit, base), rational(100)), 1) : null;
  return { margin: percent(priceValue), markup: percent(costValue) };
}

/** Why a row has no margin or markup, when it has none. */
export type MarginGap = "NO_COST" | "NO_PRICE" | "CURRENCY_UNKNOWN" | "CURRENCIES_DIFFER";

/**
 * A row's margin and markup on the supplier's listed cost when there is one,
 * otherwise the Shopify unit cost. When they cannot be worked out, `gap` says
 * why: no cost or no price on file, a currency that is not known, or a price
 * and cost in different currencies (comparing them would mean nothing).
 */
export function lineMargin(line: {
  priceAmount: string | null;
  priceCurrencyCode: string | null;
  unitCostAmount: string | null;
  unitCostCurrencyCode: string | null;
  supplierCostAmount: string | null;
  supplierCostCurrencyCode: string | null;
}): { margin: string | null; markup: string | null; gap: MarginGap | null } {
  const cost = line.supplierCostAmount ?? line.unitCostAmount;
  const costCurrency =
    line.supplierCostAmount != null ? line.supplierCostCurrencyCode : line.unitCostCurrencyCode;
  const none = (gap: MarginGap) => ({ margin: null, markup: null, gap });
  if (cost == null) return none("NO_COST");
  if (line.priceAmount == null) return none("NO_PRICE");
  if (!costCurrency || !line.priceCurrencyCode) return none("CURRENCY_UNKNOWN");
  if (costCurrency !== line.priceCurrencyCode) return none("CURRENCIES_DIFFER");
  return { ...marginAndMarkup(line.priceAmount, cost), gap: null };
}

/** Short words for a margin or markup cell that has no figure. */
export const MARGIN_GAP_CELL: Record<MarginGap, string> = {
  NO_COST: "No cost",
  NO_PRICE: "No price",
  CURRENCY_UNKNOWN: "Currency unknown",
  CURRENCIES_DIFFER: "Other currency",
};

/** The sentence the row detail shows under a margin it cannot work out. */
export const MARGIN_GAP_SENTENCE: Record<MarginGap, string> = {
  NO_COST:
    "Margin and markup need a cost, and none was on file when this worksheet was made. A new worksheet picks up a cost added since.",
  NO_PRICE:
    "Margin and markup need a price, and none was on file when this worksheet was made.",
  CURRENCY_UNKNOWN:
    "Margin and markup are not shown because the currency of the price or the cost is not known.",
  CURRENCIES_DIFFER:
    "Margin and markup are not shown because the price and the cost are in different currencies.",
};
