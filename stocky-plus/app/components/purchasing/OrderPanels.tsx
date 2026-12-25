/**
 * Pieces of the purchase-order page: the notices above the lines, the
 * lifecycle buttons, totals, documents and history.
 */
import { Form } from "react-router";
import { formatMoney } from "../../lib/decimal-format";
import { partLabel, partQuery } from "../../lib/pdf/parts";
import { LINES_PER_PAGE } from "../../lib/purchasing/line-pages";
import { formatMoment } from "../../lib/purchasing/display";
import {
  ACTION_BUTTONS,
  awaitsApproval,
  needsExchangeRate,
  changedSinceSent,
  CONFIRMATIONS,
  undeliveredUnits,
} from "../../lib/purchasing/order-page";
import {
  STATUS_LABELS,
  STATUS_TONES,
  type PurchaseOrderAction,
} from "../../lib/purchasing/status";
import type {
  AlsoOnOrderView,
  PurchaseOrderView,
} from "../../services/purchasing/purchase-order-view.server";
import { OpenedPanel } from "../OpenedPanel";
import { plural, quantity } from "../replenishment/format";
import { ShortList } from "../ShortList";

export function OrderStatusBadges({ order }: { order: PurchaseOrderView }) {
  return (
    <s-stack direction="inline" gap="small-200">
      <s-badge tone={STATUS_TONES[order.status]}>
        {STATUS_LABELS[order.status]}
      </s-badge>
      {order.archived && <s-badge>Archived</s-badge>}
      {order.overdue && <s-badge tone="warning">Overdue</s-badge>}
      {order.approval && (
        <s-badge tone={order.approval.approved ? "success" : "warning"}>
          {order.approval.approved ? "Approved" : "Needs approval"}
        </s-badge>
      )}
      <s-text color="subdued">Version {order.version}</s-text>
    </s-stack>
  );
}

/** Asks for the exchange rate while it can still be set. */
export function ExchangeRateNotice({
  order,
  shopCurrency,
}: {
  order: PurchaseOrderView;
  shopCurrency: string | null;
}) {
  if (!needsExchangeRate(order, shopCurrency)) return null;
  return (
    <s-banner tone="warning" heading="No exchange rate">
      <s-paragraph>
        Enter how much one {order.currency} is in {shopCurrency} under Details
        before receiving this order. Without it, receiving does not update
        average costs, and the rate cannot be added afterwards.
      </s-paragraph>
    </s-banner>
  );
}

function ApprovalNotice({
  order,
  denial,
}: {
  order: PurchaseOrderView;
  /** Why the viewer cannot approve the order; null when they can. */
  denial: string | null;
}) {
  return (
    <s-banner tone="warning" heading="Needs approval">
      <s-stack direction="block" gap="small-200">
        <s-paragraph>
          {order.status === "DRAFT"
            ? "Your store asks for a staff member who did not create or change this order to approve it before it is sent or ordered."
            : "This order needs approval from another staff member. Nothing more is sent to the supplier or marked as ordered until then, and a change that raised its cost also holds back receiving."}
        </s-paragraph>
        {denial === null ? (
          <Form method="post">
            <input type="hidden" name="intent" value="approve" />
            <input type="hidden" name="version" value={order.version} />
            <s-button type="submit" variant="primary">
              Approve version {order.version}
            </s-button>
          </Form>
        ) : (
          <s-text color="subdued">{denial}</s-text>
        )}
      </s-stack>
    </s-banner>
  );
}

const NAMED_OPEN_ORDERS = 3;

/** One product of the order, with the open orders already bringing it in. */
function OpenOrdersOf({ product }: { product: AlsoOnOrderView }) {
  const more = product.orders.length - NAMED_OPEN_ORDERS;
  return (
    <>
      {product.name}:{" "}
      {product.orders.slice(0, NAMED_OPEN_ORDERS).map((other, index) => (
        <span key={other.id}>
          {index > 0 && "; "}
          <s-link href={`/app/purchase-orders/${other.id}`}>
            {other.poNumber}
          </s-link>{" "}
          ({other.supplierName}, {STATUS_LABELS[other.status].toLowerCase()},{" "}
          {quantity(other.remainingQty)} still to come)
        </span>
      ))}
      {more > 0 && ` and ${plural(more, "other order", "other orders")}`}
    </>
  );
}

/** The button that asks to confirm a lifecycle action. */
const confirmButtonId = (action: PurchaseOrderAction) => `confirm-${action}`;

