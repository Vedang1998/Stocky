/**
 * Brings Stocky's purchase orders into ProPo as a record of what was bought.
 *
 * Each order keeps its Stocky number, prefixed "STOCKY-", and is marked with
 * a creation key, so importing the export again adds only orders not brought
 * in yet. Nothing moves stock or average costs: Stocky already put received
 * units on hand. An order with units still to come stays open, counts as
 * incoming and can be received or closed in ProPo like any other.
 */
import { Prisma } from "@prisma/client";
import type { TenantDb } from "../../tenant/tenant-db.server";
import type { PurchaseOrderStatus } from "../../lib/purchasing/status";
import type { PurchasingActor } from "../purchasing/actor.server";
import { recordPurchasingEvent } from "../purchasing/events.server";
import { listLocations } from "../purchasing/locations.server";
import { persistAllocation } from "../purchasing/purchase-order-records.server";
import { leadTimeDaysBetween, refreshSupplierLeadTime } from "../purchasing/receiving.server";
import {
  PURCHASE_ORDER_ITEMS as PURCHASE_ORDERS_FILE,
  type StockyProblem,
  type StockyPurchaseOrder,
} from "./stocky-export.server";

const KEY_CHUNK = 500;
// An order can have thousands of lines, each given its share of the charges.
const ORDER_TRANSACTION = { timeout: 30_000, maxWait: 10_000 };

export type StockyPurchaseOrderCounts = {
  added: number;
  alreadyImported: number;
  /** Added orders with units still to come; they count as incoming stock. */
  open: number;
  /** Deleted in Stocky, left out. */
  deleted: number;
};

