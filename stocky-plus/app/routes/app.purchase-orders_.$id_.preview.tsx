/**
 * The redesigned purchase-order page, shipped beside the current one at
 * `/app/purchase-orders/:id/preview` until a store test lets it take over.
 * Same data, same forms, new layout.
 */
import { Suspense, useState } from "react";
import type {
  ActionFunctionArgs,
  HeadersFunction,
  LoaderFunctionArgs,
} from "react-router";
import { Await, useActionData, useLoaderData } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { ActionFeedback } from "../components/ActionFeedback";
import { PlanRequiredBanner } from "../components/PlanRequiredBanner";
import { AddProducts } from "../components/purchasing/AddProducts";
import { ChargesEditor } from "../components/purchasing/ChargesEditor";
import { OrderHeader } from "../components/purchasing/OrderHeader";
import {
  OrderLines,
  type LineSalesState,
} from "../components/purchasing/OrderLines";
import {
  OrderActionButtons,
  OrderDocuments,
  OrderHistory,
  OrderNotices,
  OrderTotals,
} from "../components/purchasing/OrderPanels";
import {
  PurchaseOrderDetailsForm,
  ReadOnlyDetails,
  useEditedVersion,
} from "../components/purchasing/PurchaseOrderDetailsForm";
import { PurchaseOrderLineEditor } from "../components/purchasing/PurchaseOrderLines";
import { ReceiptsSection } from "../components/purchasing/ReceiptsSection";
import { formatMoney } from "../lib/decimal-format";
import { pageActions, pendingConfirmation } from "../lib/purchasing/order-page";
import { finishingWithoutPlan } from "../lib/purchasing/status";
import {
  loadLineSales,
  loadLineStock,
  loadSupplierFacts,
} from "../services/purchasing/line-insights.server";
import {
  loadPurchaseOrderPage,
  purchaseOrderPageAction,
} from "../services/purchasing/purchase-order-page.server";
import { readShopReportingProfile } from "../tenant/bootstrap.server";
import { requireAdminTenant } from "../tenant/require-admin-tenant.server";

/** Numbers beside the order never stop the order itself from opening. */
function orNull<T>(what: string, read: Promise<T>): Promise<T | null> {
  return read.catch((error: unknown) => {
    console.error(`Purchase order page: ${what} not read`, error);
    return null;
  });
}

export const loader = async ({ request, params }: LoaderFunctionArgs) => {
  const { admin, tenant, db } = await requireAdminTenant({ request, params });
  const page = await loadPurchaseOrderPage({ admin, db, request, params });
  const { order, timeZone } = page;
  const [stock, supplier] = await Promise.all([
    orNull("stock", loadLineStock(db, order)),
    orNull("supplier", loadSupplierFacts(db, order)),
  ]);
  return {
    ...page,
    stock,
    supplier,
    // Not awaited: reading 90 days of orders must not hold the page back.
    sales: orNull(
      "recent sales",
      readShopReportingProfile(tenant).then(({ installedAt }) =>
        loadLineSales(db, order, { timeZone, installedAt }),
      ),
    ),
  };
};

export const action = (args: ActionFunctionArgs) =>
  purchaseOrderPageAction(args);

