/**
 * Average unit cost, Stocky's way (Q-005, decided 2026-12-18).
 *
 * Receiving a purchase order moves a variant's average:
 *
 *   new average = ((average × stock) + (landed cost × received)) / (stock + received)
 *
 * where stock is the variant's available quantity across all locations just
 * before the delivery. Stocky's two exceptions apply: when stock is negative
 * the average becomes the landed cost of the delivery, and taking units back
 * out (a reversed receipt) leaves the average alone when it would leave stock
 * below zero. Stocktakes, adjustments and transfers never move it. A reversal
 * of the delivery that last moved the average puts back the average from
 * before it (see `applyAverageCosts`).
 */
import { Prisma } from "@prisma/client";
import { dec, roundTo, type Decimal, type DecimalInput } from "./decimal";

/** Average costs are stored to six places (DECIMAL(20,6)). */
export const AVERAGE_COST_SCALE = 6;

export const AVERAGE_COST_RULES = [
  "OPENING",
  "FIRST_COST",
  "WEIGHTED",
  "NEGATIVE_STOCK_RESET",
  "KEPT_STOCK_WOULD_BE_NEGATIVE",
  "KEPT_NO_STOCK_LEFT",
  "KEPT_COST_WOULD_BE_NEGATIVE",
  "RESTORED",
] as const;
export type AverageCostRule = (typeof AVERAGE_COST_RULES)[number];

export const AVERAGE_COST_RULE_LABELS: Record<AverageCostRule, string> = {
  OPENING: "Starting cost",
  FIRST_COST: "First cost: no earlier average",
  WEIGHTED: "Weighted with stock on hand",
  NEGATIVE_STOCK_RESET: "Stock was below zero: set to this delivery's cost",
  KEPT_STOCK_WOULD_BE_NEGATIVE: "Unchanged: stock would go below zero",
  KEPT_NO_STOCK_LEFT: "Unchanged: no stock left to average",
  KEPT_COST_WOULD_BE_NEGATIVE: "Unchanged: the average would go below zero",
  RESTORED: "Put back: the reversed delivery was the last change",
};

export type AverageCostStep = {
  average: Decimal;
  rule: AverageCostRule;
};

/**
 * The average after `quantity` units at `unitCost` arrive (positive) or are
 * taken back out (negative), given the average and stock just before. Null
 * when units are taken out of a variant that has no average yet.
 */
export function nextAverageCost(input: {
  average: DecimalInput | null;
  stock: number;
  quantity: number;
  unitCost: DecimalInput;
}): AverageCostStep | null {
  const { stock, quantity } = input;
  if (!Number.isInteger(stock) || !Number.isInteger(quantity) || quantity === 0) {
    throw new RangeError("Stock and a non-zero quantity must be whole numbers");
  }
  const unitCost = dec(input.unitCost);
  if (unitCost.isNegative()) throw new RangeError("Unit cost cannot be negative");
  const average = input.average === null ? null : dec(input.average);

  if (quantity > 0) {
    if (average === null) return { average: round(unitCost), rule: "FIRST_COST" };
    if (stock < 0) return { average: round(unitCost), rule: "NEGATIVE_STOCK_RESET" };
  } else {
    if (average === null) return null;
    const left = stock + quantity;
    if (left < 0) return { average, rule: "KEPT_STOCK_WOULD_BE_NEGATIVE" };
    if (left === 0) return { average, rule: "KEPT_NO_STOCK_LEFT" };
  }

  const weighted = average
    .times(stock)
    .plus(unitCost.times(quantity))
    .dividedBy(stock + quantity);
  if (weighted.isNegative()) return { average, rule: "KEPT_COST_WOULD_BE_NEGATIVE" };
  return { average: round(weighted), rule: "WEIGHTED" };
}

function round(value: Prisma.Decimal): Prisma.Decimal {
  return roundTo(value, AVERAGE_COST_SCALE);
}
