/**
 * Brings Stocky's purchase orders into ProPo as a record of what was bought.
 *
 * Each order keeps its Stocky number, prefixed "STOCKY-", and is marked with
 * a creation key, so importing the export again adds only orders not brought
 * in yet. Nothing moves stock or average costs: Stocky already put received
 * units on hand. An order with units still to come stays open, counts as
 * incoming and can be received or closed in ProPo like any other.
 */
import type { TenantDb } from "../../tenant/tenant-db.server";
import { roundMoney, ZERO } from "../../lib/purchasing/decimal";
import type { PurchaseOrderStatus } from "../../lib/purchasing/status";
import { computePurchaseOrderTotals, type ChargeInput } from "../../lib/purchasing/totals";
import type { PurchasingActor } from "../purchasing/actor.server";
import { recordPurchasingEvent } from "../purchasing/events.server";
import { listLocations } from "../purchasing/locations.server";
import { PURCHASE_ORDER_TRANSACTION } from "../purchasing/purchase-order-records.server";
import { leadTimeDaysBetween, refreshSupplierLeadTime } from "../purchasing/receiving.server";
import {
  PURCHASE_ORDER_ITEMS as PURCHASE_ORDERS_FILE,
  type StockyProblem,
  type StockyPurchaseOrder,
} from "./stocky-export.server";

const KEY_CHUNK = 500;
const MS_PER_DAY = 24 * 60 * 60 * 1000;
/** What `refreshSupplierLeadTime` averages over. */
const LEAD_TIME_WINDOW_DAYS = 90;
const MAX_NOTES = 4000;
/**
 * Most orders added in one go, so that no request runs for many minutes. The
 * page asks for the next ones by itself until `left` is 0.
 */
export const MAX_ORDERS_PER_PART = 1_000;

export type StockyPurchaseOrderCounts = {
  added: number;
  alreadyImported: number;
  /** Added orders with units still to come; they count as incoming stock. */
  open: number;
  /** Deleted in Stocky, left out. */
  deleted: number;
  /** Not added yet: more than one part of an import takes. */
  left: number;
  /** The Stocky number of the first of those, in the file's order. */
  next: string | null;
  /** Added orders in another currency with units to come and no exchange rate. */
  withoutRate: number;
  /** Added orders whose receive location is not in this store. */
  relocated: number;
  /** The location those were set to. */
  relocatedTo: string | null;
};

/** Where each order goes, as the supplier part of the import decided it. */
export type PurchaseOrderSuppliers = {
  /** ProPo supplier for an order to a Stocky supplier; null when that supplier was skipped. */
  forSupplier(stockyId: string): string | null;
  /** Currency Stocky kept the supplier's amounts in, or null for the shop's. */
  currencyOf(stockyId: string): string | null;
  /** ProPo supplier for an order to a vendor, created when there is none. */
  forVendor(name: string): Promise<string>;
  /** Why an order to a supplier that is not here was left out, or null when that was said before. */
  missing(stockyId: string): string | null;
};

function creationKeyOf(order: StockyPurchaseOrder): string {
  return `stocky-po:${order.stockyId}`;
}

function poNumberOf(order: StockyPurchaseOrder): string {
  return `STOCKY-${order.number.replace(/[^A-Za-z0-9._-]+/g, "-")}`;
}

function onDay(date: string | null): Date | null {
  return date === null ? null : new Date(`${date}T00:00:00Z`);
}

type Outcome = {
  status: PurchaseOrderStatus;
  open: boolean;
  fullyReceivedAt: Date | null;
};

/** The ProPo status the order's line quantities imply. */
export function stockyOrderOutcome(order: StockyPurchaseOrder): Outcome {
  let received = 0;
  let outstanding = 0;
  let lastReceivedAt: Date | null = null;
  for (const line of order.lines) {
    received += line.receivedQty;
    outstanding += line.orderedQty - line.receivedQty - line.cancelledQty;
    if (line.receivedAt && (!lastReceivedAt || line.receivedAt > lastReceivedAt)) {
      lastReceivedAt = line.receivedAt;
    }
  }
  if (outstanding > 0 && order.archived) {
    // Put away in Stocky with units never delivered: nothing is coming, and
    // ProPo archives only finished orders.
    return { status: received > 0 ? "CLOSED" : "CANCELLED", open: false, fullyReceivedAt: null };
  }
  if (outstanding > 0) {
    if (received > 0) return { status: "PARTIAL", open: true, fullyReceivedAt: null };
    if (order.orderedAt) return { status: "ORDERED", open: true, fullyReceivedAt: null };
    return { status: "DRAFT", open: false, fullyReceivedAt: null };
  }
  if (received > 0) {
    // No receive time in the export means no known arrival day: leave it
    // unset rather than borrow the ordered time, which reads as 0 days.
    return { status: "RECEIVED", open: false, fullyReceivedAt: lastReceivedAt };
  }
  return { status: "CANCELLED", open: false, fullyReceivedAt: null };
}

