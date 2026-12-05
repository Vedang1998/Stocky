/**
 * app_subscriptions/update (security pass BIL-02, R-207): a subscription
 * cancelled while the app stays installed must stop unlocking plan features.
 * Before this webhook the stored plan was rewritten only when Billing or
 * Replenishment was opened, or at sign-in after an install.
 *
 * Runs the webhook's refresh against the real database.
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { PrismaClient } from "@prisma/client";
import { requireActivePlanSnapshot } from "../../billing/entitlements.server";
import { refreshPlanForSubscriptionWebhook } from "../../billing/subscription-webhook.server";
import { resolveAuthorityAfterVerifiedAuth } from "../../tenant/bootstrap.server";
import { createTenantDb } from "../../tenant/tenant-db.server";
import type { AdminGraphQLClient } from "../../services/shopify-gql.server";
import { resetControlPlanePrismaForTests } from "../control-plane-db.server";

const SHOP = "subscription-webhook-plan.myshopify.com";

/** Shopify after the merchant cancelled: the installation lists no subscription. */
function adminWithNoSubscription(): AdminGraphQLClient {
  return {
    graphql: async () =>
      new Response(
        JSON.stringify({
          data: { currentAppInstallation: { activeSubscriptions: [] } },
        }),
      ),
  } as unknown as AdminGraphQLClient;
}

function adminThatFails(): AdminGraphQLClient {
  return {
    graphql: async () => {
      throw new Error("Shopify unavailable");
    },
  } as unknown as AdminGraphQLClient;
}

describe("app_subscriptions/update refreshes the stored plan", () => {
  let prisma: PrismaClient;

  beforeAll(async () => {
    process.env.STOCKY_ALLOW_CONTROL_PLANE_URL_FALLBACK = "1";
    await resetControlPlanePrismaForTests();
    prisma = new PrismaClient();
  });

  afterAll(async () => {
    await resetControlPlanePrismaForTests();
    await prisma.$disconnect();
  });

  beforeEach(async () => {
    await resetControlPlanePrismaForTests();
    vi.restoreAllMocks();
    await prisma.shopSettings.deleteMany({ where: { shop: SHOP } });
    await prisma.shop.deleteMany({ where: { myshopifyDomain: SHOP } });
  });

  /** Installed and on Growth, as the stored plan last said. */
  async function shopOnGrowth(processingEnabled = true) {
    const shop = await prisma.shop.create({
      data: {
        myshopifyDomain: SHOP,
        processingEnabled,
        processingDisabledReason: processingEnabled ? null : "UNINSTALLED",
      },
    });
    await prisma.shopSettings.create({
      data: {
        shop: SHOP,
        shopId: shop.id,
        subscriptionActive: true,
        subscriptionPlan: "growth",
      },
    });
    const { tenant } = await resolveAuthorityAfterVerifiedAuth({
      verifiedDomain: shop.myshopifyDomain,
      source: "verified_webhook",
      createIfMissing: false,
    });
    return tenant;
  }

  async function gateStatus(tenant: Parameters<typeof createTenantDb>[0]) {
    try {
      await requireActivePlanSnapshot(createTenantDb(tenant));
      return 200;
    } catch (error) {
      if (error instanceof Response) return error.status;
      throw error;
    }
  }

  async function storedPlan() {
    return prisma.shopSettings.findUniqueOrThrow({
      where: { shop: SHOP },
      select: { subscriptionActive: true, subscriptionPlan: true },
    });
  }

  it("refuses changes once a cancellation is delivered", async () => {
    const tenant = await shopOnGrowth();
    expect(await gateStatus(tenant)).toBe(200);
    const adminFor = vi.fn(async () => adminWithNoSubscription());

    await expect(
      refreshPlanForSubscriptionWebhook({
        verifiedShop: SHOP.toUpperCase(),
        adminFor,
      }),
    ).resolves.toBe("refreshed");

    expect(adminFor).toHaveBeenCalledWith(SHOP);
    expect(await storedPlan()).toEqual({
      subscriptionActive: false,
      subscriptionPlan: null,
    });
    expect(await gateStatus(tenant)).toBe(403);
  });

  it("throws when Shopify cannot be read, so the delivery is retried, and keeps the stored plan", async () => {
    const tenant = await shopOnGrowth();

    await expect(
      refreshPlanForSubscriptionWebhook({
        verifiedShop: SHOP,
        adminFor: async () => adminThatFails(),
      }),
    ).rejects.toThrow("Shopify unavailable");

    expect(await storedPlan()).toEqual({
      subscriptionActive: true,
      subscriptionPlan: "growth",
    });
    expect(await gateStatus(tenant)).toBe(200);
  });

  it("leaves an uninstalled shop alone and does not ask Shopify", async () => {
    await shopOnGrowth(false);
    const adminFor = vi.fn(async () => adminWithNoSubscription());

    await expect(
      refreshPlanForSubscriptionWebhook({ verifiedShop: SHOP, adminFor }),
    ).resolves.toBe("not_processing");

    expect(adminFor).not.toHaveBeenCalled();
    expect(await storedPlan()).toEqual({
      subscriptionActive: true,
      subscriptionPlan: "growth",
    });
  });

  it("ignores a shop that is not known here and creates nothing", async () => {
    const adminFor = vi.fn(async () => adminWithNoSubscription());

    await expect(
      refreshPlanForSubscriptionWebhook({ verifiedShop: SHOP, adminFor }),
    ).resolves.toBe("unknown_shop");

    expect(adminFor).not.toHaveBeenCalled();
    expect(
      await prisma.shop.findUnique({ where: { myshopifyDomain: SHOP } }),
    ).toBeNull();
  });
});
