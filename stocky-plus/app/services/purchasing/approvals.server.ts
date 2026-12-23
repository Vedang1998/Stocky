/**
 * Purchase order approvals (F-053).
 *
 * A shop can require that a purchase order is approved by a staff member
 * other than the one who created it before it is sent or ordered, for every
 * order or only for orders of a set total or more. It is off by default.
 *
 * An approval holds for the document version it was given on. A draft needs
 * approving again after any change to what the supplier sees. Once an order
 * has been sent or ordered, only a change that raises the spend asks again,
 * and until then nothing more can be received on it (`recheckApproval`).
 *
 * Nobody approves their own work (`orderAuthors`).
 *
 * Every change of the setting is recorded with who made it. Turning approvals
 * on needs a plan with `workflow.approvals`; turning them off is always
 * allowed, so a shop that moves to a smaller plan is never stuck.
 */
import { Prisma } from "@prisma/client";
import type { TenantDb } from "../../tenant/tenant-db.server";
import type { FormReader } from "../../lib/purchasing/form-input";
import {
  isIncoming,
  receivingDenial,
  type PurchaseOrderStatus,
} from "../../lib/purchasing/status";
import { writeSettings } from "../../lib/replenishment/settings.server";
import type { PurchasingActor } from "./actor.server";
import { PurchasingError } from "./errors";
import {
  listPurchasingEvents,
  recordPurchasingEvent,
  type PurchasingEventRecord,
} from "./events.server";
import {
  claimPurchaseOrder,
  headerEditBumpsVersion,
  lifecycleStateOf,
  lineEditBumpsVersion,
  totalsFor,
  type PurchaseOrderRecord,
} from "./purchase-order-records.server";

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

export const RECEIVING_NEEDS_APPROVAL_MESSAGE =
  "This purchase order was changed after it was sent or ordered. Another staff member has to approve the change before a delivery is received.";

/** The purchasing history of the approval setting itself. */
const SETTING_SUBJECT = { subjectType: "SETTINGS", subjectId: "purchase_order_approvals" } as const;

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

const policyDetails = (policy: ApprovalPolicy) => ({
  required: policy.required,
  minimum: policy.minimum?.toFixed(2) ?? null,
  currency: policy.currency,
});

/** Saves the setting and records who changed it, from what, to what. */
export async function saveApprovalPolicy(
  db: TenantDb,
  actor: PurchasingActor,
  policy: ApprovalPolicy,
): Promise<void> {
  // Creates the settings row if there is none, so that the transaction only
  // updates it: a failed insert would end the transaction.
  await writeSettings(db, {});
  await db.$transaction(async (tx) => {
    // Takes the row lock, so two saves record each other's values.
    await writeSettings(tx, {});
    const from = policyDetails(await getApprovalPolicy(tx));
    const to = policyDetails(policy);
    if (from.required === to.required && from.minimum === to.minimum && from.currency === to.currency) {
      return;
    }
    await writeSettings(tx, {
      purchaseOrderApprovalRequired: policy.required,
      purchaseOrderApprovalMinimum: policy.minimum,
      purchaseOrderApprovalCurrency: policy.currency,
    });
    await recordPurchasingEvent(tx, {
      ...SETTING_SUBJECT,
      action: "approvals.changed",
      actor,
      details: { from, to },
    });
  });
}

