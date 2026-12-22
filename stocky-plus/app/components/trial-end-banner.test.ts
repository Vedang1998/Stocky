import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { TrialEndBanner } from "./TrialEndBanner";

const render = (notice: Parameters<typeof TrialEndBanner>[0]["notice"]) =>
  renderToStaticMarkup(createElement(TrialEndBanner, { notice }));

describe("TrialEndBanner", () => {
  it("renders nothing without a notice", () => {
    expect(render(null)).toBe("");
  });

  it("says how many days are left, what was done, and links to Billing", () => {
    const html = render({
      daysLeft: 3,
      activitySummary: "2 orders placed and 1 delivery received",
    });
    expect(html).toContain('heading="Your free trial ends in 3 days"');
    expect(html).toContain(
      "Over the last 30 days you had 2 orders placed and 1 delivery received.",
    );
    expect(html).toContain('href="/app/billing"');
  });

  it("says the trial ends within a day on the last day", () => {
    expect(render({ daysLeft: 1, activitySummary: null })).toContain(
      "Your free trial ends within a day",
    );
  });

  it("leaves out the activity sentence when the shop did nothing", () => {
    const html = render({ daysLeft: 2, activitySummary: null });
    expect(html).not.toContain("Over the last 30 days");
    expect(html).toContain("Open Billing");
  });
});
