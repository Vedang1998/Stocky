import type { OrderHistoryState } from "./order-facts/sync/history-state";
import { formatLocalDate } from "./replenishment/worksheet/describe";

/** Home's sentence on how far back the imported orders go. */
export function orderHistoryNote(
  state: Pick<OrderHistoryState, "progress" | "from" | "target"> | null,
): string | null {
  if (!state) return null;
  const reach = `Your order history goes back to ${formatLocalDate(state.from)}.`;
  switch (state.progress) {
    case "filling":
      return `${reach} ProPo is still adding older orders, back to ${formatLocalDate(state.target)}. Forecasts and reports use a day once all its orders are in.`;
    case "limited":
      return `${reach} Shopify does not give ProPo this store's older orders.`;
    case "complete":
      return reach;
  }
}
