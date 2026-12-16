import type { AdminGraphQLClient } from "../services/shopify-gql.server";
import type { TenantDb } from "../tenant/tenant-db.server";
import { describeFailure, readPlanWithTimeout } from "./entitlements.server";
import { buildPlanSelectionUrl } from "./plan-selection";

/**
 * Shopify's hosted plan selection page for this shop. Returns null, after
 * logging the configuration error, when the URL cannot be built.
 */
export function planSelectionUrl(
  shopDomain: string,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const appHandle = env.SHOPIFY_APP_HANDLE;
  if (!appHandle) {
    console.error(
      "[billing] SHOPIFY_APP_HANDLE is not set; merchants cannot reach plan selection",
    );
    return null;
  }
  const result = buildPlanSelectionUrl(shopDomain, appHandle);
  if (!result.ok) {
    console.error(
      `[billing] Cannot build the plan selection URL: ${result.reason}`,
    );
    return null;
  }
  return result.url;
}

/** A slow Shopify must not hold the app's first page for long. */
export const NO_PLAN_READ_TIMEOUT_MS = 5_000;

/**
 * Where to send a shop that opens the app without a plan: Shopify's plan
 * selection page (App Store requirement 1.2.2, owner decision 2026-12-11), or
 * null to show the app.
 *
 * A stored active plan answers at once. A shop stored without one is read
 * from Shopify first: a plan chosen a moment ago reaches the stored plan only
 * through that read or the `app_subscriptions/update` webhook, so without it
 * a merchant coming back from plan selection would be sent straight back.
 * A subscription that matches no plan in the catalog is not sent away; Billing
 * explains it. A failed or slow read shows the app rather than redirecting on
 * a guess.
 */
export async function noPlanRedirectUrl({
  admin,
  db,
  env = process.env,
}: {
  admin: AdminGraphQLClient;
  db: TenantDb;
  env?: NodeJS.ProcessEnv;
}): Promise<string | null> {
  const shop = db.authority.myshopifyDomain;
  const stored = await db.shopSettings.findUnique({
    where: { shop },
    select: { subscriptionActive: true },
  });
  if (stored?.subscriptionActive) return null;

  try {
    const entitlements = await readPlanWithTimeout({
      admin,
      db,
      timeoutMs: NO_PLAN_READ_TIMEOUT_MS,
    });
    if (entitlements.state !== "no_subscription") return null;
  } catch (error) {
    console.error(
      "[billing] reading the plan before plan selection failed:",
      describeFailure(error),
      { shopId: db.authority.shopId },
    );
    return null;
  }
  return planSelectionUrl(shop, env);
}
