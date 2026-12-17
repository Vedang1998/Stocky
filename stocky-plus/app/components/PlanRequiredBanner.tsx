import { PLAN_ENDED_MESSAGE } from "../billing/entitlements";

/**
 * Shown on a page whose records stay readable without an active plan while
 * its actions are refused on the server. `ended`: the stored plan was set to
 * end with its billing period and that end has passed (R172-1). The stored
 * copy cannot tell whether the merchant has since renewed, so the banner says
 * what is known, in the Plan card's words, and sends the shop to Billing,
 * which reads the plan again.
 */
export function PlanRequiredBanner({
  records,
  ended = false,
  overLimit = null,
}: {
  records: string;
  ended?: boolean;
  /** The over-limit reason from `readPlanAccess` (owner decision 4). */
  overLimit?: string | null;
}) {
  if (overLimit) {
    return (
      <s-banner
        tone="warning"
        heading="This store is over its ProPo plan's limits"
      >
        <s-paragraph>
          {overLimit} {records} can still be viewed and exported.{" "}
          <s-link href="/app/billing">Open Billing</s-link>
        </s-paragraph>
      </s-banner>
    );
  }
  if (ended) {
    return (
      <s-banner tone="warning" heading="Your ProPo plan's end date has passed">
        <s-paragraph>
          {PLAN_ENDED_MESSAGE} {records} can still be viewed and exported.
          Creating or changing them is unavailable until this shop has an active
          plan. <s-link href="/app/billing">Open Billing</s-link>
        </s-paragraph>
      </s-banner>
    );
  }
  return (
    <s-banner
      tone="warning"
      heading="An active ProPo plan is needed to make changes"
    >
      <s-paragraph>
        {records} can still be viewed and exported. Creating or changing them is
        unavailable until this shop has an active plan.{" "}
        <s-link href="/app/billing">Choose a plan</s-link>
      </s-paragraph>
    </s-banner>
  );
}
