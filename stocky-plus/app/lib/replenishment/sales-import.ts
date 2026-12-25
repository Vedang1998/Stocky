/**
 * What a forecast says when a new store's past orders were not all in yet.
 * Its sales are then too low, and so is everything worked out from them.
 */
import type { OrderHistoryStatus } from "../../sync/sync-status.server";
import type { ParityMethod } from "./types";

/**
 * Why a forecast is missing sales: the first order import is still running,
 * was never started, or finished only after the forecast was run.
 */
export type SalesImport = "importing" | "not_started" | "arrived";

/**
 * A saved forecast keeps the numbers it was run with, so what counts is the
 * status it was run at. One saved without it is judged by today's status.
 */
export function salesImportOf(
  atRun: OrderHistoryStatus | undefined,
  now: OrderHistoryStatus,
): SalesImport | null {
  if ((atRun ?? now) === "ready") return null;
  return now === "ready" ? "arrived" : now;
}

/** The methods whose suggested quantity comes from units sold. */
const SALES_METHODS: readonly ParityMethod[] = [
  "LAST_X_DAYS",
  "CUSTOM_RANGE",
  "SAME_PERIOD_LAST_YEAR",
];

export function suggestsFromSales(method: ParityMethod): boolean {
  return SALES_METHODS.includes(method);
}

export type SalesImportText = { heading: string; body: string };

const HEADINGS: Record<SalesImport, string> = {
  importing: "Your order history is still being imported",
  not_started: "Your order history has not been imported",
  arrived: "The forecast was run before your order history was in",
};

/** For a forecast that exists, on any screen that shows its numbers. */
export function forecastImportText(state: SalesImport): SalesImportText {
  const tooLow = "so sales, low stock and suggested quantities can be far too low";
  const bodies: Record<SalesImport, string> = {
    importing: `These numbers only count the orders imported so far, ${tooLow}. Wait until the import has finished, then run the forecast again.`,
    not_started: `These numbers do not count your past orders, ${tooLow}. Start a sync from the home page, then run the forecast again when the import has finished.`,
    arrived: `These numbers only count the orders that were imported by then, ${tooLow}. Run the forecast again before you order.`,
  };
  return { heading: HEADINGS[state], body: bodies[state] };
}

/** For a screen where a forecast can be run, before there is one. */
export function beforeForecastText(
  state: Exclude<OrderHistoryStatus, "ready">,
): SalesImportText {
  return {
    heading: HEADINGS[state],
    body:
      state === "importing"
        ? "A forecast run now only counts the orders imported so far, so it can suggest far too little. Wait until the import has finished."
        : "A forecast run now does not count your past orders, so it can suggest far too little. Start a sync from the home page and wait until the import has finished.",
  };
}
