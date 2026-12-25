/**
 * Subscription state from the Partner API's activeSubscription query, which
 * Shopify documents as the record for App Pricing
 * (https://shopify.dev/docs/api/partner/active-subscription).
 */
import type { SubscriptionRecord } from "./entitlements";
import {
  isRecord,
  PartnerApiError,
  partnerApiRequest,
  type PartnerApiConfig,
} from "./partner-api.server";
import type { SubscriptionSource } from "./subscription-source.server";

const SHOP_GID = /^gid:\/\/shopify\/Shop\/\d+$/;

const ACTIVE_SUBSCRIPTION_QUERY = `query StockyActiveSubscription($appId: ID!, $shopId: ID!) {
  activeSubscription(appId: $appId, shopId: $shopId) {
    shop {
      id
    }
    billingPeriod
    cancelAtEndOfCycle
    trialEndsAt
    currentBillingCycle {
      startTime
      endTime
    }
    items {
      handle
      description
      price {
        __typename
        currency
        ... on FlatRatePrice {
          amount
        }
      }
      discount {
        remainingDiscountCycles
      }
    }
    legacySubscriptionId
  }
}`;

interface PartnerSubscriptionItem {
  /** Nullable in Shopify's schema; an item without one cannot be the plan. */
  handle: string | null;
  description: string | null;
  price: { __typename: string; currency: string; amount?: string } | null;
  discount: unknown;
}

