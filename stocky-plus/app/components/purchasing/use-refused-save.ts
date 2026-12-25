import { useState } from "react";
import type { FieldErrors } from "../../lib/purchasing/form-input";
import type { PurchasingActionResult } from "../../services/purchasing/action-result.server";
import type { PurchaseOrderView } from "../../services/purchasing/purchase-order-view.server";

/**
 * What a form showed when its save was first refused, and the errors of the
 * latest refusal; null when no save is refused. `answer` is the page's last
 * action result when it answers this form. A form that stays on what it showed
 * keeps what was typed, whatever the reloaded order says.
 */
export function useRefusedSave<Shown extends { order: PurchaseOrderView }>(
  shown: Shown,
  answer: PurchasingActionResult | undefined,
): { shown: Shown; fieldErrors: FieldErrors } | null {
  const [refused, setRefused] = useState(
    answer && !answer.ok ? { shown, fieldErrors: answer.fieldErrors } : null,
  );
  const [seen, setSeen] = useState({ shown, answer });
  if (answer && answer !== seen.answer) {
    // The answer arrives before the reloaded order does.
    setRefused(
      answer.ok
        ? null
        : {
            shown: refused?.shown ?? seen.shown,
            fieldErrors: answer.fieldErrors,
          },
    );
    setSeen({ shown, answer });
  } else if (shown.order !== seen.shown.order) {
    setSeen({ ...seen, shown });
  }
  return refused;
}
