/**
 * app_subscriptions/update (security pass BIL-02, R-207): a subscription
 * cancelled while the app stays installed must stop unlocking plan features.
 * Before this webhook the stored plan was rewritten only when Billing or
 * Replenishment was opened, or at sign-in after an install.
 *
 * A cancellation that waits for the end of the billing cycle sends nothing
 * when it takes effect, so the stored plan keeps its end and the gate refuses
 * once it has passed (R172-1).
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
import {
  entitlementSnapshot,
  resolveEntitlements,
} from "../../billing/entitlements";
import { persistEntitlementSnapshot } from "../../billing/entitlements.server";
import { refreshPlanForSubscriptionWebhook } from "../../billing/subscription-webhook.server";
import type { AdminGraphQLClient } from "../../services/shopify-gql.server";
import { resolveAuthorityAfterVerifiedAuth } from "../../tenant/bootstrap.server";
import { createTenantDb } from "../../tenant/tenant-db.server";
import {
  adminThatFails,
  adminWithGrowth,
  adminWithNoSubscription,
  gateStatus,
} from "./plan-snapshot-fixtures";
import { resetControlPlanePrismaForTests } from "../control-plane-db.server";

const SHOP = "subscription-webhook-plan.myshopify.com";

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
    await prisma.shopSettings.deleteMany({
      where: { shop: { in: [SHOP, SHOP.toUpperCase()] } },
    });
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

  async function storedPlan() {
    return prisma.shopSettings.findUniqueOrThrow({
      where: { shop: SHOP },
      select: { subscriptionActive: true, subscriptionPlan: true },
    });
  }

  it("refuses changes once a delivery's read shows no subscription (cancelled now, declined or frozen)", async () => {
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

  it("throws when Shopify does not answer in time, and keeps the stored plan", async () => {
    const tenant = await shopOnGrowth();
    const never = new Promise<never>(() => {});
    const adminThatHangs = {
      graphql: () => never,
    } as unknown as AdminGraphQLClient;

    await expect(
      refreshPlanForSubscriptionWebhook({
        verifiedShop: SHOP,
        adminFor: () => never,
        timeoutMs: 20,
      }),
    ).rejects.toThrow("timed out after 20 ms");
    await expect(
      refreshPlanForSubscriptionWebhook({
        verifiedShop: SHOP,
        adminFor: async () => adminThatHangs,
        timeoutMs: 20,
      }),
    ).rejects.toThrow("timed out after 20 ms");

    expect(await storedPlan()).toEqual({
      subscriptionActive: true,
      subscriptionPlan: "growth",
    });
    expect(await gateStatus(tenant)).toBe(200);
  });

  it("refuses changes once a plan set to end has passed its end, until a read shows it renewing", async () => {
    const tenant = await shopOnGrowth();
    // A read that shows the cancellation scheduled stores its end (R180-3).
    const periodEnd = new Date(Date.now() + 60_000);
    const cancelling = resolveEntitlements([
      {
        id: "gid://shopify/AppSubscription/1001",
        name: "Growth",
        status: "ACTIVE",
        planHandle: "growth",
        createdAt: new Date(Date.now() - 86_400_000).toISOString(),
        trialEndsAt: null,
        currentPeriodEnd: periodEnd.toISOString(),
        endsAtPeriodEnd: true,
        billingInterval: "EVERY_30_DAYS",
        price: { amount: "79.0", currencyCode: "USD" },
      },
    ]);
    await persistEntitlementSnapshot(
      createTenantDb(tenant),
      entitlementSnapshot(cancelling),
    );
    expect(
      await prisma.shopSettings.findUniqueOrThrow({
        where: { shop: SHOP },
        select: { subscriptionActive: true, subscriptionEndsAt: true },
      }),
    ).toEqual({ subscriptionActive: true, subscriptionEndsAt: periodEnd });
    expect(await gateStatus(tenant)).toBe(200);

    await prisma.shopSettings.update({
      where: { shop: SHOP },
      data: { subscriptionEndsAt: new Date(Date.now() - 1_000) },
    });
    expect(await gateStatus(tenant)).toBe(403);

    await expect(
      refreshPlanForSubscriptionWebhook({
        verifiedShop: SHOP,
        adminFor: async () => adminWithGrowth(),
      }),
    ).resolves.toBe("refreshed");
    expect(
      await prisma.shopSettings.findUniqueOrThrow({
        where: { shop: SHOP },
        select: { subscriptionEndsAt: true },
      }),
    ).toEqual({ subscriptionEndsAt: null });
    expect(await gateStatus(tenant)).toBe(200);
  });

  it("reads a plan whose stored end has passed again at the gate, so a renewal goes through and a lapse stores no plan (R180-5)", async () => {
    const tenant = await shopOnGrowth();
    const endStored = async () =>
      prisma.shopSettings.update({
        where: { shop: SHOP },
        data: { subscriptionEndsAt: new Date(Date.now() - 1_000) },
      });
    const stored = () =>
      prisma.shopSettings.findUniqueOrThrow({
        where: { shop: SHOP },
        select: {
          subscriptionActive: true,
          subscriptionPlan: true,
          subscriptionEndsAt: true,
        },
      });

    await endStored();
    expect(await gateStatus(tenant, adminWithGrowth())).toBe(200);
    expect(await stored()).toEqual({
      subscriptionActive: true,
      subscriptionPlan: "growth",
      subscriptionEndsAt: null,
    });

    await endStored();
    expect(await gateStatus(tenant, adminWithNoSubscription())).toBe(403);
    expect(await stored()).toEqual({
      subscriptionActive: false,
      subscriptionPlan: null,
      subscriptionEndsAt: null,
    });
  });

  it("keeps a plan stored while the gate was reading an ended plan again, rather than its older read (R212-1)", async () => {
    const tenant = await shopOnGrowth();
    await prisma.shopSettings.update({
      where: { shop: SHOP },
      data: { subscriptionEndsAt: new Date(Date.now() - 1_000) },
    });
    vi.spyOn(console, "info").mockImplementation(() => {});
    // The gate's read answers "no plan" only after a webhook delivery has
    // stored the renewed plan, so its answer is older than the stored row.
    const staleRead = adminWithNoSubscription();
    const admin = {
      graphql: async (...args: Parameters<AdminGraphQLClient["graphql"]>) => {
        await prisma.shopSettings.update({
          where: { shop: SHOP },
          data: { subscriptionEndsAt: null },
        });
        return staleRead.graphql(...args);
      },
    } as unknown as AdminGraphQLClient;

    expect(await gateStatus(tenant, admin)).toBe(200);
    expect(
      await prisma.shopSettings.findUniqueOrThrow({
        where: { shop: SHOP },
        select: {
          subscriptionActive: true,
          subscriptionPlan: true,
          subscriptionEndsAt: true,
        },
      }),
    ).toEqual({
      subscriptionActive: true,
      subscriptionPlan: "growth",
      subscriptionEndsAt: null,
    });
  });

  it("stores a renewed plan on a settings row whose shop text is not normalised (R227-1)", async () => {
    const tenant = await shopOnGrowth();
    // A row the gate finds by ownership, with a raw-variant shop text.
    await prisma.shopSettings.update({
      where: { shop: SHOP },
      data: {
        shop: SHOP.toUpperCase(),
        subscriptionEndsAt: new Date(Date.now() - 1_000),
      },
    });

    expect(await gateStatus(tenant, adminWithGrowth())).toBe(200);
    expect(
      await prisma.shopSettings.findUniqueOrThrow({
        where: { shop: SHOP.toUpperCase() },
        select: {
          subscriptionActive: true,
          subscriptionPlan: true,
          subscriptionEndsAt: true,
        },
      }),
    ).toEqual({
      subscriptionActive: true,
      subscriptionPlan: "growth",
      subscriptionEndsAt: null,
    });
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