/** The creation keys of orders already imported, and the suppliers of those fully received. */
async function importedOrders(
  db: TenantDb,
  orders: readonly StockyPurchaseOrder[],
): Promise<{ keys: Set<string>; receivedFrom: Set<string> }> {
  const keys = orders.map(creationKeyOf);
  const found = new Set<string>();
  const receivedFrom = new Set<string>();
  for (let i = 0; i < keys.length; i += KEY_CHUNK) {
    const rows: Array<{ creationKey: string | null; supplierId: string; status: PurchaseOrderStatus }> =
      await db.purchaseOrder.findMany({
        where: { creationKey: { in: keys.slice(i, i + KEY_CHUNK) } },
        select: { creationKey: true, supplierId: true, status: true },
      });
    for (const row of rows) {
      if (row.creationKey) found.add(row.creationKey);
      if (row.status === "RECEIVED") receivedFrom.add(row.supplierId);
    }
  }
  return { keys: found, receivedFrom };
}

/**
 * Measures the suppliers' lead times again. One without a delivery in the last
 * 90 days keeps the lead time it has: an old export says nothing newer.
 */
async function refreshLeadTimes(db: TenantDb, supplierIds: ReadonlySet<string>): Promise<void> {
  for (const supplierId of supplierIds) {
    const recent: { id: string } | null = await db.leadTimeSnapshot.findFirst({
      where: {
        supplierId,
        recordedAt: { gte: new Date(Date.now() - LEAD_TIME_WINDOW_DAYS * MS_PER_DAY) },
      },
      select: { id: true },
    });
    if (!recent) continue;
    await db.$transaction((tx) => refreshSupplierLeadTime(tx, supplierId));
  }
}

export const SUPPLIER_SKIPPED = "its supplier was skipped.";

/**
 * Orders not imported yet whose supplier is known. An order to a Stocky
 * supplier that was skipped is reported and left out.
 */
async function pending(
  db: TenantDb,
  orders: readonly StockyPurchaseOrder[],
  hasSupplier: (stockyId: string) => boolean,
  problems: StockyProblem[],
  whyMissing: PurchaseOrderSuppliers["missing"] = () => SUPPLIER_SKIPPED,
): Promise<{ orders: StockyPurchaseOrder[]; alreadyImported: number; receivedFrom: Set<string> }> {
  const { keys: imported, receivedFrom } = await importedOrders(db, orders);
  const result: StockyPurchaseOrder[] = [];
  for (const order of orders) {
    if (imported.has(creationKeyOf(order))) continue;
    if (order.supplierStockyId !== null && !hasSupplier(order.supplierStockyId)) {
      const why = whyMissing(order.supplierStockyId);
      if (why !== null) {
        problems.push({
          file: PURCHASE_ORDERS_FILE,
          line: order.line,
          message: `Purchase order ${order.number} was left out because ${why}`,
        });
      }
      continue;
    }
    result.push(order);
  }
  return { orders: result, alreadyImported: imported.size, receivedFrom };
}

/** The orders importing would add, with their counts. Changes nothing. */
export async function previewStockyPurchaseOrders(
  db: TenantDb,
  orders: readonly StockyPurchaseOrder[],
  deleted: number,
  hasSupplier: (stockyId: string) => boolean,
  problems: StockyProblem[],
): Promise<{ counts: StockyPurchaseOrderCounts; orders: StockyPurchaseOrder[] }> {
  const plan = await pending(db, orders, hasSupplier, problems);
  return {
    counts: {
      added: plan.orders.length,
      alreadyImported: plan.alreadyImported,
      open: plan.orders.filter((order) => stockyOrderOutcome(order).open).length,
      deleted,
      left: 0,
      next: null,
      withoutRate: 0,
      relocated: 0,
      relocatedTo: null,
    },
    orders: plan.orders,
  };
}

