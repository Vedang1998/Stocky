/**
 * Shown on a page whose records stay readable without an active plan while
 * its actions are refused on the server. `ended`: the stored plan was set to
 * end with its billing period and that end has passed (R172-1), so the shop
 * is sent to Billing to check the plan rather than to choose one.
 */
export function PlanRequiredBanner({
  records,
  ended = false,
}: {
  records: string;
  ended?: boolean;
}) {
  if (ended) {
    return (
      <s-banner tone="warning" heading="Your ProPo plan has ended">
        <s-paragraph>
          It was set to end with its billing period, which has passed. {records}{" "}
          can still be viewed and exported. Creating or changing them is
          unavailable until Billing shows an active plan.{" "}
          <s-link href="/app/billing">Open Billing</s-link>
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
