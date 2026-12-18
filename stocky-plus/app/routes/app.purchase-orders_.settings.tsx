import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { Form, useActionData, useLoaderData, useNavigation } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import {
  getShopEntitlements,
  hasCapability,
  requireCapabilityToStart,
} from "../billing/entitlements.server";
import { FormReader } from "../lib/purchasing/form-input";
import {
  getApprovalPolicy,
  parseApprovalPolicyForm,
  saveApprovalPolicy,
} from "../services/purchasing/approvals.server";
import { readShopProfile } from "../services/purchasing/shop-profile.server";
import { requireAdminTenant } from "../tenant/require-admin-tenant.server";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin, db } = await requireAdminTenant({ request });
  const [entitlements, policy, profile] = await Promise.all([
    getShopEntitlements({ admin, db }),
    getApprovalPolicy(db),
    readShopProfile(admin),
  ]);
  const shopCurrency = profile.currencyCode ?? "USD";
  return {
    included: hasCapability(entitlements, "workflow.approvals"),
    shopCurrency,
    required: policy.required,
    minimum: policy.minimum?.toFixed(2) ?? "",
    // A minimum entered before the store changed currency is shown as such.
    minimumCurrency: policy.currency,
  };
};

type ActionResult = { ok: true } | { ok: false; errors: Record<string, string> };

export const action = async ({ request }: ActionFunctionArgs): Promise<ActionResult> => {
  const { admin, db } = await requireAdminTenant({ request });
  const [formData, { currencyCode }] = await Promise.all([request.formData(), readShopProfile(admin)]);
  const form = new FormReader(formData);
  const policy = parseApprovalPolicyForm(form, currencyCode ?? "USD");
  if (!policy) return { ok: false, errors: form.errors };
  // Turning approvals off, or leaving them off, is always allowed.
  if (policy.required) {
    await requireCapabilityToStart(db, await getShopEntitlements({ admin, db }), "workflow.approvals");
  }
  await saveApprovalPolicy(db, policy);
  return { ok: true };
};

export default function PurchaseOrderSettings() {
  const { included, shopCurrency, required, minimum, minimumCurrency } =
    useLoaderData<typeof loader>();
  const result = useActionData<typeof action>();
  const navigation = useNavigation();
  const errors = result && !result.ok ? result.errors : {};
  const saving = navigation.state !== "idle" && navigation.formMethod === "POST";
  const canSave = included || required;

  return (
    <s-page heading="Purchase order settings">
      <s-link slot="breadcrumb-actions" href="/app/purchase-orders">
        Purchase orders
      </s-link>

      {result?.ok && <s-banner tone="success" heading="Settings saved" />}
      {result && !result.ok && (
        <s-banner tone="critical" heading="Settings were not saved">
          <s-paragraph>Check the highlighted fields and save again.</s-paragraph>
        </s-banner>
      )}
      {!included && (
        <s-banner tone="info" heading="Approvals are part of the Growth plan">
          <s-paragraph>
            Upgrade on the Billing page to ask for approval before purchase orders are sent.
            {required ? " You can still turn approvals off here." : ""}
          </s-paragraph>
        </s-banner>
      )}

      <Form method="post">
        <s-section heading="Approvals">
          <s-stack direction="block" gap="base">
            <s-paragraph>
              When approvals are on, a purchase order cannot be sent or marked as ordered until a
              staff member other than the one who created it approves it. A change to the order
              after approval needs approving again.
            </s-paragraph>
            <s-checkbox
              label="Purchase orders need approval before they are sent or ordered"
              name="approvalRequired"
              value="on"
              {...(required ? { checked: true } : {})}
              {...(!included && !required ? { disabled: true } : {})}
            />
            <s-number-field
              label="Only for orders of this total or more"
              name="approvalMinimum"
              suffix={shopCurrency}
              details={
                minimumCurrency && minimumCurrency !== shopCurrency
                  ? `Entered in ${minimumCurrency}. Save again to use ${shopCurrency}.`
                  : "Leave empty to ask for approval on every order. An order in another currency is compared through its exchange rate; one with no exchange rate always needs approval."
              }
              min={0.01}
              step={0.01}
              value={minimum}
              error={errors.approvalMinimum}
            />
            <s-stack direction="inline" gap="base">
              <s-button
                type="submit"
                variant="primary"
                {...(!canSave ? { disabled: true } : {})}
                {...(saving ? { loading: true } : {})}
              >
                Save settings
              </s-button>
            </s-stack>
          </s-stack>
        </s-section>
      </Form>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
