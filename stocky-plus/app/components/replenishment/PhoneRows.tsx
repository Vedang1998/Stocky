import { formatDecimal } from "../../lib/decimal-format";
import { variantLabel } from "../../lib/replenishment/worksheet/labels";
import type { WorksheetLine } from "../../lib/replenishment/worksheet/store.server";
import { useChangesLocked } from "./changes-locked";
import { quantity } from "./format";
import { QuantityCell, StatusBadges } from "./WorksheetTable";

function KeyNumber({ label, value }: { label: string; value: string }) {
  return (
    <s-stack direction="block" gap="none">
      <s-text color="subdued">{label}</s-text>
      <s-text type="strong">{value}</s-text>
    </s-stack>
  );
}

/**
 * The worksheet on a phone: one compact card per variant with the numbers a
 * buyer decides on, the order box and a tick box. Everything else, including
 * how the suggestion was worked out, is one tap away in the row's details.
 */
export function PhoneRows({
  lines,
  tickName,
  detailModalId,
  onOpenDetail,
}: {
  lines: WorksheetLine[];
  tickName: string;
  detailModalId: string;
  onOpenDetail: (line: WorksheetLine) => void;
}) {
  const locked = useChangesLocked();
  return (
    <s-stack direction="block" gap="base">
      {lines.map((line) => {
        const label = variantLabel(line);
        const orderable = !line.purchaseOrderId && line.orderQuantity > 0;
        return (
          <s-box key={line.id} padding="base" border="base" borderRadius="base">
            <s-stack direction="block" gap="small-200">
              <s-grid gridTemplateColumns="auto auto 1fr" gap="small-200" alignItems="center">
                <s-checkbox
                  name={tickName}
                  value={line.id}
                  accessibilityLabel={`Order ${label}`}
                  {...(!orderable || locked ? { disabled: true } : {})}
                />
                <s-thumbnail size="small" src={line.imageUrl ?? undefined} alt="" />
                <s-stack direction="block" gap="none">
                  <s-text type="strong">{line.productTitle}</s-text>
                  {label !== line.productTitle && (
                    <s-text color="subdued">{line.variantTitle}</s-text>
                  )}
                </s-stack>
              </s-grid>
              <StatusBadges line={line} />
              <s-grid gridTemplateColumns="repeat(4, 1fr)" gap="small-200">
                <KeyNumber label="Available" value={quantity(line.availableQuantity)} />
                <KeyNumber label="Per day" value={formatDecimal(line.unitsPerDay)} />
                <KeyNumber label="Days left" value={formatDecimal(line.daysOfStock)} />
                <KeyNumber label="Suggested" value={quantity(line.suggestedQuantity)} />
              </s-grid>
              <s-grid gridTemplateColumns="1fr auto" gap="small-200" alignItems="start">
                <QuantityCell line={line} />
                <s-button
                  commandFor={detailModalId}
                  command="--show"
                  accessibilityLabel={`Details and how the quantity for ${label} was calculated`}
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
