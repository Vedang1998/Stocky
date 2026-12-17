/**
 * Which steps of a transfer, a count and an adjustment a shop may still take
 * once its plan has lapsed (owner decision 2026-12-11, decision 5): a document that
 * is already under way can be finished or cancelled, and nothing new can be
 * started. The pages read these lists to leave the finishing buttons open,
 * and their actions read them to choose the plan rule, so the two cannot
 * disagree.
 *
 * A step is named here by the `intent` its form sends. Each one only works
 * on a document that is under way: the service behind it refuses a transfer
 * that is not in transit, a count that is not open, or an adjustment with
 * nothing left to send.
 */
import type { PlanStep } from "./plan-access.server";

/**
 * Transfer page: counting a transfer in, posting its receipt, closing it
 * short, and cancelling (which puts back whatever an interrupted shipment
 * took out). Everything else, shipping the next part included, moves new
 * stock or changes a draft, and needs a plan.
 */
export const TRANSFER_FINISH_STEPS: ReadonlySet<string> = new Set([
  "scan",
  "countIn",
  "reject",
  "countInAll",
  "postReceipt",
  "receiveAll",
  "close",
  "cancel",
]);

/**
 * Count page: every step of a count that has been started. Starting a count
 * is on the list page and needs a plan.
 */
export const STOCKTAKE_FINISH_STEPS: ReadonlySet<string> = new Set([
  "scan",
  "count",
  "recount",
  "keepCount",
  "addItems",
  "zeroFill",
  "clearZeroFill",
  "resolveMovement",
  "complete",
  "cancel",
]);

/**
 * Adjustments page: "Finish applying", which sends only the changes of an
 * adjustment already recorded that Shopify has not confirmed. A new
 * adjustment and a reversal need a plan.
 */
export const ADJUSTMENT_FINISH_STEPS: ReadonlySet<string> = new Set(["resume"]);

/**
 * The plan rule for a step a form names. Anything that is not exactly one
 * of the finishing steps, a missing or misspelled name included, is `start`
 * and needs a plan.
 */
function planStep(steps: ReadonlySet<string>, intent: unknown): PlanStep {
  return typeof intent === "string" && steps.has(intent) ? "finish" : "start";
}

export const transferPlanStep = (intent: unknown): PlanStep =>
  planStep(TRANSFER_FINISH_STEPS, intent);

export const stocktakePlanStep = (intent: unknown): PlanStep =>
  planStep(STOCKTAKE_FINISH_STEPS, intent);

export const adjustmentPlanStep = (intent: unknown): PlanStep =>
  planStep(ADJUSTMENT_FINISH_STEPS, intent);