export function OrderNotices({
  order,
  pendingAction,
}: {
  order: PurchaseOrderView;
  pendingAction: PurchaseOrderAction | undefined;
}) {
  const confirmation = pendingAction ? CONFIRMATIONS[pendingAction] : undefined;
  const { supplier } = order;
  const missingCostCount = order.lines.filter(
    (line) => line.missingCost,
  ).length;
  return (
    <>
      {confirmation && pendingAction && (
        <s-box paddingBlockEnd="base">
          <OpenedPanel openerId={confirmButtonId(pendingAction)}>
            <s-banner tone="critical" heading={confirmation.heading}>
              <s-stack direction="block" gap="small-200">
                <s-paragraph>{confirmation.body}</s-paragraph>
                <s-stack direction="inline" gap="small-200">
                  <Form method="post">
                    <input type="hidden" name="intent" value={pendingAction} />
                    <input type="hidden" name="version" value={order.version} />
                    <s-button type="submit" tone="critical" variant="primary">
                      {ACTION_BUTTONS[pendingAction].label}
                    </s-button>
                  </Form>
                  <s-button
                    href={`/app/purchase-orders/${order.id}`}
                    variant="tertiary"
                  >
                    Keep it
                  </s-button>
                </s-stack>
              </s-stack>
            </s-banner>
          </OpenedPanel>
        </s-box>
      )}

      {order.archived && (
        <s-banner tone="info" heading="This purchase order is archived">
          <s-paragraph>Unarchive it to make changes.</s-paragraph>
        </s-banner>
      )}
      {awaitsApproval(order) && (
        <ApprovalNotice order={order} denial={order.approval.denial} />
      )}
      {changedSinceSent(order) && (
        <s-banner tone="warning" heading="Changed since it was sent">
          <s-paragraph>
            The supplier has version {order.sentVersion}; this is version{" "}
            {order.version}.{" "}
            {awaitsApproval(order)
              ? "Once it is approved, send the updated order and mark it as sent again."
              : "Send the updated order, then mark it as sent again."}
          </s-paragraph>
        </s-banner>
      )}
      {missingCostCount > 0 && order.permissions.editLines && (
        <s-banner tone="warning" heading="Some products have no cost">
          <s-paragraph>
            {missingCostCount === 1
              ? "One line is priced at zero because no cost is on file."
              : `${missingCostCount} lines are priced at zero because no cost is on file.`}{" "}
            Edit the line to enter its unit cost, or 0 if the item is free.
            {order.lines.length > LINES_PER_PAGE &&
              ` Search the order's products for “no cost” to list them.`}
          </s-paragraph>
        </s-banner>
      )}
      {order.alsoOnOpenOrders.length > 0 && (
        <s-banner tone="warning" heading="Already on another open order">
          <s-stack direction="block" gap="small-200">
            <s-paragraph>
              Check these products before placing this order, so they are not
              ordered twice.
            </s-paragraph>
            <ShortList
              items={order.alsoOnOpenOrders}
              itemKey={(product) => product.variantGid}
              shown={3}
            >
              {(product) => <OpenOrdersOf product={product} />}
            </ShortList>
          </s-stack>
        </s-banner>
      )}
      {supplier.minimumOrder &&
        supplier.belowMinimum &&
        order.permissions.editLines && (
          <s-banner tone="warning" heading="Below the supplier's minimum order">
            <s-paragraph>
              {supplier.name} asks for at least{" "}
              {formatMoney(supplier.minimumOrder.amount, order.currency)}. The
              products on this order come to{" "}
              {formatMoney(order.totals.merchandiseAmount, order.currency)}.
            </s-paragraph>
          </s-banner>
        )}
      {(!order.location || !order.location.isActive) &&
        order.permissions.editTerms && (
          <s-banner tone="warning" heading="Destination is not available">
            <s-paragraph>
              The location this order delivers to is inactive or no longer in
              Shopify. Choose another destination under Details.
            </s-paragraph>
          </s-banner>
        )}
    </>
  );
}

export function OrderActionButtons({
  order,
  actions,
}: {
  order: PurchaseOrderView;
  actions: readonly PurchaseOrderAction[];
}) {
  return (
    <s-stack direction="inline" gap="small-200">
      {actions.map((name) => {
        const button = ACTION_BUTTONS[name];
        if (CONFIRMATIONS[name]) {
          return (
            <s-button
              key={name}
              id={confirmButtonId(name)}
              href={`/app/purchase-orders/${order.id}?confirm=${name}`}
              tone="critical"
              variant="secondary"
            >
              {button.label}
            </s-button>
          );
        }
        return (
          <Form key={name} method="post">
            <input type="hidden" name="intent" value={name} />
            <input type="hidden" name="version" value={order.version} />
            <s-button
              type="submit"
              variant={button.primary ? "primary" : "secondary"}
            >
              {button.label}
            </s-button>
          </Form>
        );
      })}
      <Form method="post">
        <input type="hidden" name="intent" value="duplicate" />
        <s-button type="submit" variant="secondary">
          Duplicate as new draft
        </s-button>
      </Form>
    </s-stack>
  );
}

function TotalRow({
  label,
  value,
  strong = false,
}: {
  label: string;
  value: string;
  strong?: boolean;
}) {
  return (
    <s-stack direction="inline" gap="base" justifyContent="space-between">
      <s-text {...(strong ? { type: "strong" as const } : {})}>{label}</s-text>
      <s-text {...(strong ? { type: "strong" as const } : {})}>{value}</s-text>
    </s-stack>
  );
}

