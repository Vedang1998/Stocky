/**
 * How far a shop has come with purchasing, for the setup checklist, the
 * first-run tour and the "first purchase order in week one" measure.
 *
 * Read-only. "Placed" means a merchant took a purchase order from draft to
 * sent or ordered in ProPo. Orders imported from Stocky never were drafts
 * here, so history brought over from Stocky never counts as a first order,
 * even when one of those orders is marked sent again.
 */
import type { TenantDb } from "../../tenant/tenant-db.server";
import { TRANSITION_EVENTS } from "./purchase-orders.server";

export type PurchasingMilestone = { at: Date; purchaseOrderId: string };

export type PurchasingProgress = {
  /** Active suppliers, whether added by hand or imported from Stocky. */
  activeSuppliers: number;
  /** The newest draft still waiting to be sent, to link "Send a PO" to. */
  latestDraftId: string | null;
  firstOrderPlaced: PurchasingMilestone | null;
  /** First delivery that reached Shopify, even if later reversed. */
  firstReceiptPosted: PurchasingMilestone | null;
};

const PLACED_ACTIONS = [TRANSITION_EVENTS.markSent, TRANSITION_EVENTS.markOrdered];

export async function getPurchasingProgress(db: TenantDb): Promise<PurchasingProgress> {
  const [activeSuppliers, latestDraft, firstPlaced, firstReceipt] = await Promise.all([
    db.supplier.count({ where: { status: "ACTIVE" } }),
    db.purchaseOrder.findFirst({
      where: { status: "DRAFT", archivedAt: null },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      select: { id: true },
    }),
    db.purchasingEvent.findFirst({
      where: {
        subjectType: "PURCHASE_ORDER",
        action: { in: PLACED_ACTIONS },
        details: { path: ["fromStatus"], equals: "DRAFT" },
      },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      select: { createdAt: true, subjectId: true },
    }),
    db.purchaseOrderReceipt.findFirst({
      where: { postedAt: { not: null } },
      orderBy: [{ postedAt: "asc" }, { id: "asc" }],
      select: { postedAt: true, purchaseOrderId: true },
    }),
  ]);
  return {
    activeSuppliers,
    latestDraftId: latestDraft?.id ?? null,
    firstOrderPlaced: firstPlaced
      ? { at: firstPlaced.createdAt, purchaseOrderId: firstPlaced.subjectId }
      : null,
    firstReceiptPosted: firstReceipt?.postedAt
      ? { at: firstReceipt.postedAt, purchaseOrderId: firstReceipt.purchaseOrderId }
      : null,
  };
}
