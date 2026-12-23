/**
 * Whether a saved worksheet row's supplier can be chosen, and what to say
 * when it can't. Pages use this in the browser, so it imports only types:
 * `choose-supplier.ts`, which makes the change, reaches the database client.
 */
import type { WorksheetLine } from "./store.server";

export type ChooseSupplierRefusal =
  | "ALREADY_ORDERED"
  | "HAS_SUPPLIER"
  | "SUPPLIER_NOT_ON_ROW"
  | "SUPPLIER_ARCHIVED"
  | "SAVED_BEFORE_CHOICE"
  | "ROW_CHANGED";

export const CHOOSE_SUPPLIER_REFUSALS: Record<ChooseSupplierRefusal, string> = {
  ALREADY_ORDERED:
    "This row is already on a purchase order. Change the supplier on the purchase order instead.",
  HAS_SUPPLIER:
    "This row's supplier was set when the worksheet was made. To order it from another one, change the preferred supplier and make a new worksheet.",
  SUPPLIER_NOT_ON_ROW:
    "That supplier was not set up for this product when the worksheet was made. Refresh the page and choose again.",
  SUPPLIER_ARCHIVED:
    "That supplier is archived. Restore it, or choose another supplier for this row.",
  SAVED_BEFORE_CHOICE:
    "This worksheet was made before a supplier could be chosen on a row. Make a new worksheet to choose one here.",
  ROW_CHANGED:
    "This row changed while you were choosing, for example its quantity was edited. Check it and choose again.",
};

/**
 * Whether the row's supplier can be chosen on the worksheet: several
 * suppliers saved with it and none preferred. "SAVED_BEFORE_CHOICE" for such
 * a row on a worksheet made before their lead-time sources were saved.
 */
export function supplierChoice(
  line: Pick<WorksheetLine, "detail" | "purchaseOrderId" | "supplierId">,
): "AVAILABLE" | "SAVED_BEFORE_CHOICE" | "NONE" {
  const { suppliers, beforeChoice } = line.detail;
  if (line.purchaseOrderId || suppliers.length < 2) return "NONE";
  if (suppliers.some((terms) => terms.isPreferred)) return "NONE";
  // A supplier set by the run itself (for example a worksheet made for one
  // supplier) is kept; only a supplier chosen here can change.
  if (line.supplierId && !beforeChoice) return "NONE";
  return suppliers.every((terms) => "leadTimeSource" in terms) ? "AVAILABLE" : "SAVED_BEFORE_CHOICE";
}
