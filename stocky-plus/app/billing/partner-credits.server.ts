/**
 * App credits and plan cancellation through the Partner API. Both need the
 * "View financials" permission on the Partner API client.
 *
 * - https://shopify.dev/docs/api/partner/2026-07/mutations/appCreditCreate
 * - https://shopify.dev/docs/api/partner/2026-07/app-subscription-cancel
 * - https://shopify.dev/docs/api/partner/2026-07/historical-events
 */
import {
  isRecord,
  PartnerApiError,
  partnerApiRequest,
  type PartnerApiConfig,
} from "./partner-api.server";

export interface Money {
  amount: string;
  currencyCode: string;
}

function numericId(gid: string): string {
  return gid.slice(gid.lastIndexOf("/") + 1);
}

function userErrorSummary(payload: Record<string, unknown>): string | null {
  const errors = payload.userErrors;
  if (!Array.isArray(errors) || errors.length === 0) return null;
  return errors
    .map((error) =>
      isRecord(error) && typeof error.message === "string"
        ? error.message
        : "error without a message",
    )
    .join("; ")
    .slice(0, 300);
}

function malformed(what: string): PartnerApiError {
  return new PartnerApiError(
    "malformed_response",
    `Partner API returned ${what} in an unexpected shape`,
  );
}

const CREATE_CREDIT = `mutation ProPoAppCreditCreate($appId: ID!, $shopId: ID!, $amount: MoneyInput!, $description: String!, $test: Boolean!) {
  appCreditCreate(appId: $appId, shopId: $shopId, amount: $amount, description: $description, test: $test) {
    appCredit {
      id
    }
    userErrors {
      field
      message
    }
  }
}`;

export type CreateCreditResult =
  | { created: true }
  /** Shopify answered that it created no credit. */
  | { created: false; reason: string };

/**
 * Asks Shopify for one credit. There is no idempotency key: after a throw it
 * is not known whether the credit exists, unless the error is `notRun`.
 */
export async function createAppCredit({
  config,
  shopifyShopId,
  amount,
  description,
  test,
  fetchImpl = fetch,
}: {
  config: PartnerApiConfig;
  shopifyShopId: string;
  amount: Money;
  description: string;
  test: boolean;
  fetchImpl?: typeof fetch;
}): Promise<CreateCreditResult> {
  const data = await partnerApiRequest({
    config,
    query: CREATE_CREDIT,
    variables: {
      appId: `gid://partners/App/${numericId(config.appGid)}`,
      shopId: `gid://partners/Shop/${shopifyShopId}`,
      amount,
      description,
      test,
    },
    fetchImpl,
  });
  const payload = data.appCreditCreate;
  if (!isRecord(payload)) throw malformed("the app credit");
  if (isRecord(payload.appCredit)) return { created: true };
  const reason = userErrorSummary(payload);
  if (reason) return { created: false, reason };
  throw malformed("the app credit");
}

const CREDIT_EVENTS = `query ProPoCreditEvents($filter: EventFilterInput!) {
  events(filter: $filter, orderBy: OCCURRED_AT_DESC, first: 100) {
    edges {
      node {
        eventType
        ... on Credit {
          description
          money {
            amount
            currencyCode
          }
        }
      }
    }
  }
}`;

export type CreditEventType =
  "CREDIT_PENDING" | "CREDIT_APPLIED" | "CREDIT_FAILED";

export interface CreditEvent {
  type: CreditEventType;
  description: string | null;
  money: Money;
}

const DECIMAL = /^-?\d+(\.\d+)?$/;

function parseCreditEvent(edge: unknown): CreditEvent | null {
  const node = isRecord(edge) ? edge.node : null;
  if (!isRecord(node) || !isRecord(node.money)) return null;
  const { eventType, description, money } = node;
  if (
    eventType !== "CREDIT_PENDING" &&
    eventType !== "CREDIT_APPLIED" &&
    eventType !== "CREDIT_FAILED"
  ) {
    return null;
  }
  const amount = String(money.amount);
  if (typeof money.currencyCode !== "string" || !DECIMAL.test(amount)) {
    return null;
  }
  return {
    type: eventType,
    description: typeof description === "string" ? description : null,
    money: { amount, currencyCode: money.currencyCode },
  };
}

/** What Shopify recorded about this app's credits to one shop since a time. */
export async function listCreditEvents({
  config,
  shopifyShopId,
  since,
  fetchImpl = fetch,
}: {
  config: PartnerApiConfig;
  shopifyShopId: string;
  since: Date;
  fetchImpl?: typeof fetch;
}): Promise<CreditEvent[]> {
  const data = await partnerApiRequest({
    config,
    query: CREDIT_EVENTS,
    variables: {
      filter: {
        subjectId: config.appGid,
        shopId: `gid://shopify/Shop/${shopifyShopId}`,
        eventTypes: ["CREDIT_PENDING", "CREDIT_APPLIED", "CREDIT_FAILED"],
        occurredAtMin: since.toISOString(),
      },
    },
    fetchImpl,
  });
  const edges = isRecord(data.events) ? data.events.edges : null;
  if (!Array.isArray(edges)) throw malformed("the credit events");
  const events = edges.map(parseCreditEvent);
  // An event that cannot be read may be the credit that is being looked for,
  // so the list must not pass for a complete one without it.
  if (events.includes(null)) throw malformed("a credit event");
  return events as CreditEvent[];
}

const CANCEL_SUBSCRIPTION = `mutation ProPoAppSubscriptionCancel($appId: ID!, $shopId: ID!) {
  appSubscriptionCancel(appId: $appId, shopId: $shopId, prorate: false, skipFinalUsageCharge: false, deferCancellation: true) {
    appSubscription {
      cancelAtEndOfCycle
      cancelledAt
    }
    userErrors {
      field
      message
    }
  }
}`;

export type CancelSubscriptionResult =
  { cancelled: true } | { cancelled: false; reason: string };

/** Cancels the shop's plan at the end of the period it has paid for. */
export async function cancelSubscriptionAtPeriodEnd({
  config,
  shopGid,
  fetchImpl = fetch,
}: {
  config: PartnerApiConfig;
  shopGid: string;
  fetchImpl?: typeof fetch;
}): Promise<CancelSubscriptionResult> {
  const data = await partnerApiRequest({
    config,
    query: CANCEL_SUBSCRIPTION,
    variables: { appId: config.appGid, shopId: shopGid },
    fetchImpl,
  });
  const payload = data.appSubscriptionCancel;
  if (!isRecord(payload)) throw malformed("the cancellation");
  const reason = userErrorSummary(payload);
  if (reason) return { cancelled: false, reason };
  const subscription = payload.appSubscription;
  if (
    isRecord(subscription) &&
    (subscription.cancelAtEndOfCycle === true ||
      typeof subscription.cancelledAt === "string")
  ) {
    return { cancelled: true };
  }
  throw malformed("the cancellation");
}
