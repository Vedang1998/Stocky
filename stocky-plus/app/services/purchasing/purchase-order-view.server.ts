/**
 * The purchase-order page's read model: one order with its lines priced,
 * charges allocated, totals, and what the lifecycle rules allow next. Money is
 * returned as exact decimal strings, so nothing downstream does arithmetic.
 */
import type { TenantDb } from "../../tenant/tenant-db.server";
import {
  toFixed,
  toFixedOrNull,
  toInputString,
  UNIT_COST_SCALE,
} from "../../lib/purchasing/decimal";
import {
  formatCalendarDate,
  parseCalendarDate,
} from "../../lib/purchasing/form-input";
import { awaitsApproval } from "../../lib/purchasing/order-page";
import {
  canEditCommercialTerms,
  canEditHeader,
  canEditLines,
  canPerform,
  isIncoming,
  OPEN_STATUSES,
  type PurchaseOrderAction,
  type PurchaseOrderStatus,
} from "../../lib/purchasing/status";
import {
  projectedMarginPercent,
  toShopCurrency,
  type AllocationMethod,
  type ChargeKind,
} from "../../lib/purchasing/totals";
import type { AdminGraphQLClient } from "../shopify-gql.server";
import type { PurchasingActor } from "./actor.server";
import {
  approvalDenial,
  getApprovalPolicy,
  isApproved,
  needsApproval,
  orderAuthors,
  receivingBlockedReason,
} from "./approvals.server";
import { listLocations, type DestinationLocation } from "./locations.server";
import { supplierLeadTime } from "./planning.server";
import {
  effectiveCharges,
  internalHeaderToken,
  lifecycleStateOf,
  lineNoteToken,
  loadPurchaseOrder,
  remainingQuantity,
  totalsFor,
} from "./purchase-order-records.server";
import { variantDisplayName } from "./variants.server";

const LIFECYCLE_ACTIONS: readonly PurchaseOrderAction[] = [
  "markSent",
  "markOrdered",
  "cancel",
  "close",
  "archive",
  "unarchive",
  "delete",
];

export type PurchaseOrderLineView = {
  id: string;
  variantGid: string;
  name: string;
  sku: string | null;
  vendorSku: string | null;
  barcode: string | null;
  packSize: number | null;
  orderUnit: string | null;
  orderedQty: number;
  receivedQty: number;
  cancelledQty: number;
  remainingQty: number;
  unitCost: string;
  /** The unit cost without padding zeros, for the edit field. */
  unitCostInput: string;
  /** True when someone typed the cost; false when it came from supplier terms. */
  manualCost: boolean;
  /** No cost is on file, so the line is priced at zero. */
  missingCost: boolean;
  discountPercentInput: string;
  taxRatePercentInput: string;
  note: string | null;
  /** Stands for the note; the line editor posts it back. */
  shownNote: string;
  netAmount: string;
  taxAmount: string;
  landedUnitCost: string;
  /** Projected margin over landed cost, in percent; null when it cannot be worked out. */
  marginPercent: string | null;
  /** Retail price in shop currency when the line was added; null when unknown. */
  retailPrice: string | null;
};

export type PurchaseOrderChargeView = {
  kind: ChargeKind;
  description: string | null;
  amount: string;
  allocate: boolean;
};

/** A product of this order that is also waiting on another open order. */
export type AlsoOnOrderView = {
  variantGid: string;
  name: string;
  orders: Array<{
    id: string;
    poNumber: string;
    status: PurchaseOrderStatus;
    supplierName: string;
    /** Units not yet received or cancelled on that order. */
    remainingQty: number;
  }>;
};

