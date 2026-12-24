import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { Form, useActionData, useLoaderData, useNavigation } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import {
  getShopEntitlements,
  hasCapability,
  requireCapabilityToStart,
} from "../billing/entitlements.server";
import { formatMoment } from "../lib/purchasing/display";
import { FormReader } from "../lib/purchasing/form-input";
import { describePurchasingEvent } from "../lib/purchasing/history";
import {
  CHANGED_SINCE_SHOWN_MESSAGE,
  changedSinceShown,
  SHOWN_FIELD,
  shownValues,
} from "../lib/shown-values";
import { requirePurchasingContext } from "../services/purchasing/actor.server";
import {
  getApprovalPolicy,
  lastApprovalPolicyChange,
  parseApprovalPolicyForm,
  saveApprovalPolicy,
  type ApprovalPolicy,
} from "../services/purchasing/approvals.server";
import { readShopProfile } from "../services/purchasing/shop-profile.server";

/** The settings by the name of their field. */
const policyFields = (policy: ApprovalPolicy) => ({
  approvalRequired: policy.required,
  approvalMinimum: policy.minimum?.toFixed(2) ?? "",
});

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin, db, actor } = await requirePurchasingContext({ request });
  const [entitlements, policy, profile, lastChange] = await Promise.all([
    getShopEntitlements({ admin, db }),
    getApprovalPolicy(db),
    readShopProfile(admin),
    lastApprovalPolicyChange(db),
  ]);
  const shopCurrency = profile.currencyCode ?? "USD";
  return {
    included: hasCapability(entitlements, "workflow.approvals"),
    shopCurrency,
    shown: shownValues(policyFields(policy)),
    required: policy.required,
    minimum: policy.minimum?.toFixed(2) ?? "",
    // A minimum entered before the store changed currency is shown as such.
    minimumCurrency: policy.currency,
    timeZone: profile.ianaTimezone,
    lastChange: lastChange && {
      text: describePurchasingEvent(lastChange.action, lastChange.details),
      at: lastChange.createdAt,
      // ProPo sees staff IDs, not names.
      by:
        lastChange.actorId === null
          ? "an unknown staff member"
          : lastChange.actorId === actor.id
            ? "you"
            : `staff member ${lastChange.actorId}`,
    },
  };
};

type ActionResult = { ok: true } | { ok: false; errors: Record<string, string> };

export const action = async ({ request }: ActionFunctionArgs): Promise<ActionResult> => {
  const { admin, db, actor } = await requirePurchasingContext({ request });
  const [formData, { currencyCode }] = await Promise.all([request.formData(), readShopProfile(admin)]);
  const form = new FormReader(formData);
  const policy = parseApprovalPolicyForm(form, currencyCode ?? "USD");
  if (!policy) return { ok: false, errors: form.errors };
  const stored = await getApprovalPolicy(db);
  if (changedSinceShown(formData, policyFields(stored))) {
    return { ok: false, errors: { form: CHANGED_SINCE_SHOWN_MESSAGE } };
  }
  // Only turning approvals on needs the plan: a shop that moved to a smaller
  // one can still change the minimum or turn them off.
  if (policy.required && !stored.required) {
    await requireCapabilityToStart(db, await getShopEntitlements({ admin, db }), "workflow.approvals");
  }
  await saveApprovalPolicy(db, actor, policy);
  return { ok: true };
};

export default function PurchaseOrderSettings() {
  const { included, shopCurrency, shown, required, minimum, minimumCurrency, timeZone, lastChange } =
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
          <s-paragraph>
            {errors.form ?? "Check the highlighted fields and save again."}
          </s-paragraph>
        </s-banner>
      )}
      {!included && (
        <s-banner tone="info" heading="Approvals are part of the Growth plan">
          <s-paragraph>
            Upgrade on the Billing page to ask for approval before purchase orders are sent.
            {required ? " You can still change the minimum or turn approvals off here." : ""}
          </s-paragraph>
        </s-banner>
      )}

      <Form method="post">
        <input type="hidden" name={SHOWN_FIELD} value={shown} />
        <s-section heading="Approvals">
          <s-stack direction="block" gap="base">
            <s-paragraph>
              When approvals are on, a purchase order cannot be sent or marked as ordered until a
              staff member who did not create or change it approves it.
            </s-paragraph>
            <s-unordered-list>
              <s-list-item>Any change to an approved draft needs approving again.</s-list-item>
              <s-list-item>
                After an order is sent or ordered, a change that raises a quantity, a cost, the
                exchange rate or the total, or adds a product, needs approval before anything more
                is received. Cancelling units does not.
              </s-list-item>
              <s-list-item>
                Any staff member who can open ProPo can change this setting. Each change is
                recorded with who made it.
              </s-list-item>
            </s-unordered-list>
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
                  : "Leave empty to ask for approval on every order. An order in another currency always needs approval, whatever its total."
              }
              min={0.01}
              step={0.01}
              value={minimum}
              error={errors.approvalMinimum}
            />
            {lastChange && (
              <s-text color="subdued">
                Last change: {formatMoment(lastChange.at, timeZone)} by {lastChange.by}.{" "}
                {lastChange.text}
              </s-text>
            )}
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