/** The latest change of the setting; null when it was never changed. */
export async function lastApprovalPolicyChange(db: TenantDb): Promise<PurchasingEventRecord | null> {
  const [latest] = await listPurchasingEvents(db, SETTING_SUBJECT, 1);
  return latest ?? null;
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
 * Whether the order's total is one the policy covers. One in another currency
 * than the minimum always is: the exchange rate is typed by whoever makes the
 * order, so it must not decide whether someone else looks at it.
 */
function reachesMinimum(po: PurchaseOrderRecord, policy: ApprovalPolicy): boolean {
  return (
    policy.minimum === null ||
    po.currency !== policy.currency ||
    totalsFor(po).totalAmount.gte(policy.minimum)
  );
}

/** Whether the policy asks for an approval on this order now. */
export function needsApproval(po: PurchaseOrderRecord, policy: ApprovalPolicy): boolean {
  if (!policy.required || po.archivedAt !== null) return false;
  if (po.approvalRequired && isIncoming(po.status)) return true;
  return AWAITING_ORDER.includes(po.status) && reachesMinimum(po, policy);
}

export function isApproved(po: Pick<PurchaseOrderRecord, "version" | "approvedVersion">): boolean {
  return po.approvedVersion === po.version;
}

/** Whether the order needs an approval it does not have. */
export function awaitsApproval(po: PurchaseOrderRecord, policy: ApprovalPolicy): boolean {
  return needsApproval(po, policy) && !isApproved(po);
}

/**
 * Whether a change raised what the shop spends: more units still ordered, a
 * new line, a higher cost, a higher total, or a different or dearer currency.
 */
function raisesSpend(before: PurchaseOrderRecord, after: PurchaseOrderRecord): boolean {
  if (after.currency !== before.currency) return true;
  if (
    before.exchangeRate !== null &&
    (after.exchangeRate === null || after.exchangeRate.gt(before.exchangeRate))
  ) {
    return true;
  }
  if (totalsFor(after).totalAmount.gt(totalsFor(before).totalAmount)) return true;
  const lines = new Map(before.lineItems.map((line) => [line.id, line]));
  return after.lineItems.some((line) => {
    const previous = lines.get(line.id);
    return (
      !previous ||
      line.orderedQty - line.cancelledQty > previous.orderedQty - previous.cancelledQty ||
      line.unitCost.gt(previous.unitCost)
    );
  });
}

/**
 * What an edit to a sent or ordered order did to its approval, kept with the
 * edit's history event. A draft's edits carry none of it.
 */
type ApprovalEffect = {
  spendRaised?: boolean;
  /** The order was not waiting for an approval, and this edit made it wait. */
  approvalAsked?: true;
};

/**
 * Settle the approval after an edit, inside the edit's transaction. `before`
 * is the order as it was claimed, `after` as the edit left it.
 *
 * - A change that raises the spend ends the approval. On an order already
 *   sent or ordered it also asks for a new one, if the policy covers the
 *   order's new total.
 * - Any other change to a sent or ordered order, such as cancelling units or
 *   a new expected date, keeps the approval.
 */
export async function recheckApproval(
  tx: TenantDb,
  before: PurchaseOrderRecord,
  after: PurchaseOrderRecord,
): Promise<ApprovalEffect> {
  const placed = before.status !== "DRAFT";
  const raised = raisesSpend(before, after);
  const data: Record<string, unknown> = {};
  const effect: ApprovalEffect = placed ? { spendRaised: raised } : {};
  if (raised) {
    if (before.approvedVersion !== null) {
      Object.assign(data, { approvedVersion: null, approvedAt: null, approvedByUserId: null });
    }
    if (placed && !after.approvalRequired) {
      const policy = await getApprovalPolicy(tx);
      if (policy.required && reachesMinimum(after, policy)) {
        data.approvalRequired = true;
        // An order that was already waiting has its earlier authors still.
        if (!awaitsApproval(before, policy)) effect.approvalAsked = true;
      }
    }
  } else if (placed && isApproved(before) && !isApproved(after)) {
    data.approvedVersion = after.version;
  }
  if (Object.keys(data).length > 0) {
    await tx.purchaseOrder.update({ where: { id: after.id }, data });
  }
  return effect;
}

/** Why a delivery cannot be received against the order now, or null when it can. */
export async function receivingBlockedReason(
  db: TenantDb,
  po: PurchaseOrderRecord,
): Promise<string | null> {
  const denial = receivingDenial(lifecycleStateOf(po));
  if (denial || !po.approvalRequired) return denial;
  const policy = await getApprovalPolicy(db);
  return policy.required ? RECEIVING_NEEDS_APPROVAL_MESSAGE : null;
}

const detailsOf = (event: PurchasingEventRecord) =>
  (event.details ?? {}) as Record<string, unknown> & ApprovalEffect;

/** Whether a history event changed what is being approved. */
function changesOrder(event: PurchasingEventRecord): boolean {
  const details = detailsOf(event);
  // On a sent or ordered order only a raise is up for approval.
  if (details.spendRaised !== undefined) return details.spendRaised;
  const fields = Array.isArray(details.fields) ? (details.fields as string[]) : [];
  switch (event.action) {
    case "purchase_order.lines_added":
    case "purchase_order.line_removed":
    case "purchase_order.charges_updated":
      return true;
    case "purchase_order.line_updated":
      return lineEditBumpsVersion(fields);
    case "purchase_order.header_updated":
      return fields.includes("exchangeRate") || headerEditBumpsVersion(fields);
    default:
      return false;
  }
}

/**
 * The staff IDs behind what is being approved.
 *
 * - An order raised after it was sent or ordered: whoever raised it, from the
 *   change that asked for the approval on. What was placed before is settled,
 *   unless the order was already waiting for an approval then.
 * - Any other order: everyone who changed it since it was last approved and,
 *   until a first approval, its creator. What was approved has had its second
 *   person.
 *
 * Null stands for a creator or editor whose ID was not recorded.
 */
export async function orderAuthors(
  db: TenantDb,
  po: Pick<PurchaseOrderRecord, "id" | "createdByUserId" | "approvalRequired">,
): Promise<ReadonlySet<string | null>> {
  const subject = { subjectType: "PURCHASE_ORDER", subjectId: po.id } as const;
  const authors = new Set<string | null>();
  for (const event of await listPurchasingEvents(db, subject, null)) {
    if (event.action === "purchase_order.approved") return authors;
    if (changesOrder(event)) authors.add(event.actorId);
    if (po.approvalRequired && detailsOf(event).approvalAsked) return authors;
  }
  return authors.add(po.createdByUserId);
}

/** Why this staff member cannot approve the order, or null when they can. */
export function approvalDenial(
  po: PurchaseOrderRecord,
  policy: ApprovalPolicy,
  actor: PurchasingActor,
  authors: ReadonlySet<string | null>,
): string | null {
  if (!needsApproval(po, policy)) return "This purchase order does not need approval.";
  if (isApproved(po)) return "This purchase order is already approved.";
  if (actor.type !== "STAFF" || actor.id === null) {
    return "Approving needs a signed-in staff member. Open the order from Shopify admin and try again.";
  }
  if (authors.has(actor.id)) {
    if (po.approvalRequired) {
      return "You created or raised this purchase order, so someone who did neither has to approve it. If everyone did, approvals can be turned off under Purchase order settings.";
    }
    return actor.id === po.createdByUserId
      ? "You created this purchase order, so another staff member has to approve it."
      : "You changed this purchase order, so someone who did not change it has to approve it. If everyone did, duplicate it and ask someone else to approve the copy.";
  }
  if (authors.has(null) && po.status === "DRAFT") {
    return "ProPo has no record of who made this purchase order, so it cannot tell who may approve it. Duplicate it, then ask another staff member to approve the copy.";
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
    const denial = approvalDenial(po, await getApprovalPolicy(tx), actor, await orderAuthors(tx, po));
    if (denial) throw new PurchasingError("invalid_state", denial);
    await tx.purchaseOrder.update({
      where: { id: po.id },
      data: {
        approvedVersion: po.version,
        approvedAt: new Date(),
        approvedByUserId: actor.id,
        approvalRequired: false,
      },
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
