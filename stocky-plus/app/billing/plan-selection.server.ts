import type { AdminGraphQLClient } from "../services/shopify-gql.server";
import type { TenantDb } from "../tenant/tenant-db.server";
import { snapshotAllowsChanges, snapshotHasEnded } from "./entitlements";
import { describeFailure, readPlanWithTimeout } from "./entitlements.server";
import { buildPlanSelectionUrl } from "./plan-selection";
import { subscriptionSourceKind } from "./subscription-source.server";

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
 * After sending a shop to plan selection, the app opens for that shop for
 * this long even if Shopify still reports no plan, so an answer that lags
 * behind the merchant's choice cannot send them back again and again
 * (R219-1). The plan is still read and stored during the pause (R219-5).
 *
 * The pause is held in this server process's memory: with several processes
 * a shop can be redirected once per process within it, and a restart
 * forgets it. That is enough to stop an endless loop, which is its purpose.
 */
export const PLAN_REDIRECT_PAUSE_MS = 2 * 60_000;

const lastPlanRedirect = new Map<string, number>();

/** Test helper: forget which shops were sent to plan selection. */
export function forgetPlanRedirectsForTests(): void {
  lastPlanRedirect.clear();
}

/**
 * A browser loading the app's page, not a data request from the open app: a
 * request from the open app carries its session token. Only a page load can
 * leave the Shopify admin frame cleanly (R219-3).
 */
export function isAppPageLoad(request: Request): boolean {
  return !request.headers.has("authorization");
}

/**
 * Where to send a shop that opens the app and never had a plan: Shopify's plan
 * selection page (App Store requirement 1.2.2, owner decision 2026-12-11), or
 * null to show the app. A shop whose plan has ended is shown the app, where
 * Home says so, so it can still reach its records (owner decision 2026-12-22).
 *
 * The stored plan answers first, by the rule the change gate uses
 * (`snapshotAllowsChanges`). Otherwise the plan is read from Shopify: a plan
 * chosen a moment ago reaches the stored plan only through that read or the
 * `app_subscriptions/update` webhook, so without it a merchant coming back
 * from plan selection would be sent straight back, or told its plan has ended.
 * A stored plan whose end has passed is left to Home's own read
 * (`readPlanSnapshot`).
 *
 * The app is shown instead of redirecting when:
 * - the answer would come from the Admin API, which likely lists no App
 *   Pricing subscription (R-195), so "no plan" from it cannot be trusted;
 * - the plan selection URL cannot be built (checked before any read);
 * - the subscription matches no plan in the catalog (Billing explains it);
 * - the read fails or is slow;
 * - Shopify reports no plan, but one was stored for this shop before;
 * - Shopify reports no plan, but this shop was sent to plan selection in
 *   the last `PLAN_REDIRECT_PAUSE_MS`.
 */
export async function noPlanRedirectUrl({
  admin,
  db,
  env = process.env,
  now = Date.now(),
}: {
  admin: AdminGraphQLClient;
  db: TenantDb;
  env?: NodeJS.ProcessEnv;
  now?: number;
}): Promise<string | null> {
  const shop = db.authority.myshopifyDomain;
  const stored = await db.shopSettings.findUnique({
    where: { shop },
    select: {
      subscriptionActive: true,
      subscriptionEndsAt: true,
      hadPlan: true,
    },
  });
  const at = new Date(now);
  if (snapshotAllowsChanges(stored, at) || snapshotHasEnded(stored, at)) {
    return null;
  }

  const url = planSelectionUrl(shop, env);
  if (!url) return null;

  try {
    if (subscriptionSourceKind(env) === "admin_api") return null;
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
  if (stored?.hadPlan) return null;
  // The pause stops only the redirect: the read above still runs, so a plan
  // chosen a moment ago is stored when the merchant returns (R219-5).
  const last = lastPlanRedirect.get(shop);
  if (last !== undefined && now - last < PLAN_REDIRECT_PAUSE_MS) return null;
  lastPlanRedirect.set(shop, now);
  return url;
}
