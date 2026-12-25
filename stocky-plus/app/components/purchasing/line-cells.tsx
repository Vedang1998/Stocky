/** How an order line reads in the table. */
import { formatDecimal, formatMoney } from "../../lib/decimal-format";
import { NO_COST_LABEL } from "../../lib/purchasing/line-pages";
import type { PurchaseOrderLineView } from "../../services/purchasing/purchase-order-view.server";
import { percent } from "../replenishment/format";

export const UNIT_COST_DIGITS = { maximumFractionDigits: 4 };

export function noProductsText(canAdd: boolean): string {
  return canAdd
    ? "No products yet. Search below to add the first one."
    : "This purchase order has no products.";
}

export function lineCodes(line: PurchaseOrderLineView): string {
  return [
    line.sku ? `SKU ${line.sku}` : null,
    line.vendorSku ? `Supplier SKU ${line.vendorSku}` : null,
    line.packSize && line.packSize > 1
      ? `Pack of ${line.packSize}${line.orderUnit ? ` (${line.orderUnit})` : ""}`
      : null,
  ]
    .filter(Boolean)
    .join(" · ");
}

export function unitCostText(
  line: PurchaseOrderLineView,
  currency: string,
): string {
  const cost = formatMoney(line.unitCost, currency, UNIT_COST_DIGITS);
  return line.discountPercentInput
    ? `${cost} less ${formatDecimal(line.discountPercentInput)}%`
    : cost;
}

/** The line's note, and badges for a missing cost or cancelled units. */
export function LineNotes({ line }: { line: PurchaseOrderLineView }) {
  return (
    <>
      {line.note && <s-text color="subdued">{line.note}</s-text>}
      {(line.missingCost || line.cancelledQty > 0) && (
        <s-stack direction="inline" gap="small-200">
          {line.missingCost && (
            <s-badge tone="warning">{NO_COST_LABEL}</s-badge>
          )}
          {line.cancelledQty > 0 && (
            <s-badge>{line.cancelledQty} cancelled</s-badge>
          )}
        </s-stack>
      )}
    </>
  );
}

export function Margin({ line }: { line: PurchaseOrderLineView }) {
  if (line.marginPercent === null && line.missingCost) {
    return <s-text color="subdued">No cost</s-text>;
  }
  return <>{percent(line.marginPercent)}</>;
}
