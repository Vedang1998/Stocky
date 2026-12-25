/** Loader and action of the purchase-order page. */
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { isInventoryWriteEnabled } from "../../lib/feature-flags.server";
import { describePurchasingEvent } from "../../lib/purchasing/history";
import { awaitsApproval } from "../../lib/purchasing/order-page";
import {
  ALLOCATION_METHOD_LABELS,
  ALLOCATION_METHODS,
  CHARGE_KIND_LABELS,
  CHARGE_KINDS,
} from "../../lib/purchasing/totals";
import {
  readPlanAccess,
  requirePlanFor,
} from "../inventory-writes/plan-access.server";
import { purchaseOrderPlanStep } from "../inventory-writes/plan-steps";
import { actionFailure, planRefusal } from "./action-result.server";
import type { PurchasingContext } from "./actor.server";
import { purchaseOrderPdfParts, supplierEmailHref } from "./documents.server";
import { PurchasingError } from "./errors";
import { listPurchasingEvents } from "./events.server";
import { loadLineStock } from "./line-insights.server";
import { runPurchaseOrderIntent } from "./purchase-order-actions.server";
import { getPurchaseOrderView } from "./purchase-order-view.server";
import { listPurchaseOrderReceipts } from "./receiving.server";
import { readShopProfile } from "./shop-profile.server";
import { requireUploadContext } from "./upload-context.server";
import { searchVariants, variantDisplayName } from "./variants.server";

const HISTORY_LENGTH = 30;

export async function loadPurchaseOrderPage({
  context: { admin, db, actor },
  request,
  params,
}: {
  context: PurchasingContext;
  request: LoaderFunctionArgs["request"];
  params: LoaderFunctionArgs["params"];
}) {
  const purchaseOrderId = params.id ?? "";
  const url = new URL(request.url);
  const profile = await readShopProfile(admin);

  const order = await getPurchaseOrderView(db, purchaseOrderId, {
    admin,
    today: profile.today,
    shopCurrency: profile.currencyCode,
    viewer: actor,
  }).catch((error: unknown) => {
    if (error instanceof PurchasingError && error.code === "not_found") {
      throw new Response("Purchase order not found", { status: 404 });
    }
    throw error;
  });

  const find = (url.searchParams.get("find") ?? "").trim().slice(0, 100);
  const [
    { planActive, planEnded, overLimit },
    receipts,
    events,
    matches,
    stock,
  ] = await Promise.all([
    readPlanAccess(db, admin),
    listPurchaseOrderReceipts(db, order.id),
    listPurchasingEvents(
      db,
      { subjectType: "PURCHASE_ORDER", subjectId: order.id },
      HISTORY_LENGTH,
    ),
    order.permissions.editLines && find
      ? searchVariants(db, find)
      : { variants: [], hasMore: false },
    // Numbers beside the order never stop the order itself from opening.
    // Recent sales come from their own request once the page is open.
    loadLineStock(db, order).catch((error: unknown) => {
      console.error("Purchase order page: stock not read", error);
      return null;
    }),
  ]);
  const onOrder = new Set(order.lines.map((line) => line.variantGid));

  return {
    order,
    stock,
    planActive,
    planEnded,
    overLimit,
    receipts,
    history: events.map((event) => ({
      id: event.id,
      text: describePurchasingEvent(event.action, event.details),
      at: event.createdAt,
    })),
    productSearch: {
      query: find,
      hasMore: matches.hasMore,
      results: matches.variants.map((variant) => ({
        variantGid: variant.variantGid,
        name: variantDisplayName(variant),
        sku: variant.sku,
        barcode: variant.barcode,
        onOrder: onOrder.has(variant.variantGid),
      })),
    },
    timeZone: profile.ianaTimezone,
    shopCurrency: profile.currencyCode,
    emailHref:
      order.status === "CANCELLED" || awaitsApproval(order)
        ? null
        : supplierEmailHref(order, profile.name),
    pdfParts: purchaseOrderPdfParts(order),
    receivingEnabled: isInventoryWriteEnabled("receiptWrites"),
    chargeKinds: CHARGE_KINDS.map((value) => ({
      value,
      label: CHARGE_KIND_LABELS[value],
    })),
    allocationMethods: ALLOCATION_METHODS.map((value) => ({
      value,
      label: ALLOCATION_METHOD_LABELS[value],
    })),
  };
}

// A lines file is at most 1 MB; the rest of the form is small.
const MAX_FORM_BYTES = 2_000_000;

export async function purchaseOrderPageAction({
  request,
  params,
}: ActionFunctionArgs) {
  const context = await requireUploadContext({
    request,
    params,
    maxFormBytes: MAX_FORM_BYTES,
  });
  if (!context) {
    return actionFailure("importLines", "The file is larger than 1 MB.");
  }
  const form = await request.formData();
  // Without an active plan an order already under way can still have a
  // receipt finished, be closed short or be cancelled; every other step
  // needs one.
  const step = purchaseOrderPlanStep(form.get("intent"));
  const refusal = await planRefusal(String(form.get("intent") ?? ""), () =>
    requirePlanFor(step, context.db, context.admin, {
      document: "purchase order",
    }),
  );
  if (refusal) return refusal;
  return runPurchaseOrderIntent(context, params.id ?? "", form);
}
