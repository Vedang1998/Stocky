import type { ReactNode } from "react";
import { formatMoney, MISSING_VALUE } from "../../lib/decimal-format";
import { formatDay } from "../../lib/purchasing/display";
import { STATUS_LABELS, STATUS_TONES } from "../../lib/purchasing/status";
import type { SupplierFacts } from "../../services/purchasing/line-insights.server";
import type { PurchaseOrderView } from "../../services/purchasing/purchase-order-view.server";
import { destinationName } from "./PurchaseOrderDetailsForm";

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

function leadTimeText(supplier: SupplierFacts): string | null {
  if (supplier.leadTimeDays === null) return null;
  const days = `${supplier.leadTimeDays} ${supplier.leadTimeDays === 1 ? "day" : "days"}`;
  return supplier.leadTimeMeasured
    ? `Lead time ${days}, measured`
    : `Lead time ${days}`;
}

function joined(parts: ReadonlyArray<string | null | undefined>): string {
  return parts.filter(Boolean).join(" · ");
}

/** Who the order is from, where it goes, how much has arrived and what it costs. */
export function OrderHeader({
  order,
  supplier,
  children,
}: {
  order: PurchaseOrderView;
  /** Null when the supplier's facts could not be read. */
  supplier: SupplierFacts | null;
  /** The lifecycle buttons. */
  children: ReactNode;
}) {
  const { totals } = order;
  const linesReceived = order.lines.filter(
    (line) => line.receivedQty > 0 && line.remainingQty === 0,
  ).length;
  const contact = joined([
    supplier?.contactName,
    order.supplier.contactEmail,
    supplier?.contactPhone,
  ]);
  const terms = supplier
    ? joined([
        leadTimeText(supplier),
        supplier.minimumOrder &&
          `Minimum order ${formatMoney(supplier.minimumOrder.amount, supplier.minimumOrder.currency)}`,
      ])
    : "";

  return (
    <s-section accessibilityLabel="Order summary">
      <s-stack direction="block" gap="base">
        <s-stack direction="inline" gap="small-200">
          <s-badge tone={STATUS_TONES[order.status]}>
            {STATUS_LABELS[order.status]}
          </s-badge>
          {order.archived && <s-badge>Archived</s-badge>}
          {order.overdue && <s-badge tone="warning">Overdue</s-badge>}
          <s-text color="subdued">Version {order.version}</s-text>
        </s-stack>

        <s-query-container>
          <s-grid
            gridTemplateColumns="@container (inline-size > 700px) 2fr 4fr, 1fr"
            gap="base"
          >
            <Fact
              label="Supplier"
              value={
                <s-link href={`/app/suppliers/${order.supplier.id}`}>
                  {order.supplier.name}
                </s-link>
              }
            >
              {order.supplier.archived && <s-badge>Archived supplier</s-badge>}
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
                value={`${totals.receivedUnits} of ${totals.units} units`}
              >
                <s-text color="subdued">
                  {linesReceived} of {order.lines.length}{" "}
                  {order.lines.length === 1 ? "line" : "lines"} complete
                </s-text>
              </Fact>
              <Fact
                label="Total"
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
