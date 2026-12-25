import type { ReactNode } from "react";
import { formatMoney, MISSING_VALUE } from "../../lib/decimal-format";
import { destinationName, formatDay } from "../../lib/purchasing/display";
import { undeliveredUnits } from "../../lib/purchasing/order-page";
import type { PurchaseOrderView } from "../../services/purchasing/purchase-order-view.server";
import { plural, quantity } from "../replenishment/format";
import { OrderStatusBadges } from "./OrderPanels";

function Fact({
  label,
  value,
  children,
}: {
  label: string;
  value: ReactNode;
  children?: ReactNode;
}) {
  return (
    <s-stack direction="block" gap="small-400">
      <s-text color="subdued">{label}</s-text>
      <s-text type="strong">{value}</s-text>
      {children}
    </s-stack>
  );
}

function leadTimeText(supplier: PurchaseOrderView["supplier"]): string | null {
  if (supplier.leadTimeDays === null) return null;
  const days = `${supplier.leadTimeDays} ${supplier.leadTimeDays === 1 ? "day" : "days"}`;
  return supplier.leadTimeMeasured
    ? `Lead time ${days}, measured`
    : `Lead time ${days}`;
}

function joined(parts: ReadonlyArray<string | null>): string {
  return parts.filter(Boolean).join(" · ");
}

/** Who the order is from, where it goes, how much has arrived and what it costs. */
export function OrderHeader({
  order,
  children,
}: {
  order: PurchaseOrderView;
  /** The lifecycle buttons. */
  children: ReactNode;
}) {
  const { supplier, totals } = order;
  const undelivered = undeliveredUnits(order);
  const linesReceived = order.lines.filter(
    (line) => line.receivedQty > 0 && line.remainingQty === 0,
  ).length;
  const contact = joined([
    supplier.contactName,
    supplier.contactEmail,
    supplier.contactPhone,
  ]);
  const terms = joined([
    leadTimeText(supplier),
    supplier.minimumOrder &&
      `Minimum order ${formatMoney(supplier.minimumOrder.amount, supplier.minimumOrder.currency)}`,
  ]);

  return (
    <s-section accessibilityLabel="Order summary">
      <s-stack direction="block" gap="base">
        <OrderStatusBadges order={order} />

        <s-query-container>
          <s-grid
            gridTemplateColumns="@container (inline-size > 700px) 2fr 4fr, 1fr"
            gap="base"
          >
            <Fact
              label="Supplier"
              value={
                <s-link href={`/app/suppliers/${supplier.id}`}>
                  {supplier.name}
                </s-link>
              }
            >
              {supplier.archived && <s-badge>Archived supplier</s-badge>}
              {contact && <s-text color="subdued">{contact}</s-text>}
              {terms && <s-text color="subdued">{terms}</s-text>}
            </Fact>
            <s-grid
              gridTemplateColumns="@container (inline-size > 700px) 1fr 1fr 1fr 1fr, 1fr 1fr"
              gap="base"
            >
              <Fact label="Deliver to" value={destinationName(order)} />
              <Fact
                label="Expected"
                value={
                  order.header.expectedOn
                    ? formatDay(order.header.expectedOn)
                    : MISSING_VALUE
                }
              />
              <Fact
                label="Received"
                value={`${quantity(totals.receivedUnits)} of ${quantity(totals.units)} units`}
              >
                <s-text color="subdued">
                  {quantity(linesReceived)} of{" "}
                  {plural(order.lines.length, "line", "lines")} complete
                </s-text>
              </Fact>
              <Fact
                label={undelivered > 0 ? "Total ordered" : "Total"}
                value={formatMoney(totals.totalAmount, order.currency)}
              >
                {order.header.paymentTerms && (
                  <s-text color="subdued">{order.header.paymentTerms}</s-text>
                )}
              </Fact>
            </s-grid>
          </s-grid>
        </s-query-container>

        {children}
      </s-stack>
    </s-section>
  );
}
