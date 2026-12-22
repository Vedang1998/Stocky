import type { TrialEndNotice } from "../lib/trial-end-notice";

/**
 * Home reminder in the last days of the free trial: when it ends and what the
 * shop has done so far. In the app only; it sends the merchant to Billing.
 */
export function TrialEndBanner({ notice }: { notice: TrialEndNotice | null }) {
  if (!notice) return null;
  const when =
    notice.daysLeft <= 1
      ? "ends within a day"
      : `ends in ${notice.daysLeft} days`;
  return (
    <s-banner tone="info" heading={`Your free trial ${when}`}>
      <s-paragraph>
        {notice.activitySummary
          ? `Over the last 30 days you had ${notice.activitySummary}. `
          : null}
        <s-link href="/app/billing">Open Billing</s-link> to review your plan.
      </s-paragraph>
    </s-banner>
  );
}
