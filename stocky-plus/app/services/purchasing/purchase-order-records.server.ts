/**
 * Loading a purchase order with everything its arithmetic needs, and the
 * helpers every command and view shares: effective charges, totals, lifecycle
 * state and the optimistic-lock claim.
 */
import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import type { TenantDb } from "../../tenant/tenant-db.server";
import { updateTogether } from "../../tenant/update-together.server";
import type { TransactionLimits } from "../inventory-writes/errors";
import { ZERO } from "../../lib/purchasing/decimal";
import type { LifecycleState } from "../../lib/purchasing/status";
import {
  computePurchaseOrderTotals,
  type ChargeKind,
  type PurchaseOrderTotals,
} from "../../lib/purchasing/totals";
import { notFound, PurchasingError } from "./errors";
import type { HeaderInput } from "./purchase-orders.server";

export const PURCHASE_ORDER_INCLUDE = {
  supplier: true,
  lineItems: { orderBy: [{ position: "asc" }, { id: "asc" }] },
  charges: { orderBy: [{ position: "asc" }, { id: "asc" }] },
} satisfies Prisma.PurchaseOrderInclude;

export type PurchaseOrderRecord = Prisma.PurchaseOrderGetPayload<{
  include: typeof PURCHASE_ORDER_INCLUDE;
}>;

export type PurchaseOrderLineRecord = PurchaseOrderRecord["lineItems"][number];

export type ChargeView = {
  /** Null for a legacy freight or customs amount not yet stored as a charge row. */
  id: string | null;
  kind: ChargeKind;
  description: string | null;
  amount: Prisma.Decimal;
  allocate: boolean;
};

/** Header fields, and whether they are printed on supplier documents: changing one that is bumps the version. */
const HEADER_FIELD_PRINTED: Record<
  Exclude<keyof HeaderInput, "locationGid" | "shownInternal"> | "locationId",
  boolean
> = {
  locationId: true,
  currency: true,
  exchangeRate: false,
  supplierOrderNumber: false,
  invoiceNumber: false,
  issuedOn: true,
  expectedOn: true,
  shipOn: true,
  cancelOn: true,
  invoiceOn: false,
  paymentDueOn: false,
  paymentTerms: true,
  shippingTerms: true,
  shipToAddress: true,
  billToAddress: true,
  buyerName: true,
  notes: false,
  supplierNotes: true,
};
type HeaderField = keyof typeof HEADER_FIELD_PRINTED;
const HEADER_FIELDS = Object.keys(HEADER_FIELD_PRINTED) as HeaderField[];
const DOCUMENT_HEADER_FIELDS = new Set<string>(
  HEADER_FIELDS.filter((field) => HEADER_FIELD_PRINTED[field]),
);
const INTERNAL_HEADER_FIELDS = HEADER_FIELDS.filter((field) => !HEADER_FIELD_PRINTED[field]);

export const headerEditBumpsVersion = (fields: readonly string[]): boolean =>
  fields.some((field) => DOCUMENT_HEADER_FIELDS.has(field));

/**
 * Stands for values an editor shows that no version covers. The editor posts
 * it back, and its save is refused when they are no longer what it showed
 * (issue 417). Empty when there is no value to lose.
 */
function shownToken(values: readonly unknown[]): string {
  if (values.every((value) => value === null)) return "";
  return createHash("sha256").update(JSON.stringify(values)).digest("base64url");
}

/** The header's internal fields, as the details form shows them. */
export const internalHeaderToken = (po: Pick<PurchaseOrderRecord, HeaderField>): string =>
  shownToken(INTERNAL_HEADER_FIELDS.map((field) => po[field]));

/** A line's note, as the line editor shows it. */
export const lineNoteToken = (line: Pick<PurchaseOrderLineRecord, "note">): string =>
  shownToken([line.note]);

/** Editing only a line's note leaves the version, and so the approval, as it is. */
export const lineEditBumpsVersion = (fields: readonly string[]): boolean =>
  fields.some((field) => field !== "note");

