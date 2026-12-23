/**
 * Billing marks each limit row: over the limit (new work is refused) or near
 * it (80% or more, the same rule as Home's warning).
 */
import { describe, expect, it } from "vitest";
import type { PlanUsage } from "./entitlements";
import Billing from "../routes/app.billing";
import { renderRoute } from "../test-utils/render-route";

function render(usage: PlanUsage): Promise<string> {
  return renderRoute(Billing, {
    current: {
      state: "active",
      planHandle: "essentials",
      terms: {
        charge: "$29 every 30 days",
        trialEndsOn: null,
        renewsOn: "January 1, 2027",
        endsOn: null,
      },
      usage,
    },
    planSelectionAvailable: true,
  });
}

describe("Billing limit badges", () => {
  it("marks a limit at 80% or more as near, and nothing else", async () => {
    const html = await render({
      locations: 1,
      activeVariants: 2_000,
    });

    expect(html.match(/Near limit/g)).toHaveLength(1);
    expect(html).not.toContain("Over limit");
    expect(html).toContain('<s-badge tone="warning">Near limit</s-badge>');
  });

  it("states no purchase order limit, and that POS is not part of Essentials", async () => {
    const html = await render({ locations: 1, activeVariants: 100 });

    expect(html).not.toMatch(/purchase orders?:|billing month/i);
    expect(html).toContain("ProPo in Shopify POS: Not included");
    expect(html.match(/ProPo in Shopify POS: Included/g)).toHaveLength(2);
  });

  it("shows only Over limit once a limit is exceeded", async () => {
    const html = await render({
      locations: 1,
      activeVariants: 2_501,
    });

    expect(html).toContain('<s-badge tone="critical">Over limit</s-badge>');
    expect(html).not.toContain("Near limit");
  });
});
