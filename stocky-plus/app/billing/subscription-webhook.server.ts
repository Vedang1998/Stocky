/**
 * app_subscriptions/update: Shopify reports that one of the shop's app
 * subscriptions changed (approved, cancelled, declined, expired, frozen).
 *
 * Without it the stored plan is rewritten only when Billing or Replenishment
 * is opened, or at sign-in after an install, so a subscription cancelled while
 * the app stays installed kept unlocking plan features (security pass
 * BIL-02, R-207).
 *
 * A cancellation that waits for the end of the billing cycle: the delivery
 * comes when the merchant asks for it, and the read then still shows the
 * subscription active (cancelAtEndOfCycle). Shopify sends nothing when it
 * takes effect, so the read stores that end (ShopSettings.subscriptionEndsAt)
 * and the stored-plan gate refuses once it has passed (R172-1).
 *
 * The body is not trusted for the plan. Shopify signs the body but not the
 * shop header, and a shop can hold more than one subscription while it
 * changes plan, so deliveries for the old and new one can arrive in either
 * order. The plan is read again from the record Shopify keeps
 * (getShopEntitlements), which makes a delivery, a redelivery or a replay
 * under another shop's name do no more than refresh that shop's plan.
 */
import type { AdminGraphQLClient } from "../services/shopify-gql.server";
import {
  resolveAuthorityAfterVerifiedAuth,
  resolveCanonicalShopProcessingState,
} from "../tenant/bootstrap.server";
import { createTenantDb } from "../tenant/tenant-db.server";
import { readPlanWithTimeout } from "./entitlements.server";

/** Shopify waits five seconds for an answer; leave room to reply. */
export const SUBSCRIPTION_WEBHOOK_PLAN_READ_TIMEOUT_MS = 4_000;

export type SubscriptionWebhookOutcome =
  "refreshed" | "unknown_shop" | "not_processing";

/**
 * Re-reads the shop's plan from Shopify and stores it. Throws when the read
 * fails or is slow, so the route answers with an error and Shopify delivers
 * again later.
 *
 * A shop that is unknown here, or whose processing is off (uninstalled,
 * redacted or on hold), is left alone and the change is not kept. For an
 * uninstalled shop a reinstall reads the plan again at sign-in. Lifting an
 * operator hold reads nothing, so the stored plan stays as it was until
 * Billing or Replenishment is opened.
 */
export async function refreshPlanForSubscriptionWebhook({
  verifiedShop,
  adminFor,
  timeoutMs = SUBSCRIPTION_WEBHOOK_PLAN_READ_TIMEOUT_MS,
}: {
  verifiedShop: string;
  adminFor: (shopDomain: string) => Promise<AdminGraphQLClient>;
  timeoutMs?: number;
}): Promise<SubscriptionWebhookOutcome> {
  const state = await resolveCanonicalShopProcessingState(verifiedShop);
  if (!state) return "unknown_shop";
  if (!state.processingEnabled) return "not_processing";

  const { tenant } = await resolveAuthorityAfterVerifiedAuth({
    verifiedDomain: state.shop.myshopifyDomain,
    source: "verified_webhook",
    createIfMissing: false,
  });
  await readPlanWithTimeout({
    admin: adminFor(tenant.myshopifyDomain),
    db: createTenantDb(tenant),
    timeoutMs,
  });
  return "refreshed";
}