export const STALE_VERSION_MESSAGE =
  "This purchase order was changed by someone else. Reload the page to see the latest version, then try again.";

export const staleOrder = () => new PurchasingError("conflict", STALE_VERSION_MESSAGE);

export async function loadPurchaseOrder(
  db: TenantDb,
  purchaseOrderId: string,
): Promise<PurchaseOrderRecord> {
  const po: PurchaseOrderRecord | null = await db.purchaseOrder.findFirst({
    where: { id: purchaseOrderId },
    include: PURCHASE_ORDER_INCLUDE,
  });
  if (!po) throw notFound("Purchase order");
  return po;
}

/**
 * Take the row lock for the rest of the transaction and fail if the caller
 * was looking at an older version. Commands that change the supplier-facing
 * document increment `version` themselves once they know something changed.
 */
export async function claimPurchaseOrder(
  tx: TenantDb,
  purchaseOrderId: string,
  expectedVersion: number,
): Promise<PurchaseOrderRecord> {
  const claimed: { count: number } = await tx.purchaseOrder.updateMany({
    where: { id: purchaseOrderId, version: expectedVersion },
    data: { updatedAt: new Date() },
  });
  if (claimed.count === 0) {
    const exists: { id: string } | null = await tx.purchaseOrder.findFirst({
      where: { id: purchaseOrderId },
      select: { id: true },
    });
    if (!exists) throw notFound("Purchase order");
    throw staleOrder();
  }
  return loadPurchaseOrder(tx, purchaseOrderId);
}

/**
 * Take the row lock for the rest of the transaction without a version check.
 * Receiving uses it: a delivery is valid whichever version of the supplier
 * document the receiver was looking at, but two deliveries must not be
 * measured against the same open quantity at once.
 */
export async function lockPurchaseOrder(
  tx: TenantDb,
  purchaseOrderId: string,
): Promise<PurchaseOrderRecord> {
  const locked: { count: number } = await tx.purchaseOrder.updateMany({
    where: { id: purchaseOrderId },
    data: { updatedAt: new Date() },
  });
  if (locked.count === 0) throw notFound("Purchase order");
  return loadPurchaseOrder(tx, purchaseOrderId);
}

/**
 * Take the row lock for the rest of the transaction if the order still
 * stands. False when it was cancelled or deleted; either takes the same lock
 * first, so an order held here cannot be withdrawn until the caller is done.
 */
export async function holdStandingOrder(tx: TenantDb, purchaseOrderId: string): Promise<boolean> {
  const held: { count: number } = await tx.purchaseOrder.updateMany({
    where: { id: purchaseOrderId, status: { not: "CANCELLED" } },
    data: { updatedAt: new Date() },
  });
  return held.count > 0;
}

export function lifecycleStateOf(
  po: Pick<PurchaseOrderRecord, "status" | "archivedAt" | "lineItems">,
): LifecycleState {
  return {
    status: po.status,
    archived: po.archivedAt !== null,
    hasReceipts: po.lineItems.some((line) => line.receivedQty > 0),
  };
}

/**
 * Charge rows, or the legacy freight and customs columns presented as charges
 * for a purchase order whose charges have never been edited.
 */
export function effectiveCharges(
  po: Pick<PurchaseOrderRecord, "charges" | "freightCost" | "customsCost">,
): ChargeView[] {
  if (po.charges.length > 0) {
    return po.charges.map((charge) => ({
      id: charge.id,
      kind: charge.kind,
      description: charge.description,
      amount: charge.amount,
      allocate: charge.allocate,
    }));
  }
  const legacy: ChargeView[] = [];
  if (po.freightCost !== null && !po.freightCost.isZero()) {
    legacy.push({
      id: null,
      kind: "SHIPPING",
      description: "Freight",
      amount: po.freightCost,
      allocate: true,
    });
  }
  if (po.customsCost !== null && !po.customsCost.isZero()) {
    legacy.push({
      id: null,
      kind: "DUTY",
      description: "Customs",
      amount: po.customsCost,
      allocate: true,
    });
  }
  return legacy;
}

