/**
 * The value of stock in transit: what the units that left the source and are
 * not yet in stock at the destination are worth at Shopify's unit cost. Types
 * and wording only, for the server and the browser; the arithmetic is in
 * transfer-value.server.ts.
 */
import { formatMoney } from "../../lib/decimal-format";
import { unitCount } from "./transfer-display";

export interface InTransitValue {
  /**
   * Units that left the source and are not in stock at the destination yet,
   * not rejected there and not put back at the source.
   */
  units: number;
  /**
   * Those units at Shopify's unit cost as last synced: a plain decimal for
   * each currency (a shop's costs have one). Empty when no unit has a cost.
   */
  totals: Array<{ currencyCode: string; amount: string }>;
  /** Units of items with no unit cost; they are not in the totals. */
  uncostedUnits: number;
}

/** What every transfer in transit holds together. */
export interface ShopInTransitValue extends InTransitValue {
  /** Transfers with at least one unit in transit. */
  transferCount: number;
}

/** More lines are in transit than one page load adds up. */
export type TooManyInTransit = "TOO_MANY_LINES";
/** The figure could not be read; the list is shown without it. */
export type InTransitUnavailable = "UNAVAILABLE";

const AT_COST = "at Shopify's unit cost as last synced";

const money = (value: InTransitValue) =>
  value.totals
    .map((total) => formatMoney(total.amount, total.currencyCode))
    .join(" and ");

/** "3 units have no unit cost in Shopify and are not in this figure." */
const leftOut = (units: number) =>
  `${unitCount(units)} ${units === 1 ? "has" : "have"} no unit cost in Shopify and ${units === 1 ? "is" : "are"} not in this figure.`;

/**
 * The line a transfer in transit carries: "Value in transit: $1,240.00 for 62
 * units not yet in stock at the destination, at Shopify's unit cost as last
 * synced." Null when the transfer has nothing in transit.
 */
export function inTransitValueLine(
  value: InTransitValue | null,
): string | null {
  if (!value || value.units === 0) return null;
  const where = "not yet in stock at the destination";
  if (value.totals.length === 0) {
    return `Value in transit: not known. The ${unitCount(value.units)} ${where} ${value.units === 1 ? "has" : "have"} no unit cost in Shopify.`;
  }
  if (value.uncostedUnits === 0) {
    return `Value in transit: ${money(value)} for ${unitCount(value.units)} ${where}, ${AT_COST}.`;
  }
  const costed = (value.units - value.uncostedUnits).toLocaleString("en-US");
  return `Value in transit: ${money(value)} for ${costed} of the ${unitCount(value.units)} ${where}, ${AT_COST}. ${leftOut(value.uncostedUnits)}`;
}

/**
 * The line above the list of open transfers: "In transit: 62 units on 3
 * transfers, worth $1,240.00 at Shopify's unit cost as last synced." Null
 * when nothing is in transit.
 */
export function shopInTransitLine(
  value: ShopInTransitValue | TooManyInTransit | InTransitUnavailable | null,
): string | null {
  if (value === "TOO_MANY_LINES") {
    return "In transit: too many items are in transit to add up their value here. Each transfer in transit shows its own.";
  }
  if (value === "UNAVAILABLE") {
    return "In transit: the value could not be added up just now. Each transfer in transit shows its own.";
  }
  if (!value || value.units === 0) return null;
  const count = value.transferCount;
  const held = `In transit: ${unitCount(value.units)} on ${count.toLocaleString("en-US")} ${count === 1 ? "transfer" : "transfers"}`;
  if (value.totals.length === 0) {
    return `${held}. Their value is not known: they have no unit cost in Shopify.`;
  }
  if (value.uncostedUnits === 0) {
    return `${held}, worth ${money(value)} ${AT_COST}.`;
  }
  const costed = (value.units - value.uncostedUnits).toLocaleString("en-US");
  return `${held}. ${costed} of them are worth ${money(value)} ${AT_COST}; ${leftOut(value.uncostedUnits)}`;
}
