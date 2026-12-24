/** What a merchant sees and can do on Billing's Cancel plan page. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TenantDb } from "../tenant/tenant-db.server";

const offers = vi.hoisted(() => ({ read: vi.fn() }));
vi.mock("../sync/control-plane-db.server", () => ({
  getControlPlanePrisma: () => ({ saveOffer: { findMany: offers.read } }),
}));
const partner = vi.hoisted(() => ({ cancel: vi.fn() }));
vi.mock("./partner-credits.server", () => ({
  cancelSubscriptionAtPeriodEnd: partner.cancel,
}));
const plan = vi.hoisted(() => ({ read: vi.fn() }));
vi.mock("./entitlements.server", () => ({
  getShopEntitlements: plan.read,
  describeFailure: (error: unknown) => String(error),
}));
vi.mock("./subscription-source.server", () => ({
  fetchShopGid: async () => "gid://shopify/Shop/5678",
}));
vi.mock("../tenant/require-admin-tenant.server", () => ({
  requireAdminTenant: async () => ({
    admin: {},
    tenant: { myshopifyDomain: "one.myshopify.com" },
    db: { authority: { shopId: "shop-1" } },
  }),
}));

import Billing, { loader as billingLoader } from "../routes/app.billing";
import CancelPlan, { action, loader } from "../routes/app.billing_.cancel";
import { renderRoute } from "../test-utils/render-route";
import { SAVE_OFFERS } from "./save-offer";
import { cancelPlan } from "./save-offer.server";

const config = {
  organizationId: "4242",
  accessToken: "prtapi_fixture_token_value",
  appGid: "gid://shopify/App/1234",
};
const context = {
  config,
  admin: { graphql: vi.fn() } as never,
  db: { authority: { shopId: "shop-1" } } as unknown as TenantDb,
};
const renewing = { state: "active", subscription: { endsAtPeriodEnd: false } };
const ending = { state: "active", subscription: { endsAtPeriodEnd: true } };

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  partner.cancel.mockReset();
  plan.read.mockReset();
  offers.read.mockReset();
});

describe("cancelPlan", () => {
  it("cancels and stores the plan as Shopify then reports it", async () => {
    partner.cancel.mockResolvedValue({ cancelled: true });
    plan.read.mockResolvedValue(ending);
    expect(await cancelPlan(context)).toBe("cancelled");
    expect(partner.cancel).toHaveBeenCalledOnce();
    expect(plan.read).toHaveBeenCalledOnce();
  });

  it("finds out what happened when Shopify's answer is lost", async () => {
    partner.cancel.mockRejectedValue(new Error("timed out"));
    plan.read.mockResolvedValue(ending);
    expect(await cancelPlan(context)).toBe("cancelled");
    plan.read.mockResolvedValue({ state: "no_subscription" });
    expect(await cancelPlan(context)).toBe("cancelled");
    plan.read.mockResolvedValue(renewing);
    expect(await cancelPlan(context)).toBe("failed");
  });

  it("keeps Shopify's yes when the plan cannot be read afterwards", async () => {
    partner.cancel.mockResolvedValue({ cancelled: true });
    plan.read.mockRejectedValue(new Error("Shopify unavailable"));
    expect(await cancelPlan(context)).toBe("cancelled");
  });

  it("does not claim a refused cancellation went through", async () => {
    partner.cancel.mockResolvedValue({ cancelled: false, reason: "no" });
    plan.read.mockResolvedValue(renewing);
    expect(await cancelPlan(context)).toBe("failed");
  });
});

describe("Cancel plan page", () => {
  const page = (data: object, answer?: object) =>
    renderRoute(
      CancelPlan,
      {
        plan: { ending: false, lastDay: "January 10, 2027" },
        offer: null,
        running: null,
        ...data,
      },
      answer,
    );

  it("shows the offer and the cancel button together", async () => {
    const html = await page({ offer: SAVE_OFFERS[0] });
    expect(html).toContain("Stay and get 50% back on 3 monthly bills");
    expect(html).toContain("Stay with 50% back");
    expect(html).toContain('value="cancel"');
    expect(html).toContain("You can use ProPo until January 10, 2027");
  });

  it("only cancels when there is nothing to offer", async () => {
    const html = await page({});
    expect(html).not.toContain('value="accept"');
    expect(html).toContain('value="cancel"');
  });

  it("says what a store with a running offer gives up", async () => {
    const html = await page({ running: { ...SAVE_OFFERS[1], creditsSent: 2 } });
    expect(html).toContain("2 of 3 credits sent.");
    expect(html).toContain("If you cancel, no more credits are sent.");
  });

  it("has nothing to press once the plan is cancelled", async () => {
    const html = await page(
      { plan: { ending: true, lastDay: "January 10, 2027" } },
      { notice: "Your plan is cancelled." },
    );
    expect(html).toContain("It will not renew.");
    expect(html).not.toContain("<form");
    expect(await page({ plan: null })).toContain("no active ProPo plan");
  });

  it("does not exist while the save offer is off", async () => {
    vi.stubEnv("FEATURE_SAVE_OFFER", "false");
    const args = {
      request: new Request("https://app.example.test/app/billing/cancel", {
        method: "POST",
        body: new URLSearchParams({ intent: "cancel" }),
      }),
      params: {},
      context: {},
    } as never;
    await expect(loader(args)).rejects.toMatchObject({ status: 404 });
    await expect(action(args)).rejects.toMatchObject({ status: 404 });
    expect(partner.cancel).not.toHaveBeenCalled();
  });
});

describe("Billing", () => {
  const billing = (cancellation: object | null) =>
    renderRoute(Billing, {
      current: { state: "unrecognized_plan", subscriptionName: "Old plan" },
      planSelectionAvailable: true,
      cancellation,
    });

  it("links to Cancel plan only when it can be cancelled here", async () => {
    expect(await billing(null)).not.toContain("Cancel plan");
    expect(await billing({ runningOffer: null })).toContain(
      'href="/app/billing/cancel"',
    );
  });

  it("still loads when the save offer cannot be read", async () => {
    vi.stubEnv("FEATURE_SAVE_OFFER", "true");
    vi.stubEnv("SHOPIFY_PARTNER_ORG_ID", config.organizationId);
    vi.stubEnv("SHOPIFY_PARTNER_API_ACCESS_TOKEN", config.accessToken);
    vi.stubEnv("SHOPIFY_APP_GID", config.appGid);
    plan.read.mockResolvedValue({
      state: "unrecognized_plan",
      subscription: { name: "Old plan", endsAtPeriodEnd: false },
    });
    const load = () =>
      billingLoader({
        request: new Request("https://app.example.test/app/billing"),
        params: {},
        context: {},
      } as never);

    offers.read.mockResolvedValue([]);
    expect(await load()).toMatchObject({
      cancellation: { runningOffer: null },
    });
    offers.read.mockRejectedValue(new Error("connection lost"));
    expect(await load()).toMatchObject({
      current: { state: "unrecognized_plan" },
      cancellation: null,
    });
  });

  it("shows how far a running offer is", async () => {
    expect(
      await billing({ runningOffer: { ...SAVE_OFFERS[0], creditsSent: 1 } }),
    ).toContain("You get 50% back on 3 monthly bills. 1 of 3 credits sent.");
  });
});