export function totalsFor(po: PurchaseOrderRecord): PurchaseOrderTotals {
  return computePurchaseOrderTotals(
    po.lineItems.map((line) => ({
      id: line.id,
      position: line.position,
      orderedQty: line.orderedQty,
      cancelledQty: line.cancelledQty,
      unitCost: line.unitCost,
      discountPercent: line.discountPercent,
      taxRatePercent: line.taxRatePercent,
      weightGrams: line.weight,
      volume: line.volume,
    })),
    effectiveCharges(po),
    po.landedCostMethod,
  );
}

/** Units still expected on a line: ordered less received less cancelled. */
export function remainingQuantity(
  line: Pick<PurchaseOrderLineRecord, "orderedQty" | "receivedQty" | "cancelledQty">,
): number {
  return Math.max(0, line.orderedQty - line.receivedQty - line.cancelledQty);
}

/**
 * Limits for a transaction that ends in `persistAllocation`, which updates
 * the order's lines one at a time: an order of the most lines allowed does
 * not fit the database client's default 5 seconds (R255-11).
 */
export const PURCHASE_ORDER_TRANSACTION: TransactionLimits = { maxWait: 10_000, timeout: 60_000 };

/**
 * Store each line's share of the allocated charges so receiving, reports and
 * exports read the same figures the purchase order shows. Returns the totals
 * that were persisted.
 */
export async function persistAllocation(
  tx: TenantDb,
  purchaseOrderId: string,
): Promise<{ po: PurchaseOrderRecord; totals: PurchaseOrderTotals }> {
  const po = await loadPurchaseOrder(tx, purchaseOrderId);
  const totals = totalsFor(po);
  const linesById = new Map(po.lineItems.map((line) => [line.id, line]));
  const changes: Array<{
    id: string;
    data: { allocatedChargesTotal: Prisma.Decimal; allocatedLandedCost: Prisma.Decimal };
  }> = [];
  for (const result of totals.lines) {
    const line = linesById.get(result.id)!;
    const sameTotal = (line.allocatedChargesTotal ?? ZERO).equals(result.allocatedCharges);
    const samePerUnit = (line.allocatedLandedCost ?? ZERO).equals(result.allocatedPerUnit);
    if (
      sameTotal &&
      samePerUnit &&
      line.allocatedChargesTotal !== null &&
      line.allocatedLandedCost !== null
    ) {
      continue;
    }
    changes.push({
      id: line.id,
      data: {
        allocatedChargesTotal: result.allocatedCharges,
        allocatedLandedCost: result.allocatedPerUnit,
      },
    });
  }
  await updateTogether(tx, "pOLineItem", changes);
  return { po: changes.length > 0 ? await loadPurchaseOrder(tx, purchaseOrderId) : po, totals };
}

export const RECEIPT_IN_FLIGHT_MESSAGE =
  "A delivery on this purchase order is still waiting for Shopify to confirm the stock change. Finish or retry it under Receipts, then try again.";

/**
 * Refuse a change that would be wrong if an unconfirmed receipt or reversal
 * lands afterwards: cancelling or closing the order, or lowering what a line
 * still expects. Call it after claimPurchaseOrder, so no receipt can be
 * recorded in between.
 */
export async function assertNoReceiptInFlight(
  tx: TenantDb,
  purchaseOrderId: string,
): Promise<void> {
  const inFlight: number = await tx.purchaseOrderReceipt.count({
    where: { purchaseOrderId, status: { in: ["PENDING", "REVERSING"] } },
  });
  if (inFlight > 0) {
    throw new PurchasingError("invalid_state", RECEIPT_IN_FLIGHT_MESSAGE);
  }
}