export interface PartnerActiveSubscription {
  shop: { id: string };
  billingPeriod: string;
  cancelAtEndOfCycle: boolean;
  trialEndsAt: string | null;
  /** `startTime` is null when Shopify sent none that can be compared. */
  currentBillingCycle: { startTime: string | null; endTime: string } | null;
  items: PartnerSubscriptionItem[];
  legacySubscriptionId: string | null;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

/** A time Shopify sends as an ISO string; anything else cannot be compared. */
function isTimestamp(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function parseItem(value: unknown): PartnerSubscriptionItem | null {
  if (!isRecord(value)) return null;
  if (value.handle !== null && typeof value.handle !== "string") return null;
  const price = value.price;
  return {
    handle: value.handle,
    description: stringOrNull(value.description),
    price:
      isRecord(price) &&
      typeof price.__typename === "string" &&
      typeof price.currency === "string"
        ? {
            __typename: price.__typename,
            currency: price.currency,
            ...(typeof price.amount === "string"
              ? { amount: price.amount }
              : {}),
          }
        : null,
    discount: value.discount ?? null,
  };
}

function parseActiveSubscription(
  value: unknown,
): PartnerActiveSubscription | null {
  if (!isRecord(value)) return null;
  const { shop, items, currentBillingCycle } = value;
  if (!isRecord(shop) || typeof shop.id !== "string") return null;
  if (!Array.isArray(items)) return null;
  const parsedItems = items.map(parseItem);
  if (parsedItems.some((item) => item === null)) return null;
  if (
    currentBillingCycle != null &&
    !(isRecord(currentBillingCycle) && isTimestamp(currentBillingCycle.endTime))
  ) {
    return null;
  }
  const { trialEndsAt } = value;
  if (trialEndsAt != null && !isTimestamp(trialEndsAt)) return null;
  // A scheduled cancellation must come with an end the gate can compare, or
  // the plan would count as active forever (R210-3). Such an answer is a
  // failed read, not a plan.
  if (
    value.cancelAtEndOfCycle === true &&
    currentBillingCycle == null &&
    trialEndsAt == null
  ) {
    return null;
  }
  return {
    shop: { id: shop.id },
    billingPeriod: stringOrNull(value.billingPeriod) ?? "",
    cancelAtEndOfCycle: value.cancelAtEndOfCycle === true,
    trialEndsAt: trialEndsAt ?? null,
    currentBillingCycle: isRecord(currentBillingCycle)
      ? {
          startTime: isTimestamp(currentBillingCycle.startTime)
            ? currentBillingCycle.startTime
            : null,
          endTime: currentBillingCycle.endTime as string,
        }
      : null,
    items: parsedItems as PartnerSubscriptionItem[],
    legacySubscriptionId: stringOrNull(value.legacySubscriptionId),
  };
}

/**
 * The Partner API returns a subscription only while its contract is active,
 * so the record's status is always ACTIVE. The plan is the flat-rate item
 * with a handle; its handle is matched against the plan catalog by the
 * entitlement logic.
 */
export function partnerSubscriptionRecord(
  subscription: PartnerActiveSubscription,
): SubscriptionRecord {
  const named = subscription.items.filter((candidate) => candidate.handle);
  const item =
    named.find((candidate) => candidate.price?.__typename === "FlatRatePrice") ??
    named[0] ??
    null;
  const price = item?.price ?? null;
  const interval = subscription.billingPeriod;

  return {
    id:
      subscription.legacySubscriptionId ??
      `${subscription.shop.id}/ActiveSubscription`,
    name: item?.description?.trim() || item?.handle || "",
    status: "ACTIVE",
    planHandle: item?.handle ?? null,
    createdAt: null,
    trialEndsAt: subscription.trialEndsAt,
    currentPeriodEnd: subscription.currentBillingCycle?.endTime ?? null,
    endsAtPeriodEnd: subscription.cancelAtEndOfCycle,
    billingInterval:
      interval === "EVERY_30_DAYS" || interval === "ANNUAL" ? interval : null,
    // A discounted subscription is not charged the list price, so the charge
    // is left unstated rather than shown wrong.
    price:
      price?.__typename === "FlatRatePrice" &&
      price.amount !== undefined &&
      !item?.discount
        ? { amount: price.amount, currencyCode: price.currency }
        : null,
  };
}

/**
 * The shop's subscription, or null when it has none. Throws `PartnerApiError`
 * for any answer that is not clearly one or the other, so a failed read is
 * never taken for "no subscription".
 */
export async function readActiveSubscription({
  config,
  shopGid,
  fetchImpl = fetch,
}: {
  config: PartnerApiConfig;
  shopGid: string;
  fetchImpl?: typeof fetch;
}): Promise<PartnerActiveSubscription | null> {
  if (!SHOP_GID.test(shopGid)) {
    throw new PartnerApiError(
      "malformed_response",
      "The shop id for the Partner API query is not a Shop GID",
    );
  }
  const data = await partnerApiRequest({
    config,
    query: ACTIVE_SUBSCRIPTION_QUERY,
    variables: { appId: config.appGid, shopId: shopGid },
    fetchImpl,
  });
  if (!("activeSubscription" in data)) {
    throw new PartnerApiError(
      "malformed_response",
      "Partner API response has no activeSubscription field",
    );
  }
  if (data.activeSubscription === null) return null;

  const subscription = parseActiveSubscription(data.activeSubscription);
  if (!subscription) {
    throw new PartnerApiError(
      "malformed_response",
      "Partner API returned a subscription in an unexpected shape",
    );
  }
  if (subscription.shop.id !== shopGid) {
    throw new PartnerApiError(
      "shop_mismatch",
      "Partner API returned a subscription for a different shop",
    );
  }
  return subscription;
}

export function partnerApiSubscriptionSource({
  config,
  resolveShopGid,
  fetchImpl = fetch,
}: {
  config: PartnerApiConfig;
  /** The shop to ask about, taken from the authenticated shop's own client. */
  resolveShopGid: () => Promise<string>;
  fetchImpl?: typeof fetch;
}): SubscriptionSource {
  return {
    kind: "partner_api",
    async listSubscriptions() {
      const subscription = await readActiveSubscription({
        config,
        shopGid: await resolveShopGid(),
        fetchImpl,
      });
      return subscription ? [partnerSubscriptionRecord(subscription)] : [];
    },
  };
}