/**
 * The order's lines with their shares of the charges, the same figures
 * `persistAllocation` stores, worked out first so the lines go in at once.
 */
function lineData(order: StockyPurchaseOrder, charges: readonly ChargeInput[]) {
  const { lines: shares } = computePurchaseOrderTotals(
    order.lines.map((line, position) => ({
      id: String(position),
      position,
      orderedQty: line.orderedQty,
      cancelledQty: line.cancelledQty,
      unitCost: line.unitCost ?? 0,
      discountPercent: null,
      taxRatePercent: line.taxRatePercent,
      weightGrams: null,
      volume: null,
    })),
    [...charges],
    "COST",
  );
  return order.lines.map((line, position) => ({
    shopifyVariantId: line.variantGid,
    vendorSku: line.supplierCode,
    orderedQty: line.orderedQty,
    receivedQty: line.receivedQty,
    cancelledQty: line.cancelledQty,
    unitCost: line.unitCost ?? 0,
    // A line Stocky has no cost for is flagged like any line without one.
    manualCostOverride: line.unitCost !== null,
    taxRatePercent: line.taxRatePercent,
    productTitle: line.productTitle,
    variantTitle: line.variantTitle,
    sku: line.sku,
    barcode: line.barcode,
    note: line.note,
    allocatedChargesTotal: shares[position]!.allocatedCharges,
    allocatedLandedCost: shares[position]!.allocatedPerUnit,
    position,
  }));
}

function chargeData(order: StockyPurchaseOrder) {
  const shipping = roundMoney(order.shipping ?? ZERO);
  const adjustments = roundMoney(order.adjustments ?? ZERO);
  return [
    { kind: "SHIPPING" as const, amount: shipping },
    { kind: adjustments.isNegative() ? ("DISCOUNT" as const) : ("OTHER" as const), amount: adjustments.abs() },
  ]
    .filter((charge) => !charge.amount.isZero())
    .map((charge, position) => ({ ...charge, allocate: true, position }));
}

/**
 * The order's internal notes. Stocky's help does not say which way round its
 * exchange rate is, so none is kept, and an order still to be received in
 * another currency says what that means.
 */
function notesOf(order: StockyPurchaseOrder, status: PurchaseOrderStatus, needsRate: boolean): string | null {
  if (!needsRate) return order.notes;
  const reminder =
    status === "PARTIAL"
      ? "Imported from Stocky without an exchange rate, so receiving the rest does not update average costs."
      : "Imported from Stocky without an exchange rate. Set one before receiving, so that average costs are updated.";
  return [reminder, order.notes].filter(Boolean).join("\n\n").slice(0, MAX_NOTES);
}

/**
 * Adds the next orders not imported yet, up to MAX_ORDERS_PER_PART. Each order
 * is its own transaction.
 */