export function OrderTotals({
  order,
  shopCurrency,
}: {
  order: PurchaseOrderView;
  shopCurrency: string | null;
}) {
  const { totals } = order;
  const undelivered = undeliveredUnits(order);
  return (
    <s-stack direction="block" gap="small-200">
      <TotalRow
        label={`Products (${plural(totals.units, "unit", "units")})`}
        value={formatMoney(totals.merchandiseAmount, order.currency)}
      />
      {totals.lineDiscountAmount !== "0.00" && (
        <s-text color="subdued">
          Includes line discounts of{" "}
          {formatMoney(totals.lineDiscountAmount, order.currency)}.
        </s-text>
      )}
      <TotalRow
        label="Tax"
        value={formatMoney(totals.taxAmount, order.currency)}
      />
      <TotalRow
        label="Charges"
        value={formatMoney(totals.chargesAmount, order.currency)}
      />
      <s-divider />
      <TotalRow
        label={undelivered > 0 ? "Total ordered" : "Total"}
        value={formatMoney(totals.totalAmount, order.currency)}
        strong
      />
      {undelivered > 0 && (
        <s-text color="subdued">
          The value of everything ordered, including{" "}
          {plural(undelivered, "unit", "units")} not delivered.
        </s-text>
      )}
      {totals.totalInShopCurrency !== null && shopCurrency && (
        <s-text color="subdued">
          About {formatMoney(totals.totalInShopCurrency, shopCurrency)} at the
          exchange rate on this order.
        </s-text>
      )}
      {totals.allocationApplied !== null &&
        totals.allocationApplied !== order.landedCostMethod && (
          <s-text color="subdued">
            Charges were spread by quantity, because the lines have no{" "}
            {order.landedCostMethod === "WEIGHT" ? "weight" : "volume"} to
            spread them by.
          </s-text>
        )}
      {totals.unallocatedAmount !== "0.00" && (
        <s-text color="subdued">
          {formatMoney(totals.unallocatedAmount, order.currency)} of charges is
          not in any landed cost, because the order has no units.
        </s-text>
      )}
    </s-stack>
  );
}

export function OrderDocuments({
  order,
  emailHref,
  pdfParts,
  actions,
}: {
  order: PurchaseOrderView;
  emailHref: string | null;
  pdfParts: number;
  actions: readonly PurchaseOrderAction[];
}) {
  // A long order prints as several PDFs; one link for each.
  const paperParts = Array.from({ length: pdfParts }, (_, index) => index + 1);
  const orderHref = `/app/purchase-orders/${order.id}`;
  return (
    <s-stack direction="block" gap="small-200">
      {emailHref ? (
        <s-stack direction="block" gap="small-400">
          <s-link href={emailHref} target="_blank">
            Email to {order.supplier.name}
          </s-link>
          <s-text color="subdued">
            Opens your mail app with the order filled in. Attach{" "}
            {pdfParts > 1 ? `all ${pdfParts} parts of the PDF` : "the PDF"}
            {actions.includes("markSent")
              ? ", send it, then mark the order as sent."
              : " and send it."}
          </s-text>
        </s-stack>
      ) : (
        order.status !== "CANCELLED" && (
          <s-text color="subdued">
            {awaitsApproval(order)
              ? "This order can be emailed to the supplier once it is approved."
              : "Add an email address to the supplier to email this order from here."}
          </s-text>
        )
      )}
      {paperParts.map((part) => (
        <s-link
          key={`pdf-${part}`}
          href={`${orderHref}/pdf${partQuery(part, pdfParts)}`}
          target="_blank"
        >
          Purchase order{partLabel(part, pdfParts)} (PDF)
        </s-link>
      ))}
      {paperParts.map((part) => (
        <s-link
          key={`receiver-${part}`}
          href={`${orderHref}/receiver${partQuery(part, pdfParts)}`}
          target="_blank"
        >
          Receiving sheet{partLabel(part, pdfParts)} (PDF, no costs)
        </s-link>
      ))}
      <s-link href={`${orderHref}/csv`} target="_blank">
        Lines (CSV)
      </s-link>
    </s-stack>
  );
}

export function OrderHistory({
  history,
  timeZone,
}: {
  history: ReadonlyArray<{ id: string; text: string; at: Date | string }>;
  timeZone: string | null;
}) {
  if (history.length === 0) return <s-paragraph>No history yet.</s-paragraph>;
  return (
    <s-stack direction="block" gap="small-200">
      {history.map((event) => (
        <s-stack key={event.id} direction="block" gap="small-400">
          <s-text>{event.text}</s-text>
          <s-text color="subdued">{formatMoment(event.at, timeZone)}</s-text>
        </s-stack>
      ))}
    </s-stack>
  );
}
