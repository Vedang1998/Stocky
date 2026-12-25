import {
  PLAN_ENDED_MESSAGE,
  PLAN_UNRECOGNIZED_MESSAGE,
} from "../billing/entitlements";

/**
 * Shown on a page whose records stay readable without an active plan while
 * its actions are refused on the server. `ended`: the stored plan was set to
 * end with its billing period and that end has passed (R172-1). The stored
 * copy cannot tell whether the merchant has since renewed, so the banner says
 * what is known, in the Plan card's words, and sends the shop to Billing,
 * which reads the plan again. `lapsed`: the shop had a plan and Shopify now
 * reports none; Home says so because the app opens there (owner decision
 * 2026-12-22). `unrecognized`: Shopify reports an active subscription that
 * matches no ProPo plan, which Billing explains. `finishing`: the sentence
 * that says what can still be done to a record already under way (owner
 * decision 5: a shop without a plan may finish what it started).
 * `exportable`: false for records the page has no export for, such as settings.
 */
export function PlanRequiredBanner({
  records,
  ended = false,
  lapsed = false,
  unrecognized = false,
  finishing,
  overLimit = null,
  exportable = true,
}: {
  records: string;
  exportable?: boolean;
  ended?: boolean;
  lapsed?: boolean;
  unrecognized?: boolean;
  finishing?: string;
  /** The over-limit reason from `readPlanAccess` (owner decision 4). */
  overLimit?: string | null;
}) {
  const readable = exportable ? "can still be viewed and exported" : "can still be viewed";
  if (overLimit) {
    return (
      <s-banner
        tone="warning"
        heading="This store is over its ProPo plan's limits"
      >
        <s-paragraph>
          {overLimit} {records} {readable}. {finishing}{" "}
          <s-link href="/app/billing">Open Billing</s-link>
        </s-paragraph>
      </s-banner>
    );
  }
  if (ended) {
    return (
      <s-banner tone="warning" heading="Your ProPo plan's end date has passed">
        <s-paragraph>
          {PLAN_ENDED_MESSAGE} {records} {readable}.
          Creating or changing them is unavailable until this shop has an active
          plan. {finishing} <s-link href="/app/billing">Open Billing</s-link>
        </s-paragraph>
      </s-banner>
    );
  }
  if (unrecognized) {
    return (
      <s-banner tone="warning" heading="Subscription not recognized">
        <s-paragraph>
          {PLAN_UNRECOGNIZED_MESSAGE} {records} can still be viewed and
          exported. Creating or changing them is unavailable until this shop has
          a current ProPo plan. {finishing}{" "}
          <s-link href="/app/billing">Open Billing</s-link>
        </s-paragraph>
      </s-banner>
    );
  }
  return (
    <s-banner
      tone="warning"
      heading={
        lapsed
          ? "Your ProPo plan has ended"
          : "An active ProPo plan is needed to make changes"
      }
    >
      <s-paragraph>
        {records} {readable}. Creating or changing them is
        unavailable until this shop has an active plan. {finishing}{" "}
        <s-link href="/app/billing">Choose a plan</s-link>
      </s-paragraph>
    </s-banner>
  );
}
