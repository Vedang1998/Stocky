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

/** The shop's approval rules hold this order back until someone approves it. */
export function awaitsApproval<Approval extends { approved: boolean }>(order: {
  approval: Approval | null;
}): order is { approval: Approval } {
  return order.approval !== null && !order.approval.approved;
}

/** Nothing more is delivered on a closed or cancelled order. */
export function isEnded(status: PurchaseOrderStatus): boolean {
  return status === "CLOSED" || status === "CANCELLED";
}

/** Units left on a closed or cancelled order, which will not be delivered. */
export function undeliveredUnits(order: {
  status: PurchaseOrderStatus;
  totals: { remainingUnits: number };
}): number {
  return isEnded(order.status) ? order.totals.remainingUnits : 0;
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
