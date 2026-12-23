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
      monthlyPurchaseOrders: 10,
    });

    expect(html.match(/Near limit/g)).toHaveLength(1);
    expect(html).not.toContain("Over limit");
    expect(html).toContain('<s-badge tone="warning">Near limit</s-badge>');
  });

  it("marks the purchase order allowance a worksheet enforces (R267-1)", async () => {
    const html = await render({
      locations: 1,
      activeVariants: 100,
      monthlyPurchaseOrders: 49,
    });

    expect(html.match(/Near limit/g)).toHaveLength(1);
    expect(html).toContain("49 of 50 created this billing month");
  });

  it("says the purchase order allowance is reached at 50 of 50 (R294-1)", async () => {
    const html = await render({
      locations: 1,
      activeVariants: 100,
      monthlyPurchaseOrders: 50,
    });

    expect(html).toContain('<s-badge tone="warning">Limit reached</s-badge>');
    expect(html).not.toContain("Near limit");
    expect(html).not.toContain("Over limit");
  });

  it("shows only Over limit once a limit is exceeded", async () => {
    const html = await render({
      locations: 1,
      activeVariants: 2_501,
      monthlyPurchaseOrders: 0,
    });

    expect(html).toContain('<s-badge tone="critical">Over limit</s-badge>');
    expect(html).not.toContain("Near limit");
  });
});