export type PurchaseOrderView = {
  id: string;
  poNumber: string;
  status: PurchaseOrderStatus;
  archived: boolean;
  version: number;
  /** Stands for the details no version covers; the details form posts it back. */
  shownInternal: string;
  /** The document version the supplier was last sent; null when never sent. */
  sentVersion: number | null;
  sentAt: Date | null;
  supplier: {
    id: string;
    name: string;
    archived: boolean;
    contactEmail: string | null;
    contactName: string | null;
    contactPhone: string | null;
    /** The merchant's lead time for the supplier, else the measured one. */
    leadTimeDays: number | null;
    leadTimeMeasured: boolean;
    /** The supplier's minimum order value, in the supplier's own currency. */
    minimumOrder: { amount: string; currency: string } | null;
    /** The order's products come to less than that minimum. */
    belowMinimum: boolean;
  };
  locationGid: string;
  /** Null when the destination is no longer a location of the shop. */
  location: DestinationLocation | null;
  /** Active locations the destination can be changed to. */
  locationOptions: DestinationLocation[];
  currency: string;
  exchangeRateInput: string;
  /** Still incoming with an expected date before the merchant's today. */
  overdue: boolean;
  header: {
    supplierOrderNumber: string | null;
    invoiceNumber: string | null;
    issuedOn: string | null;
    expectedOn: string | null;
    shipOn: string | null;
    cancelOn: string | null;
    invoiceOn: string | null;
    paymentDueOn: string | null;
    paymentTerms: string | null;
    shippingTerms: string | null;
    shipToAddress: string | null;
    billToAddress: string | null;
    buyerName: string | null;
    notes: string | null;
    supplierNotes: string | null;
  };
  lines: PurchaseOrderLineView[];
  /**
   * While this order is a draft or sent, its products that other open orders
   * (from any supplier) are already bringing in: a possible double order.
   */
  alsoOnOpenOrders: AlsoOnOrderView[];
  charges: PurchaseOrderChargeView[];
  landedCostMethod: AllocationMethod;
  totals: {
    units: number;
    receivedUnits: number;
    remainingUnits: number;
    merchandiseAmount: string;
    lineDiscountAmount: string;
    taxAmount: string;
    chargesAmount: string;
    totalAmount: string;
    /** The order total in shop currency; null when the currencies match or no rate is set. */
    totalInShopCurrency: string | null;
    /** How allocated charges were actually spread; null when there was nothing to spread. */
    allocationApplied: AllocationMethod | null;
    unallocatedAmount: string;
  };
  permissions: {
    editHeader: boolean;
    editTerms: boolean;
    editLines: boolean;
    actions: PurchaseOrderAction[];
    /** Why a delivery cannot be received right now; null when it can. */
    receivingDenial: string | null;
  };
  /** Null when no viewer was given or the shop's approval rules do not apply to this order now. */
  approval: {
    approved: boolean;
    approvedAt: Date | null;
    /** Why the viewer cannot approve it; null when they can. */
    denial: string | null;
  } | null;
};

/** Other open orders still waiting on any of these products. */
async function findAlsoOnOpenOrders(
  db: TenantDb,
  purchaseOrderId: string,
  lines: readonly PurchaseOrderLineView[],
): Promise<AlsoOnOrderView[]> {
  // At most MAX_LINES_PER_ORDER (1,000) variants, well within one query.
  const variants = { in: lines.map((line) => line.variantGid) };
  // Read from the orders, and the supplier names apart: the tenant client
  // checks every row's own order or supplier with a query each, which took
  // seconds for a long order.
  const others: Array<{
    id: string;
    poNumber: string | null;
    status: PurchaseOrderStatus;
    supplierId: string;
    lineItems: Array<{
      shopifyVariantId: string;
      orderedQty: number;
      receivedQty: number;
      cancelledQty: number;
    }>;
  }> = await db.purchaseOrder.findMany({
    where: {
      id: { not: purchaseOrderId },
      archivedAt: null,
      status: { in: [...OPEN_STATUSES] },
      lineItems: { some: { shopifyVariantId: variants } },
    },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: {
      id: true,
      poNumber: true,
      status: true,
      supplierId: true,
      lineItems: {
        where: { shopifyVariantId: variants },
        select: {
          shopifyVariantId: true,
          orderedQty: true,
          receivedQty: true,
          cancelledQty: true,
        },
      },
    },
  });
  if (others.length === 0) return [];
  const suppliers: Array<{ id: string; name: string }> =
    await db.supplier.findMany({
      where: { id: { in: others.map((other) => other.supplierId) } },
      select: { id: true, name: true },
    });
  const supplierNames = new Map(suppliers.map(({ id, name }) => [id, name]));

  const found = new Map<string, AlsoOnOrderView["orders"]>();
  for (const other of others) {
    for (const line of other.lineItems) {
      const remainingQty = remainingQuantity(line);
      if (remainingQty <= 0) continue;
      const orders = found.get(line.shopifyVariantId) ?? [];
      orders.push({
        id: other.id,
        poNumber: other.poNumber ?? other.id,
        status: other.status,
        supplierName: supplierNames.get(other.supplierId)!,
        remainingQty,
      });
      found.set(line.shopifyVariantId, orders);
    }
  }
  // In the order the lines appear on this purchase order.
  return lines.flatMap(({ variantGid, name }) => {
    const orders = found.get(variantGid);
    return orders ? [{ variantGid, name, orders }] : [];
  });
}

