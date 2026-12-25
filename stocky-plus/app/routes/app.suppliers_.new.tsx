import type {
  ActionFunctionArgs,
  HeadersFunction,
  LoaderFunctionArgs,
} from "react-router";
import { useActionData, useLoaderData } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { requireActivePlanSnapshot } from "../billing/entitlements.server";
import { ActionFeedback } from "../components/ActionFeedback";
import { PlanRequiredBanner } from "../components/PlanRequiredBanner";
import { SupplierProfileForm } from "../components/purchasing/SupplierProfileForm";
import { readPlanAccess } from "../services/inventory-writes/plan-access.server";
import { planRefusal } from "../services/purchasing/action-result.server";
import { requirePurchasingContext } from "../services/purchasing/actor.server";
import { createSupplierFromForm } from "../services/purchasing/supplier-actions.server";
import {
  contactMethodOptions,
  emptySupplierProfile,
} from "../services/purchasing/supplier-view.server";
import { readShopProfile } from "../services/purchasing/shop-profile.server";
import { requireAdminTenant } from "../tenant/require-admin-tenant.server";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin, db } = await requireAdminTenant({ request });
  const [profile, { planActive, planEnded, overLimit }] = await Promise.all([
    readShopProfile(admin),
    readPlanAccess(db, admin),
  ]);
  return {
    values: emptySupplierProfile(profile.currencyCode),
    contactMethods: contactMethodOptions(),
    planActive,
    planEnded,
    overLimit,
  };
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const context = await requirePurchasingContext({ request });
  const refusal = await planRefusal("create", () =>
    requireActivePlanSnapshot(context.db, context.admin),
  );
  if (refusal) return refusal;
  return createSupplierFromForm(context, await request.formData());
};

export default function NewSupplier() {
  const { values, contactMethods, planActive, planEnded, overLimit } =
    useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();
  const failure = actionData && !actionData.ok ? actionData : null;

  return (
    <s-page heading="Add supplier">
      <s-link slot="breadcrumb-actions" href="/app/suppliers">
        Suppliers
      </s-link>
      {!planActive && (
        <PlanRequiredBanner
          records="Suppliers"
          ended={planEnded}
          overLimit={overLimit}
        />
      )}
      <ActionFeedback data={actionData} errorHeading="Supplier not added" />
      <s-section>
        <SupplierProfileForm
          intent="create"
          values={values}
          contactMethods={contactMethods}
          fieldErrors={failure?.fieldErrors ?? {}}
          failed={failure !== null}
          submitLabel="Add supplier"
          cancelHref="/app/suppliers"
        />
      </s-section>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