export default function PurchaseOrderPreview() {
  const {
    order,
    stock,
    supplier,
    sales,
    planActive,
    planEnded,
    overLimit,
    receipts,
    history,
    productSearch,
    editLineId,
    confirm,
    timeZone,
    shopCurrency,
    emailHref,
    pdfParts,
    receivingEnabled,
    chargeKinds,
    allocationMethods,
  } = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();
  const failure = actionData && !actionData.ok ? actionData : null;
  const errorsFor = (intent: string) =>
    failure?.intent === intent ? failure.fieldErrors : {};
  const detailsFailed = failure?.intent === "saveDetails";
  const details = useEditedVersion(order.version, detailsFailed);
  // Details open for editing at one order version, so a saved change (a new
  // version) closes them and a refused one keeps them open.
  const [editingVersion, setEditingVersion] = useState(
    detailsFailed ? details.version : null,
  );

  const { editLines, editHeader } = order.permissions;
  const editedLine = editLines
    ? order.lines.find((line) => line.id === editLineId)
    : undefined;
  const actions = pageActions(order);
  const currentHref = `/app/purchase-orders/${order.id}`;
  const pageHref = `${currentHref}/preview`;
  const lines = (state: LineSalesState) => (
    <OrderLines
      order={order}
      stock={stock}
      sales={state}
      editLineId={editedLine?.id ?? null}
      pageHref={pageHref}
    />
  );

  return (
    <s-page heading={`Purchase order ${order.poNumber}`} inlineSize="large">
      <s-link slot="breadcrumb-actions" href="/app/purchase-orders">
        Purchase orders
      </s-link>
      <s-button slot="secondary-actions" href={currentHref}>
        Back to the current page
      </s-button>
      {!planActive && (
        <PlanRequiredBanner
          records="Purchase orders"
          ended={planEnded}
          finishing={finishingWithoutPlan(order.permissions, order.totals)}
          overLimit={overLimit}
        />
      )}
      <ActionFeedback
        data={actionData}
        errorHeading="Purchase order not updated"
      />
      <OrderNotices
        order={order}
        pendingAction={pendingConfirmation(actions, confirm)}
        pageHref={pageHref}
      />
      {supplier?.minimumOrder && supplier.belowMinimum && editLines && (
        <s-banner tone="warning" heading="Below the supplier's minimum order">
          <s-paragraph>
            {order.supplier.name} asks for at least{" "}
            {formatMoney(supplier.minimumOrder.amount, order.currency)}. The
            products on this order come to{" "}
            {formatMoney(order.totals.merchandiseAmount, order.currency)}.
          </s-paragraph>
        </s-banner>
      )}

      <OrderHeader order={order} supplier={supplier}>
        <OrderActionButtons
          order={order}
          actions={actions}
          pageHref={pageHref}
          direction="inline"
        />
      </OrderHeader>

      {editedLine && (
        <PurchaseOrderLineEditor
          key={`${editedLine.id}-${order.version}`}
          order={order}
          line={editedLine}
          fieldErrors={{
            ...errorsFor("saveLine"),
            ...errorsFor("cancelUnits"),
          }}
          pageHref={pageHref}
        />
      )}

      <s-section heading="Products">
        <Suspense fallback={lines("loading")}>
          <Await resolve={sales} errorElement={lines("failed")}>
            {(read) => lines(read ?? "failed")}
          </Await>
        </Suspense>
      </s-section>

      <s-query-container>
        <s-grid
          gridTemplateColumns="@container (inline-size > 900px) 2fr 1fr, 1fr"
          gap="base"
          alignItems="start"
        >
          <s-stack direction="block" gap="base">
            {editLines && (
              <AddProducts
                pageHref={pageHref}
                version={order.version}
                currency={order.currency}
                search={productSearch}
              />
            )}
            <ChargesEditor
              key={order.version}
              order={order}
              chargeKinds={chargeKinds}
              allocationMethods={allocationMethods}
              fieldErrors={errorsFor("saveCharges")}
            />
            <ReceiptsSection
              order={order}
              receipts={receipts}
              confirmReverseId={
                confirm?.startsWith("reverse:")
                  ? confirm.slice("reverse:".length)
                  : null
              }
              timeZone={timeZone}
              receivingEnabled={receivingEnabled}
              pageHref={pageHref}
            />
          </s-stack>

          <s-stack direction="block" gap="base">
            <s-section heading="Total">
              <OrderTotals order={order} shopCurrency={shopCurrency} />
            </s-section>
            {editHeader && editingVersion === details.version ? (
              <>
                <PurchaseOrderDetailsForm
                  key={`details-${details.version}`}
                  order={order}
                  shopCurrency={shopCurrency}
                  fieldErrors={errorsFor("saveDetails")}
                  failed={detailsFailed}
                  editedVersion={details.version}
                  onDiscard={() => {
                    details.release();
                    setEditingVersion(order.version);
                  }}
                />
                <s-button
                  variant="tertiary"
                  onClick={() => setEditingVersion(null)}
                >
                  Close without saving
                </s-button>
              </>
            ) : (
              <s-section heading="Details">
                <s-stack direction="block" gap="base">
                  <ReadOnlyDetails order={order} />
                  {editHeader && (
                    <s-button
                      onClick={() => setEditingVersion(details.version)}
                    >
                      Edit details
                    </s-button>
                  )}
                </s-stack>
              </s-section>
            )}
            <s-section heading="Documents">
              <OrderDocuments
                order={order}
                emailHref={emailHref}
                pdfParts={pdfParts}
                actions={actions}
              />
            </s-section>
            <s-section heading="History">
              <OrderHistory history={history} timeZone={timeZone} />
            </s-section>
          </s-stack>
        </s-grid>
      </s-query-container>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