export async function getPurchaseOrderView(
  db: TenantDb,
  purchaseOrderId: string,
  options: {
    admin?: AdminGraphQLClient;
    /** The merchant's calendar date as YYYY-MM-DD. */
    today?: string | null;
    shopCurrency?: string | null;
    /** The staff member viewing the order, to say whether they can approve it. */
    viewer?: PurchasingActor;
  } = {},
): Promise<PurchaseOrderView> {
  const [po, locations, policy] = await Promise.all([
    loadPurchaseOrder(db, purchaseOrderId),
    listLocations(db, options.admin),
    options.viewer ? getApprovalPolicy(db) : null,
  ]);
  const state = lifecycleStateOf(po);
  const totals = totalsFor(po);
  const costs = new Map(totals.lines.map((line) => [line.id, line]));
  const today = options.today ? parseCalendarDate(options.today) : null;
  const sameCurrency =
    !options.shopCurrency || options.shopCurrency === po.currency;

  const lines = po.lineItems.map((line): PurchaseOrderLineView => {
    const cost = costs.get(line.id)!;
    const missingCost = !line.manualCostOverride && line.unitCost.isZero();
    // With no cost on file the line is priced at zero, which is not a cost:
    // a margin from it would read 100% (or near it once charges are spread).
    const margin = missingCost
      ? null
      : projectedMarginPercent(
          line.retailPrice,
          toShopCurrency(cost.landedUnitCost, po.exchangeRate, sameCurrency),
        );
    return {
      id: line.id,
      variantGid: line.shopifyVariantId,
      name: variantDisplayName(line),
      sku: line.sku,
      vendorSku: line.vendorSku,
      barcode: line.barcode,
      packSize: line.packSize,
      orderUnit: line.orderUnit,
      orderedQty: line.orderedQty,
      receivedQty: line.receivedQty,
      cancelledQty: line.cancelledQty,
      remainingQty: remainingQuantity(line),
      unitCost: toFixed(line.unitCost, UNIT_COST_SCALE),
      unitCostInput: toInputString(line.unitCost),
      manualCost: line.manualCostOverride,
      missingCost,
      discountPercentInput: toInputString(line.discountPercent),
      taxRatePercentInput: toInputString(line.taxRatePercent),
      note: line.note,
      shownNote: lineNoteToken(line),
      netAmount: toFixed(cost.netAmount),
      taxAmount: toFixed(cost.taxAmount),
      landedUnitCost: toFixed(cost.landedUnitCost, UNIT_COST_SCALE),
      marginPercent: toFixedOrNull(margin, 1),
      retailPrice: toFixedOrNull(line.retailPrice),
    };
  });

  const approved = isApproved(po);
  const approval =
    policy && options.viewer && needsApproval(po, policy)
      ? {
          approved,
          approvedAt: approved ? po.approvedAt : null,
          denial: approvalDenial(
            po,
            policy,
            options.viewer,
            approved ? new Set() : await orderAuthors(db, po),
          ),
        }
      : null;
  const awaitingApproval = awaitsApproval({ approval });
  const alsoOnOpenOrders =
    // Only until the order is placed: after that a warning cannot help.
    canPerform(state, "markOrdered")
      ? await findAlsoOnOpenOrders(db, po.id, lines)
      : [];

  const totalInShopCurrency = sameCurrency
    ? null
    : toShopCurrency(totals.totalAmount, po.exchangeRate, false);

  const leadTime = supplierLeadTime(po.supplier);
  const { minimumOrderValue } = po.supplier;

  return {
    id: po.id,
    poNumber: po.poNumber ?? po.id,
    status: po.status,
    archived: state.archived,
    version: po.version,
    shownInternal: internalHeaderToken(po),
    sentVersion: po.sentVersion,
    sentAt: po.sentAt,
    supplier: {
      id: po.supplier.id,
      name: po.supplier.name,
      archived: po.supplier.status !== "ACTIVE",
      contactEmail: po.supplier.contactEmail,
      contactName: po.supplier.contactName,
      contactPhone: po.supplier.contactPhone,
      leadTimeDays: leadTime.leadTimeDays,
      leadTimeMeasured: leadTime.leadTimeSource === "measured",
      minimumOrder: minimumOrderValue && {
        amount: toFixed(minimumOrderValue),
        currency: po.supplier.currency,
      },
      // Amounts in two currencies cannot be compared.
      belowMinimum:
        minimumOrderValue !== null &&
        po.supplier.currency === po.currency &&
        lines.length > 0 &&
        totals.merchandiseAmount.lessThan(minimumOrderValue),
    },
    locationGid: po.locationId,
    location: locations.find((l) => l.gid === po.locationId) ?? null,
    locationOptions: locations.filter((l) => l.isActive),
    currency: po.currency,
    exchangeRateInput: toInputString(po.exchangeRate),
    overdue:
      today !== null &&
      !state.archived &&
      isIncoming(po.status) &&
      po.expectedOn !== null &&
      po.expectedOn.getTime() < today.getTime(),
    header: {
      supplierOrderNumber: po.supplierOrderNumber,
      invoiceNumber: po.invoiceNumber,
      issuedOn: formatCalendarDate(po.issuedOn),
      expectedOn: formatCalendarDate(po.expectedOn),
      shipOn: formatCalendarDate(po.shipOn),
      cancelOn: formatCalendarDate(po.cancelOn),
      invoiceOn: formatCalendarDate(po.invoiceOn),
      paymentDueOn: formatCalendarDate(po.paymentDueOn),
      paymentTerms: po.paymentTerms,
      shippingTerms: po.shippingTerms,
      shipToAddress: po.shipToAddress,
      billToAddress: po.billToAddress,
      buyerName: po.buyerName,
      notes: po.notes,
      supplierNotes: po.supplierNotes,
    },
    lines,
    alsoOnOpenOrders,
    charges: effectiveCharges(po).map((charge) => ({
      kind: charge.kind,
      description: charge.description,
      amount: toFixed(charge.amount),
      allocate: charge.allocate,
    })),
    landedCostMethod: po.landedCostMethod,
    totals: {
      units: totals.units,
      receivedUnits: po.lineItems.reduce((sum, l) => sum + l.receivedQty, 0),
      remainingUnits: po.lineItems.reduce(
        (sum, l) => sum + remainingQuantity(l),
        0,
      ),
      merchandiseAmount: toFixed(totals.merchandiseAmount),
      lineDiscountAmount: toFixed(totals.lineDiscountAmount),
      taxAmount: toFixed(totals.taxAmount),
      chargesAmount: toFixed(totals.chargesAmount),
      totalAmount: toFixed(totals.totalAmount),
      totalInShopCurrency: toFixedOrNull(totalInShopCurrency),
      allocationApplied: totals.allocation.applied,
      unallocatedAmount: toFixed(totals.allocation.unallocatedAmount),
    },
    permissions: {
      editHeader: canEditHeader(state),
      editTerms: canEditCommercialTerms(state),
      editLines: canEditLines(state),
      // Sending and ordering wait for approval when the shop asks for one.
      actions: LIFECYCLE_ACTIONS.filter(
        (action) =>
          canPerform(state, action) &&
          !(awaitingApproval && (action === "markSent" || action === "markOrdered")),
      ),
      receivingDenial: await receivingBlockedReason(db, po),
    },
    approval,
  };
}
