import { formatDecimal } from "../../lib/decimal-format";
import { variantLabel } from "../../lib/replenishment/worksheet/labels";
import type { WorksheetLine } from "../../lib/replenishment/worksheet/store.server";
import { quantity } from "./format";
import { Metric } from "./Metric";
import { ProductCell, QuantityCell, TickCell, type OpenOrders } from "./WorksheetTable";

/**
 * The worksheet on a phone: one compact card per variant with the numbers a
 * buyer decides on, the order box and a tick box. Everything else, including
 * how the suggestion was worked out, is one tap away in the row's details.
 */
export function PhoneRows({
  lines,
  tickName,
  openOrders,
  detailModalId,
  onOpenDetail,
}: {
  lines: WorksheetLine[];
  tickName: string;
  openOrders: OpenOrders;
  detailModalId: string;
  onOpenDetail: (line: WorksheetLine) => void;
}) {
  return (
    <s-stack direction="block" gap="small-200">
      {lines.map((line) => {
        const label = variantLabel(line);
        return (
          <s-box key={line.id} padding="small-200" border="base" borderRadius="base">
            <s-stack direction="block" gap="small-200">
              <s-grid gridTemplateColumns="auto 1fr" gap="small-200" alignItems="center">
                <TickCell line={line} name={tickName} />
                <ProductCell line={line} badges openOrders={openOrders} />
              </s-grid>
              <s-grid gridTemplateColumns="repeat(4, 1fr)" gap="small-200">
                <Metric label="Available" value={quantity(line.availableQuantity)} />
                <Metric label="Per day" value={formatDecimal(line.unitsPerDay)} />
                <Metric label="Days left" value={formatDecimal(line.daysOfStock)} />
                <Metric label="Suggested" value={quantity(line.suggestedQuantity)} />
              </s-grid>
              <s-grid gridTemplateColumns="auto 1fr auto" gap="small-200" alignItems="center">
                <s-text color="subdued">Order</s-text>
                <QuantityCell line={line} />
                <s-button
                  variant="tertiary"
                  commandFor={detailModalId}
                  command="--show"
                  accessibilityLabel={`How the quantity for ${label} was calculated`}
                  onClick={() => onOpenDetail(line)}
                >
                  Details
                </s-button>
              </s-grid>
            </s-stack>
          </s-box>
        );
      })}
    </s-stack>
  );
}