export async function applyStockyPurchaseOrders(
  db: TenantDb,
  actor: PurchasingActor,
  orders: readonly StockyPurchaseOrder[],
  deleted: number,
  suppliers: PurchaseOrderSuppliers,
  shopCurrency: string,
  problems: StockyProblem[],
): Promise<StockyPurchaseOrderCounts> {
  const plan = await pending(
    db,
    orders,
    (id) => suppliers.forSupplier(id) !== null,
    problems,
    suppliers.missing,
  );
  const counts: StockyPurchaseOrderCounts = {
    added: 0,
    alreadyImported: plan.alreadyImported,
    open: 0,
    deleted,
    left: Math.max(0, plan.orders.length - MAX_ORDERS_PER_PART),
    next: plan.orders[MAX_ORDERS_PER_PART]?.number ?? null,
    withoutRate: 0,
    relocated: 0,
    relocatedTo: null,
  };
  // Suppliers of orders already here are measured again, since an import cut
  // off before its end left them without a lead time.
  const measured = new Set(plan.receivedFrom);
  if (plan.orders.length === 0) {
    await refreshLeadTimes(db, measured);
    return counts;
  }

  const locations = await listLocations(db);
  const fallback = locations[0];
  if (!fallback) {
    problems.push({
      file: PURCHASE_ORDERS_FILE,
      line: 0,
      message: "Purchase orders were left out because the store's locations have not synced yet. Import the file again later.",
    });
    return { ...counts, left: 0, next: null };
  }
  const known = new Set(locations.map((location) => location.gid));

  for (const order of plan.orders.slice(0, MAX_ORDERS_PER_PART)) {
    const supplierId =
      order.supplierStockyId !== null
        ? suppliers.forSupplier(order.supplierStockyId)!
        : await suppliers.forVendor(order.vendorName!);
    const currency =
      (order.supplierStockyId !== null ? suppliers.currencyOf(order.supplierStockyId) : null) ??
      shopCurrency;
    const locationId =
      order.receiveLocationGid && known.has(order.receiveLocationGid)
        ? order.receiveLocationGid
        : fallback.gid;
    const outcome = stockyOrderOutcome(order);
    const needsRate = currency !== shopCurrency && (outcome.open || outcome.status === "DRAFT");
    const charges = chargeData(order);
    const now = new Date();
    const createdAt = order.createdAt && order.createdAt < now ? order.createdAt : now;

    const added = await db.$transaction(async (tx) => {
      const taken: Array<{ creationKey: string | null; poNumber: string | null }> =
        await tx.purchaseOrder.findMany({
          where: { OR: [{ creationKey: creationKeyOf(order) }, { poNumber: poNumberOf(order) }] },
          select: { creationKey: true, poNumber: true },
        });
      // Imported at the same moment by someone else: leave theirs.
      if (taken.some((row) => row.creationKey === creationKeyOf(order))) return false;
      // Two Stocky orders given the same number keep apart by their Stocky IDs.
      const poNumber = taken.length > 0 ? `${poNumberOf(order)}-${order.stockyId}` : poNumberOf(order);
      const po: { id: string } = await tx.purchaseOrder.create({
        data: {
          supplierId,
          locationId,
          poNumber,
          creationKey: creationKeyOf(order),
          status: outcome.status,
          currency,
          createdAt,
          draftedAt: createdAt,
          orderedAt: order.orderedAt,
          fullyReceivedAt: outcome.fullyReceivedAt,
          cancelledAt: outcome.status === "CANCELLED" ? now : null,
          closedAt: outcome.status === "CLOSED" ? now : null,
          archivedAt: order.archived ? now : null,
          issuedOn: onDay(order.issuedOn),
          expectedOn: onDay(order.expectedOn),
          shipOn: onDay(order.shipOn),
          cancelOn: onDay(order.cancelOn),
          invoiceOn: onDay(order.invoiceOn),
          paymentDueOn: onDay(order.paymentDueOn),
          supplierOrderNumber: order.supplierOrderNumber,
          invoiceNumber: order.invoiceNumber,
          notes: notesOf(order, outcome.status, needsRate),
          createdByUserId: actor.type === "STAFF" ? actor.id : null,
        },
      });
      await tx.pOLineItem.createMany({
        data: lineData(order, charges).map((line) => ({ ...line, purchaseOrderId: po.id })),
      });
      if (charges.length > 0) {
        await tx.purchaseOrderCharge.createMany({
          data: charges.map((charge) => ({ ...charge, purchaseOrderId: po.id })),
        });
      }
      if (outcome.status === "RECEIVED" && order.orderedAt && outcome.fullyReceivedAt) {
        await tx.leadTimeSnapshot.create({
          data: {
            supplierId,
            purchaseOrderId: po.id,
            leadTimeDays: leadTimeDaysBetween(order.orderedAt, outcome.fullyReceivedAt),
            recordedAt: outcome.fullyReceivedAt,
          },
        });
        measured.add(supplierId);
      }
      await recordPurchasingEvent(tx, {
        subjectType: "PURCHASE_ORDER",
        subjectId: po.id,
        action: "purchase_order.imported",
        actor,
        details: { poNumber, source: "stocky", lineCount: order.lines.length },
      });
      return true;
    }, PURCHASE_ORDER_TRANSACTION);
    if (!added) {
      counts.alreadyImported++;
      continue;
    }
    counts.added++;
    if (outcome.open) counts.open++;
    if (needsRate) counts.withoutRate++;
    if (locationId !== order.receiveLocationGid) {
      counts.relocated++;
      counts.relocatedTo = fallback.name;
    }
  }

  await refreshLeadTimes(db, measured);
  return counts;
}