/** Where each order goes, as the supplier part of the import decided it. */
export type PurchaseOrderSuppliers = {
  /** ProPo supplier for an order to a Stocky supplier; null when that supplier was skipped. */
  forSupplier(stockyId: string): string | null;
  /** Currency Stocky kept the supplier's amounts in, or null for the shop's. */
  currencyOf(stockyId: string): string | null;
  /** ProPo supplier for an order to a vendor, created when there is none. */
  forVendor(name: string): Promise<string>;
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

async function importedKeys(db: TenantDb, orders: readonly StockyPurchaseOrder[]): Promise<Set<string>> {
  const keys = orders.map(creationKeyOf);
  const found = new Set<string>();
  for (let i = 0; i < keys.length; i += KEY_CHUNK) {
    const rows: Array<{ creationKey: string | null }> = await db.purchaseOrder.findMany({
      where: { creationKey: { in: keys.slice(i, i + KEY_CHUNK) } },
      select: { creationKey: true },
    });
    for (const row of rows) if (row.creationKey) found.add(row.creationKey);
  }
  return found;
}

/**
 * Orders not imported yet whose supplier is known. An order to a Stocky
 * supplier that was skipped is reported and left out.
 */
async function pending(
  db: TenantDb,
  orders: readonly StockyPurchaseOrder[],
  hasSupplier: (stockyId: string) => boolean,
  problems: StockyProblem[],
): Promise<{ orders: StockyPurchaseOrder[]; alreadyImported: number }> {
  const imported = await importedKeys(db, orders);
  const result: StockyPurchaseOrder[] = [];
  for (const order of orders) {
    if (imported.has(creationKeyOf(order))) continue;
    if (order.supplierStockyId !== null && !hasSupplier(order.supplierStockyId)) {
      problems.push({
        file: PURCHASE_ORDERS_FILE,
        line: order.line,
        message: `Purchase order ${order.number} was left out because its supplier was skipped.`,
      });
      continue;
    }
    result.push(order);
  }
  return { orders: result, alreadyImported: imported.size };
}

/** What importing the orders would add, without changing anything. */
export async function previewStockyPurchaseOrders(
  db: TenantDb,
  orders: readonly StockyPurchaseOrder[],
  deleted: number,
  hasSupplier: (stockyId: string) => boolean,
  problems: StockyProblem[],
): Promise<StockyPurchaseOrderCounts> {
  const plan = await pending(db, orders, hasSupplier, problems);
  return {
    added: plan.orders.length,
    alreadyImported: plan.alreadyImported,
    open: plan.orders.filter((order) => stockyOrderOutcome(order).open).length,
    deleted,
  };
}

function lineData(order: StockyPurchaseOrder) {
  return order.lines.map((line, position) => ({
    shopifyVariantId: line.variantGid,
    vendorSku: line.supplierCode,
    orderedQty: line.orderedQty,
    receivedQty: line.receivedQty,
    cancelledQty: line.cancelledQty,
    unitCost: line.unitCost,
    manualCostOverride: true,
    taxRatePercent: line.taxRatePercent,
    productTitle: line.productTitle,
    variantTitle: line.variantTitle,
    sku: line.sku,
    barcode: line.barcode,
    note: line.note,
    position,
  }));
}

function chargeData(order: StockyPurchaseOrder) {
  const charges: Array<{ kind: "SHIPPING" | "OTHER" | "DISCOUNT"; amount: Prisma.Decimal; position: number }> = [];
  if (order.shipping && order.shipping.gt(0)) {
    charges.push({ kind: "SHIPPING", amount: order.shipping, position: charges.length });
  }
  if (order.adjustments && !order.adjustments.isZero()) {
    charges.push({
      kind: order.adjustments.isNegative() ? "DISCOUNT" : "OTHER",
      amount: order.adjustments.abs(),
      position: charges.length,
    });
  }
  return charges;
}

/** Adds the orders not imported yet. Each order is its own transaction. */
export async function applyStockyPurchaseOrders(
  db: TenantDb,
  actor: PurchasingActor,
  orders: readonly StockyPurchaseOrder[],
  deleted: number,
  suppliers: PurchaseOrderSuppliers,
  shopCurrency: string,
  problems: StockyProblem[],
): Promise<StockyPurchaseOrderCounts> {
  const plan = await pending(db, orders, (id) => suppliers.forSupplier(id) !== null, problems);
  const counts: StockyPurchaseOrderCounts = {
    added: 0,
    alreadyImported: plan.alreadyImported,
    open: 0,
    deleted,
  };
  if (plan.orders.length === 0) return counts;

  const locations = await listLocations(db);
  const fallback = locations[0];
  if (!fallback) {
    problems.push({
      file: PURCHASE_ORDERS_FILE,
      line: 0,
      message: "Purchase orders were left out because the store's locations have not synced yet. Import the file again later.",
    });
    return counts;
  }
  const known = new Set(locations.map((location) => location.gid));
  let relocated = 0;
  const measured = new Set<string>();

  for (const order of plan.orders) {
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
    if (locationId !== order.receiveLocationGid) relocated++;
    const outcome = stockyOrderOutcome(order);
    const now = new Date();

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
          draftedAt: now,
          orderedAt: order.orderedAt,
          fullyReceivedAt: outcome.fullyReceivedAt,
          cancelledAt: outcome.status === "CANCELLED" ? now : null,
          issuedOn: onDay(order.issuedOn),
          expectedOn: onDay(order.expectedOn),
          shipOn: onDay(order.shipOn),
          cancelOn: onDay(order.cancelOn),
          invoiceOn: onDay(order.invoiceOn),
          paymentDueOn: onDay(order.paymentDueOn),
          supplierOrderNumber: order.supplierOrderNumber,
          invoiceNumber: order.invoiceNumber,
          notes: order.notes,
          createdByUserId: actor.type === "STAFF" ? actor.id : null,
          lineItems: { create: lineData(order) },
          charges: { create: chargeData(order) },
        },
      });
      await persistAllocation(tx, po.id);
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
    }, ORDER_TRANSACTION);
    if (!added) {
      counts.alreadyImported++;
      continue;
    }
    counts.added++;
    if (outcome.open) counts.open++;
  }

  for (const supplierId of measured) {
    await db.$transaction((tx) => refreshSupplierLeadTime(tx, supplierId));
  }
  if (relocated > 0) {
    problems.push({
      file: PURCHASE_ORDERS_FILE,
      line: 0,
      message: `${relocated === 1 ? "1 purchase order" : `${relocated} purchase orders`} had no receive location in this store and were set to ${fallback.name}.`,
    });
  }
  return counts;
}
