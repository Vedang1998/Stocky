import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ActionFunctionArgs } from "react-router";

const { authenticateWebhook, unauthenticatedAdmin, refresh } = vi.hoisted(
  () => ({
    authenticateWebhook: vi.fn(),
    unauthenticatedAdmin: vi.fn(),
    refresh: vi.fn(),
  }),
);

vi.mock("../shopify.server", () => ({
  authenticate: { webhook: authenticateWebhook },
  unauthenticated: { admin: unauthenticatedAdmin },
}));
vi.mock("./subscription-webhook.server", () => ({
  refreshPlanForSubscriptionWebhook: refresh,
}));

import { action } from "../routes/webhooks.app_subscriptions.update";

function args(): ActionFunctionArgs {
  return {
    request: new Request(
      "https://app.example/webhooks/app_subscriptions/update",
      { method: "POST" },
    ),
    params: {},
    context: {},
  } as ActionFunctionArgs;
}

describe("app_subscriptions/update webhook route", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    // The route reads only the verified shop and topic, never the body.
    authenticateWebhook.mockReset().mockResolvedValue({
      topic: "APP_SUBSCRIPTIONS_UPDATE",
      shop: "shop-a.myshopify.com",
    });
    unauthenticatedAdmin.mockReset();
    refresh.mockReset();
  });

  it("refreshes the verified shop's plan with its offline Admin client and answers 200", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const admin = { graphql: vi.fn() };
    unauthenticatedAdmin.mockResolvedValue({ admin });
    refresh.mockImplementation(async ({ adminFor }) => {
      expect(await adminFor("shop-a.myshopify.com")).toBe(admin);
      return "refreshed";
    });

    const response = await action(args());

    expect(response.status).toBe(200);
    expect(refresh).toHaveBeenCalledWith(
      expect.objectContaining({ verifiedShop: "shop-a.myshopify.com" }),
    );
    // Shopify waits only a few seconds for this answer (#371).
    expect(unauthenticatedAdmin).toHaveBeenCalledWith("shop-a.myshopify.com", {
      whileRequestWaits: true,
    });
  });

  it("answers 500 when the plan cannot be read, so Shopify delivers again", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    refresh.mockRejectedValue(new Response(null, { status: 503 }));

    const response = await action(args());

    expect(response.status).toBe(500);
    expect(logged.mock.calls[0].join(" ")).toContain("HTTP 503");
  });

  it("does not catch a failed signature check", async () => {
    authenticateWebhook.mockRejectedValue(new Response(null, { status: 401 }));

    await expect(action(args())).rejects.toMatchObject({ status: 401 });
    expect(refresh).not.toHaveBeenCalled();
  });
});
