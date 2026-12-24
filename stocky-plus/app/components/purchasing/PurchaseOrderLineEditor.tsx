import { useState } from "react";
import { Form } from "react-router";
import type { FieldErrors } from "../../lib/purchasing/form-input";
import { submitOnEnter } from "../../lib/submit-on-enter";
import type { PurchasingActionResult } from "../../services/purchasing/action-result.server";
import type {
  PurchaseOrderLineView,
  PurchaseOrderView,
} from "../../services/purchasing/purchase-order-view.server";

export function PurchaseOrderLineEditor({
  order,
  line,
  fieldErrors,
}: {
  order: PurchaseOrderView;
  line: PurchaseOrderLineView;
  fieldErrors: FieldErrors;
}) {
  const priceLocked = line.receivedQty > 0;
  const isDraft = order.status === "DRAFT";
  const openUnits = line.orderedQty - line.receivedQty;

  return (
    <s-section heading={`Edit ${line.name}`}>
      <s-stack direction="block" gap="base">
        <Form method="post" onKeyDown={submitOnEnter}>
          <input type="hidden" name="intent" value="saveLine" />
          <input type="hidden" name="version" value={order.version} />
          <input type="hidden" name="lineId" value={line.id} />
          <input type="hidden" name="shownNote" value={line.shownNote} />
          <s-stack direction="block" gap="base">
            <s-query-container>
              <s-grid
                gridTemplateColumns="@container (inline-size > 800px) 1fr 1fr 1fr 1fr, 1fr"
                gap="base"
                alignItems="start"
              >
                <s-number-field
                  label="Quantity"
                  name="quantity"
                  value={String(line.orderedQty)}
                  min={Math.max(1, line.receivedQty + line.cancelledQty)}
                  step={1}
                  error={fieldErrors.quantity}
                  required
                />
                <s-number-field
                  label={`Unit cost (${order.currency})`}
                  name="unitCost"
                  value={
                    line.manualCost || priceLocked ? line.unitCostInput : ""
                  }
                  placeholder={line.manualCost ? undefined : line.unitCostInput}
                  min={0}
                  step={0.0001}
                  details={
                    priceLocked
                      ? "Fixed, because stock has been received on this line."
                      : "Leave empty to use the supplier's price for this quantity. Enter 0 for a free item."
                  }
                  {...(priceLocked ? { readOnly: true } : {})}
                  error={fieldErrors.unitCost}
                />
                {priceLocked ? (
                  <input type="hidden" name="costShownReadOnly" value="on" />
                ) : null}
                <s-number-field
                  label="Discount %"
                  name="discountPercent"
                  value={line.discountPercentInput}
                  min={0}
                  max={100}
                  step={0.0001}
                  {...(priceLocked ? { readOnly: true } : {})}
                  error={fieldErrors.discountPercent}
                />
                <s-number-field
                  label="Tax rate %"
                  name="taxRatePercent"
                  value={line.taxRatePercentInput}
                  min={0}
                  max={100}
                  step={0.0001}
                  {...(priceLocked ? { readOnly: true } : {})}
                  error={fieldErrors.taxRatePercent}
                />
              </s-grid>
            </s-query-container>
            <s-text-field
              label="Line note"
              name="note"
              value={line.note ?? ""}
              maxLength={1000}
              error={fieldErrors.note}
            />
            <s-stack direction="inline" gap="small-200">
              <s-button type="submit" variant="primary">
                Save line
              </s-button>
              <s-button
                href={`/app/purchase-orders/${order.id}`}
                variant="tertiary"
              >
                Done
              </s-button>
            </s-stack>
          </s-stack>
        </Form>

        {isDraft ? (
          <Form method="post">
            <input type="hidden" name="intent" value="removeLine" />
            <input type="hidden" name="version" value={order.version} />
            <input type="hidden" name="lineId" value={line.id} />
            <s-button type="submit" tone="critical" variant="secondary">
              Remove line
            </s-button>
          </Form>
        ) : (
          openUnits > 0 && (
            <Form method="post" onKeyDown={submitOnEnter}>
              <input type="hidden" name="intent" value="cancelUnits" />
              <input type="hidden" name="version" value={order.version} />
              <input type="hidden" name="lineId" value={line.id} />
              <s-stack direction="inline" gap="small-200" alignItems="end">
                <s-number-field
                  label="Units the supplier will not deliver"
                  name="cancelledQty"
                  value={String(line.cancelledQty)}
                  min={0}
                  max={openUnits}
                  step={1}
                  details={`Up to ${openUnits}. Cancelled units stop counting as incoming stock.`}
                  error={fieldErrors.cancelledQty}
                />
                <s-button type="submit" variant="secondary">
                  Save cancelled units
                </s-button>
              </s-stack>
            </Form>
          )
        )}
      </s-stack>
    </s-section>
  );
}

/**
 * The editor of one line. After a refused save it stays on the order as it was
 * then, so what was typed stays in the fields and saving again is refused until
 * the merchant has seen the other change, as in PurchaseOrderDetailsPanel.
 * "Done" or reloading the page starts from the current order.
 */
export function PurchaseOrderLinePanel({
  order,
  line,
  result,
}: {
  order: PurchaseOrderView;
  line: PurchaseOrderLineView;
  /** The page's last action result. */
  result: PurchasingActionResult | undefined;
}) {
  const answer =
    result?.intent === "saveLine" || result?.intent === "cancelUnits"
      ? result
      : undefined;
  // What the refused save was made on, and why it was refused.
  const [refused, setRefused] = useState(
    answer && !answer.ok ? { order, line, answer } : null,
  );
  const [seen, setSeen] = useState({ order, line, answer });
  if (answer && answer !== seen.answer) {
    // The answer arrives before the reloaded order does.
    setRefused(
      answer.ok
        ? null
        : { order: seen.order, line: seen.line, ...refused, answer },
    );
    setSeen({ order, line, answer });
  } else if (order !== seen.order) {
    setSeen({ ...seen, order, line });
  }
  const shown = refused ?? { order, line };
  return (
    <PurchaseOrderLineEditor
      key={shown.order.version}
      order={shown.order}
      line={shown.line}
      fieldErrors={refused?.answer.fieldErrors ?? {}}
    />
  );
}
