/** Shopify and plan-gate fakes shared by the stored-plan regression tests. */
import { requireActivePlanSnapshot } from "../../billing/entitlements.server";
import type { AdminGraphQLClient } from "../../services/shopify-gql.server";
import { createTenantDb } from "../../tenant/tenant-db.server";

/** Shopify when the shop has no plan: the installation lists no subscription. */
export function adminWithNoSubscription(): AdminGraphQLClient {
  return {
    graphql: async () =>
      new Response(
        JSON.stringify({
          data: { currentAppInstallation: { activeSubscriptions: [] } },
        }),
      ),
  } as unknown as AdminGraphQLClient;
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
): Promise<number> {
  try {
    await requireActivePlanSnapshot(createTenantDb(tenant));
    return 200;
  } catch (error) {
    if (error instanceof Response) return error.status;
    throw error;
  }
}
