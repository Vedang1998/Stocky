import type {
  ActionFunctionArgs,
  HeadersFunction,
  LoaderFunctionArgs,
} from "react-router";
import { useActionData, useLoaderData } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { ActionFeedback } from "../components/ActionFeedback";
import { PlanRequiredBanner } from "../components/PlanRequiredBanner";
import { AddProducts } from "../components/purchasing/AddProducts";
import { ChargesEditor } from "../components/purchasing/ChargesEditor";
import {
  OrderActionButtons,
  OrderDocuments,
  OrderHistory,
  OrderNotices,
  OrderTotals,
} from "../components/purchasing/OrderPanels";
import {
  PurchaseOrderDetailsForm,
  useEditedVersion,
} from "../components/purchasing/PurchaseOrderDetailsForm";
import {
  PurchaseOrderLineEditor,
  PurchaseOrderLines,
} from "../components/purchasing/PurchaseOrderLines";
import { ReceiptsSection } from "../components/purchasing/ReceiptsSection";
import { pageActions, pendingConfirmation } from "../lib/purchasing/order-page";
import {
  finishingWithoutPlan,
  STATUS_LABELS,
  STATUS_TONES,
} from "../lib/purchasing/status";
import {
  loadPurchaseOrderPage,
  purchaseOrderPageAction,
} from "../services/purchasing/purchase-order-page.server";
import { requireAdminTenant } from "../tenant/require-admin-tenant.server";

export const loader = async ({ request, params }: LoaderFunctionArgs) => {
  const { admin, db } = await requireAdminTenant({ request, params });
  return loadPurchaseOrderPage({ admin, db, request, params });
};

export const action = (args: ActionFunctionArgs) =>
  purchaseOrderPageAction(args);

export default function PurchaseOrderDetail() {
  const {
    order,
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

  const editedLine = order.permissions.editLines
    ? order.lines.find((line) => line.id === editLineId)
    : undefined;
  const actions = pageActions(order);
  const pendingAction = pendingConfirmation(actions, confirm);
  const orderHref = `/app/purchase-orders/${order.id}`;

  return (
    <s-page heading={`Purchase order ${order.poNumber}`}>
      <s-link slot="breadcrumb-actions" href="/app/purchase-orders">
        Purchase orders
      </s-link>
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
        pendingAction={pendingAction}
        pageHref={orderHref}
      />

      <s-section heading="Products">
        <s-stack direction="block" gap="base">
          <s-stack direction="inline" gap="small-200">
            <s-badge tone={STATUS_TONES[order.status]}>
              {STATUS_LABELS[order.status]}
            </s-badge>
            {order.archived && <s-badge>Archived</s-badge>}
            {order.overdue && <s-badge tone="warning">Overdue</s-badge>}
            <s-text color="subdued">Version {order.version}</s-text>
          </s-stack>
          <PurchaseOrderLines
            order={order}
            editLineId={editedLine?.id ?? null}
          />
        </s-stack>
      </s-section>

      {editedLine && (
        <PurchaseOrderLineEditor
          key={`${editedLine.id}-${order.version}`}
          order={order}
          line={editedLine}
          fieldErrors={{
            ...errorsFor("saveLine"),
            ...errorsFor("cancelUnits"),
          }}
          pageHref={orderHref}
        />
      )}

      {order.permissions.editLines && (
        <AddProducts
          pageHref={orderHref}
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
        pageHref={orderHref}
      />

      <PurchaseOrderDetailsForm
        key={`details-${details.version}`}
        order={order}
        shopCurrency={shopCurrency}
        fieldErrors={errorsFor("saveDetails")}
        failed={detailsFailed}
        editedVersion={details.version}
        onDiscard={details.release}
      />

      <s-section slot="aside" heading="Total">
        <OrderTotals order={order} shopCurrency={shopCurrency} />
      </s-section>

      <s-section slot="aside" heading="Supplier">
        <s-stack direction="block" gap="small-200">
          <s-link href={`/app/suppliers/${order.supplier.id}`}>
            {order.supplier.name}
          </s-link>
          {order.supplier.archived && <s-badge>Archived supplier</s-badge>}
          {order.supplier.contactEmail && (
            <s-text color="subdued">{order.supplier.contactEmail}</s-text>
          )}
        </s-stack>
      </s-section>

      <s-section slot="aside" heading="Actions">
        <OrderActionButtons
          order={order}
          actions={actions}
          pageHref={orderHref}
        />
      </s-section>

      <s-section slot="aside" heading="Documents">
        <OrderDocuments
          order={order}
          emailHref={emailHref}
          pdfParts={pdfParts}
          actions={actions}
        />
      </s-section>

      <s-section slot="aside" heading="History">
        <OrderHistory history={history} timeZone={timeZone} />
      </s-section>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
