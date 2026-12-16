/** Shopify and plan-gate fakes shared by the stored-plan regression tests. */
import { requireActivePlanSnapshot } from "../../billing/entitlements.server";
import type { AdminGraphQLClient } from "../../services/shopify-gql.server";
import { createTenantDb } from "../../tenant/tenant-db.server";

/** Shopify when the shop has no plan: the installation lists no subscription. */
export function adminWithNoSubscription(): AdminGraphQLClient {
  return adminWithSubscriptions([]);
}

/** Shopify answering the plan query with these active subscriptions. */
function adminWithSubscriptions(
  activeSubscriptions: unknown[],
): AdminGraphQLClient {
  return {
    graphql: async () =>
      new Response(
        JSON.stringify({
          data: { currentAppInstallation: { activeSubscriptions } },
        }),
      ),
  } as unknown as AdminGraphQLClient;
}

/** Shopify when the shop is on Growth and the subscription renews. */
export function adminWithGrowth(): AdminGraphQLClient {
  const subscription = {
    id: "gid://shopify/AppSubscription/1001",
    name: "Growth",
    status: "ACTIVE",
    trialDays: 0,
    currentPeriodEnd: new Date(Date.now() + 20 * 86_400_000).toISOString(),
    createdAt: new Date(Date.now() - 10 * 86_400_000).toISOString(),
    lineItems: [
      {
        plan: {
          pricingDetails: {
            __typename: "AppRecurringPricing",
            interval: "EVERY_30_DAYS",
            planHandle: "growth",
            price: { amount: "79.0", currencyCode: "USD" },
            discount: null,
          },
        },
      },
    ],
  };
  return adminWithSubscriptions([subscription]);
}

export function adminThatFails(): AdminGraphQLClient {
  return {
    graphql: async () => {
      throw new Error("Shopify unavailable");
    },
  } as unknown as AdminGraphQLClient;
}

/** HTTP status the stored-plan gate gives the shop: 200, or the refusal's. */
export async function gateStatus(
  tenant: Parameters<typeof createTenantDb>[0],
  admin?: AdminGraphQLClient,
): Promise<number> {
  try {
    await requireActivePlanSnapshot(createTenantDb(tenant), admin);
    return 200;
  } catch (error) {
    if (error instanceof Response) return error.status;
    throw error;
  }
}
