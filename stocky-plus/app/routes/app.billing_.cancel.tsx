import type {
  ActionFunctionArgs,
  HeadersFunction,
  LoaderFunctionArgs,
} from "react-router";
import {
  Form,
  useActionData,
  useLoaderData,
  useNavigation,
} from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { getShopEntitlements } from "../billing/entitlements.server";
import { describeBillingTerms } from "../billing/plan-display";
import {
  saveOfferHeadline,
  saveOfferProgress,
  type SaveOfferTerms,
} from "../billing/save-offer";
import {
  acceptSaveOffer,
  cancelPlan,
  readSaveOfferState,
  saveOfferConfig,
} from "../billing/save-offer.server";
import { ActionFeedback } from "../components/ActionFeedback";
import { readShopTimeZone } from "../services/inventory-writes/shop-clock.server";
import { requireAdminTenant } from "../tenant/require-admin-tenant.server";

const notFound = () => new Response("Not found", { status: 404 });

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin, tenant, db } = await requireAdminTenant({ request });
  if (!saveOfferConfig()) throw notFound();

  const entitlements = await getShopEntitlements({ admin, db });
  if (entitlements.state === "no_subscription") {
    return { plan: null, offer: null, running: null };
  }
  const [timeZone, { next, running }] = await Promise.all([
    readShopTimeZone(tenant),
    readSaveOfferState(tenant.myshopifyDomain, entitlements),
  ]);
  const { subscription } = entitlements;
  const { trialEndsOn, renewsOn, endsOn } = describeBillingTerms(
    subscription,
    timeZone ?? "UTC",
    new Date(),
  );
  return {
    plan: {
      ending: subscription.endsAtPeriodEnd,
      lastDay: trialEndsOn ?? renewsOn ?? endsOn,
    },
    offer: next,
    running,
  };
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { admin, db } = await requireAdminTenant({ request });
  const config = saveOfferConfig();
  if (!config) throw notFound();

  const intent = (await request.formData()).get("intent");
  if (intent === "accept") {
    return (await acceptSaveOffer({ admin, db })) === "accepted"
      ? { notice: "You're staying. Your credits follow your next bills." }
      : { error: "This offer is no longer available for your plan." };
  }
  if (intent === "cancel") {
    return (await cancelPlan({ config, admin, db })) === "cancelled"
      ? { notice: "Your plan is cancelled." }
      : {
          error:
            "Shopify did not confirm the cancellation. Check your plan again in a few minutes, and cancel once more if it still renews, or write to ProPo support.",
        };
  }
  return { error: "That action is not available." };
};

function OfferSection({
  offer,
  submitting,
}: {
  offer: SaveOfferTerms;
  submitting: boolean;
}) {
  return (
    <s-section heading={`Stay and get ${saveOfferHeadline(offer)}`}>
      <s-stack direction="block" gap="base">
        <s-paragraph>
          Your plan and price stay the same. After each of your next{" "}
          {offer.billCount} monthly bills, ProPo sends {offer.percentOff}% of it
          back as an app credit, which Shopify uses towards your later app
          charges. The credits come on their own. They stop if you cancel or
          move to yearly billing.
        </s-paragraph>
        <Form method="post">
          <input type="hidden" name="intent" value="accept" />
          <s-button type="submit" {...(submitting ? { disabled: true } : {})}>
            Stay with {offer.percentOff}% back
          </s-button>
        </Form>
      </s-stack>
    </s-section>
  );
}

export default function CancelPlan() {
  const { plan, offer, running } = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();
  const submitting = useNavigation().state === "submitting";
  const until = plan?.lastDay ? `until ${plan.lastDay}` : "until it ends";

  return (
    <s-page heading="Cancel your plan">
      <s-link slot="breadcrumb-actions" href="/app/billing">
        Plans & Billing
      </s-link>
      <ActionFeedback
        data={actionData}
        errorHeading="That did not go through"
      />

      {(!plan || plan.ending) && (
        <s-section heading="Your plan is cancelled">
          <s-paragraph>
            {plan
              ? `You can use ProPo ${until}. It will not renew.`
              : "This store has no active ProPo plan."}{" "}
            Your records stay readable, and you can choose a plan again at any
            time in Plans & Billing.
          </s-paragraph>
        </s-section>
      )}

      {plan && !plan.ending && (
        <>
          {offer && <OfferSection offer={offer} submitting={submitting} />}
          <s-section heading="Cancel plan">
            <s-stack direction="block" gap="base">
              <s-paragraph>
                You can use ProPo {until}, and your plan will not renew. After
                that your records stay readable, but you need a plan to make
                changes.
              </s-paragraph>
              {running && (
                <s-paragraph>
                  {saveOfferProgress(running)} If you cancel, no more credits
                  are sent.
                </s-paragraph>
              )}
              <Form method="post">
                <input type="hidden" name="intent" value="cancel" />
                <s-button
                  type="submit"
                  tone="critical"
                  {...(submitting ? { disabled: true } : {})}
                >
                  Cancel plan
                </s-button>
              </Form>
            </s-stack>
          </s-section>
        </>
      )}
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
