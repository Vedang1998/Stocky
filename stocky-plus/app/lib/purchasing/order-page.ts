/**
 * Which lifecycle buttons the purchase-order page shows, and which of them are
 * confirmed on the page first.
 */
import {
  isIncoming,
  type PurchaseOrderAction,
  type PurchaseOrderStatus,
} from "./status";

export const ACTION_BUTTONS: Record<
  PurchaseOrderAction,
  { label: string; primary?: boolean }
> = {
  markSent: { label: "Mark as sent", primary: true },
  markOrdered: { label: "Mark as ordered", primary: true },
  close: { label: "Close order" },
  archive: { label: "Archive" },
  unarchive: { label: "Unarchive" },
  cancel: { label: "Cancel order" },
  delete: { label: "Delete draft" },
};

/** Actions that cannot be undone are confirmed on the page before they run. */
export const CONFIRMATIONS: Partial<
  Record<PurchaseOrderAction, { heading: string; body: string }>
> = {
  cancel: {
    heading: "Cancel this purchase order?",
    body: "Its units stop counting as incoming stock. A cancelled order cannot be reopened; duplicate it to order again.",
  },
  close: {
    heading: "Close this purchase order?",
    body: "Units that have not arrived stop counting as incoming stock, and its receipts can no longer be reversed. A closed order cannot be reopened. To order the rest, duplicate it and take off the units that have arrived.",
  },
  delete: {
    heading: "Delete this draft?",
    body: "The draft and its lines are removed. This cannot be undone.",
  },
};

type OrderState = {
  status: PurchaseOrderStatus;
  version: number;
  sentVersion: number | null;
  permissions: { actions: PurchaseOrderAction[] };
};

/** Sent or placed, and changed since the supplier got it. */
export function changedSinceSent(order: OrderState): boolean {
  return (
    order.sentVersion !== null &&
    order.sentVersion !== order.version &&
    isIncoming(order.status)
  );
}

/**
 * In another currency without a rate: receiving would leave average costs as
 * they are, and the rate is fixed from then on.
 */
export function needsExchangeRate(
  order: {
    currency: string;
    exchangeRateInput: string;
    permissions: { editTerms: boolean };
  },
  shopCurrency: string | null,
): boolean {
  return (
    shopCurrency !== null &&
    order.currency !== shopCurrency &&
    order.exchangeRateInput === "" &&
    order.permissions.editTerms
  );
}

/** The shop's approval rules hold this order back until someone approves it. */
export function awaitsApproval<Approval extends { approved: boolean }>(order: {
  approval: Approval | null;
}): order is { approval: Approval } {
  return order.approval !== null && !order.approval.approved;
}

/** Units left on a closed or cancelled order, which will not be delivered. */
export function undeliveredUnits(order: {
  status: PurchaseOrderStatus;
  totals: { remainingUnits: number };
}): number {
  return order.status === "CLOSED" || order.status === "CANCELLED"
    ? order.totals.remainingUnits
    : 0;
}

/** After the first send, "Mark as sent" is offered only for an order changed since. */
export function pageActions(order: OrderState): PurchaseOrderAction[] {
  const resend = changedSinceSent(order);
  return order.permissions.actions.filter(
    (action) => action !== "markSent" || order.status === "DRAFT" || resend,
  );
}

/** The action awaiting confirmation on the page, from its `?confirm=` value. */
export function pendingConfirmation(
  actions: readonly PurchaseOrderAction[],
  confirm: string | null,
): PurchaseOrderAction | undefined {
  return actions.find((action) => action === confirm && CONFIRMATIONS[action]);
}
