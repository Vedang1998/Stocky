/**
 * Purchase order approvals (F-053).
 *
 * A shop can require that a purchase order is approved by a staff member
 * other than the one who created it before it is sent or ordered, for every
 * order or only for orders of a set total or more. It is off by default.
 *
 * An approval holds for the document version it was given on: any change
 * that alters what the supplier sees increments `version`, so the order
 * needs approving again. Turning approvals on needs a plan with
 * `workflow.approvals`; turning them off is always allowed, so a shop that
 * moves to a smaller plan is never stuck.
 */
import { Prisma } from "@prisma/client";
import type { TenantDb } from "../../tenant/tenant-db.server";
import { FormReader } from "../../lib/purchasing/form-input";
import { toShopCurrency } from "../../lib/purchasing/totals";
import type { PurchaseOrderStatus } from "../../lib/purchasing/status";
import { writeSettings } from "../../lib/replenishment/settings.server";
import type { PurchasingActor } from "./actor.server";
import { PurchasingError } from "./errors";
import { recordPurchasingEvent } from "./events.server";
import { claimPurchaseOrder, totalsFor, type PurchaseOrderRecord } from "./purchase-order-records.server";

export const MAX_APPROVAL_MINIMUM = new Prisma.Decimal("9999999999.99");

/** Statuses an order still has to be sent or ordered from. */
const AWAITING_ORDER: readonly PurchaseOrderStatus[] = ["DRAFT", "SENT"];

export type ApprovalPolicy = {
  required: boolean;
  /** Orders below this total need no approval; null means every order does. */
  minimum: Prisma.Decimal | null;
  /** The shop currency the minimum is in. */
  currency: string | null;
};

export const NO_APPROVALS: ApprovalPolicy = { required: false, minimum: null, currency: null };

export const NEEDS_APPROVAL_MESSAGE =
  "This purchase order needs approval from another staff member before it is sent or ordered.";

export async function getApprovalPolicy(db: TenantDb): Promise<ApprovalPolicy> {
  const row = (await db.replenishmentSettings.findFirst({
    select: {
      purchaseOrderApprovalRequired: true,
      purchaseOrderApprovalMinimum: true,
      purchaseOrderApprovalCurrency: true,
    },
  })) as {
    purchaseOrderApprovalRequired: boolean;
    purchaseOrderApprovalMinimum: Prisma.Decimal | null;
    purchaseOrderApprovalCurrency: string | null;
  } | null;
  if (!row) return NO_APPROVALS;
  return {
    required: row.purchaseOrderApprovalRequired,
    minimum: row.purchaseOrderApprovalMinimum,
    currency: row.purchaseOrderApprovalCurrency,
  };
}

export async function saveApprovalPolicy(db: TenantDb, policy: ApprovalPolicy): Promise<void> {
  await writeSettings(db, {
    purchaseOrderApprovalRequired: policy.required,
    purchaseOrderApprovalMinimum: policy.minimum,
    purchaseOrderApprovalCurrency: policy.currency,
  });
}

/** Reads the settings form. `shopCurrency` is what a minimum is entered in. */
export function parseApprovalPolicyForm(
  form: FormReader,
  shopCurrency: string,
): ApprovalPolicy | null {
  const required = form.raw("approvalRequired") === "on";
  const minimum = form.decimal("approvalMinimum", {
    scale: 2,
    min: 0,
    minExclusive: true,
    max: MAX_APPROVAL_MINIMUM,
    label: "Minimum order total",
  });
  if (!form.ok) return null;
  return { required, minimum, currency: minimum === null ? null : shopCurrency };
}

/**
 * Whether the policy asks for an approval on this order now. An order in
 * another currency with no exchange rate cannot be compared with the
 * minimum, so it needs one.
 */
export function needsApproval(po: PurchaseOrderRecord, policy: ApprovalPolicy): boolean {
  if (!policy.required || po.archivedAt !== null || !AWAITING_ORDER.includes(po.status)) {
    return false;
  }
  if (policy.minimum === null) return true;
  const total = toShopCurrency(
    totalsFor(po).totalAmount,
    po.exchangeRate,
    po.currency === policy.currency,
  );
  return total === null || total.gte(policy.minimum);
}

export function isApproved(po: Pick<PurchaseOrderRecord, "version" | "approvedVersion">): boolean {
  return po.approvedVersion === po.version;
}

/** Why this staff member cannot approve the order, or null when they can. */
export function approvalDenial(
  po: PurchaseOrderRecord,
  policy: ApprovalPolicy,
  actor: PurchasingActor,
): string | null {
  if (!needsApproval(po, policy)) return "This purchase order does not need approval.";
  if (isApproved(po)) return "This purchase order is already approved.";
  if (actor.type !== "STAFF" || actor.id === null) {
    return "Approving needs a signed-in staff member. Open the order from Shopify admin and try again.";
  }
  if (actor.id === po.createdByUserId) {
    return "You created this purchase order, so another staff member has to approve it.";
  }
  return null;
}

/** Approves the version of the order the staff member was looking at. */
export async function approvePurchaseOrder(
  db: TenantDb,
  actor: PurchasingActor,
  purchaseOrderId: string,
  expectedVersion: number,
): Promise<void> {
  await db.$transaction(async (tx) => {
    const po = await claimPurchaseOrder(tx, purchaseOrderId, expectedVersion);
    const denial = approvalDenial(po, await getApprovalPolicy(tx), actor);
    if (denial) throw new PurchasingError("invalid_state", denial);
    await tx.purchaseOrder.update({
      where: { id: po.id },
      data: { approvedVersion: po.version, approvedAt: new Date(), approvedByUserId: actor.id },
    });
    await recordPurchasingEvent(tx, {
      subjectType: "PURCHASE_ORDER",
      subjectId: po.id,
      action: "purchase_order.approved",
      actor,
      details: { version: po.version },
    });
  });
}
