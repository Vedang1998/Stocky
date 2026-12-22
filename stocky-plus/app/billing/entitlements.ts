/**
 * Pure entitlement logic: subscription selection, plan mapping, capability
 * lookup and limit evaluation. I/O lives in entitlements.server.ts.
 */
import {
  PLAN_CATALOG_VERSION,
  findSelfServePlan,
  type CapabilityKey,
  type LimitKey,
  type SelfServePlan,
} from "./plans";

const DAY_MS = 24 * 60 * 60 * 1000;
const THIRTY_DAY_PERIOD_MS = 30 * DAY_MS;

/**
 * Source-independent view of one Shopify app subscription. `status` is kept
 * as the raw string so an unexpected value can never be treated as active.
 */
export interface SubscriptionRecord {
  id: string;
  name: string;
  status: string;
  /** App Pricing plan handle from the recurring item, when present. */
  planHandle: string | null;
  /** ISO-8601; null when the source does not report it. */
  createdAt: string | null;
  /** ISO-8601 end of the free trial; null when there is no trial. */
  trialEndsAt: string | null;
  /** ISO-8601; null during a trial or when the subscription isn't active. */
  currentPeriodEnd: string | null;
  /** True when the subscription stops at currentPeriodEnd instead of renewing. */
  endsAtPeriodEnd: boolean;
  billingInterval: "EVERY_30_DAYS" | "ANNUAL" | null;
  /** Amount charged each interval; null when it cannot be stated exactly. */
  price: { amount: string; currencyCode: string } | null;
}

export type ShopEntitlements =
  | {
      state: "active";
      catalogVersion: string;
      plan: SelfServePlan;
      subscription: SubscriptionRecord;
    }
  | {
      /** An ACTIVE subscription exists but matches no self-serve plan. */
      state: "unrecognized_plan";
      catalogVersion: string;
      subscription: SubscriptionRecord;
    }
  | { state: "no_subscription"; catalogVersion: string };

export interface EntitlementSnapshot {
  subscriptionActive: boolean;
  subscriptionPlan: string | null;
  /**
   * When the active subscription will not renew, the end of its billing
   * period (security review R172-1, R-207): Shopify sends no webhook when a
   * cancellation at the end of the cycle takes effect. Null otherwise.
   */
  subscriptionEndsAt: Date | null;
  /**
   * When the active subscription's free trial ends, while it is still
   * running at the time of the read. Null once it has ended, or with no plan
   * or no trial. A stored value can pass between reads: compare it to now.
   */
  trialEndsAt: Date | null;
}

function timestamp(iso: string | null): number {
  if (!iso) return Number.NEGATIVE_INFINITY;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? Number.NEGATIVE_INFINITY : ms;
}

/**
 * Shopify keeps at most one ACTIVE recurring subscription per app install,
 * but a plan change can briefly report two. The newest ACTIVE one wins; ties
 * break on id so the choice never depends on response order.
 *
 * A subscription still reported ACTIVE after the end it was set to stop at
 * is not counted (R207-4): the merchant paid up to that end, and the stored
 * snapshot already refuses changes past it, so Billing must not show it as
 * the current plan.
 */
export function selectActiveSubscription(
  subscriptions: readonly SubscriptionRecord[],
  now: Date = new Date(),
): SubscriptionRecord | null {
  const active = subscriptions.filter(
    (s) => s.status === "ACTIVE" && !hasPassedScheduledEnd(s, now),
  );
  if (active.length === 0) return null;
  return active.reduce((best, candidate) => {
    const diff = timestamp(candidate.createdAt) - timestamp(best.createdAt);
    if (diff !== 0) return diff > 0 ? candidate : best;
    return candidate.id > best.id ? candidate : best;
  });
}

/**
 * The plan handle decides. The subscription name is consulted only when
 * Shopify reports no handle, so a handle that matches no plan is never
 * rescued by a display name.
 */
export function planForSubscription(
  subscription: SubscriptionRecord,
): SelfServePlan | null {
  return findSelfServePlan(
    subscription.planHandle !== null
      ? subscription.planHandle
      : subscription.name,
  );
}

export function resolveEntitlements(
  subscriptions: readonly SubscriptionRecord[],
  now: Date = new Date(),
): ShopEntitlements {
  const catalogVersion = PLAN_CATALOG_VERSION;
  const subscription = selectActiveSubscription(subscriptions, now);
  if (!subscription) return { state: "no_subscription", catalogVersion };

  const plan = planForSubscription(subscription);
  if (!plan) {
    return { state: "unrecognized_plan", catalogVersion, subscription };
  }
  return { state: "active", catalogVersion, plan, subscription };
}

export function hasCapability(
  entitlements: ShopEntitlements,
  capability: CapabilityKey,
): boolean {
  return (
    entitlements.state === "active" &&
    entitlements.plan.capabilities.includes(capability)
  );
}

export function entitlementSnapshot(
  entitlements: ShopEntitlements,
  now: Date = new Date(),
): EntitlementSnapshot {
  return entitlements.state === "active"
    ? {
        subscriptionActive: true,
        subscriptionPlan: entitlements.plan.handle,
        subscriptionEndsAt: scheduledEnd(entitlements.subscription),
        trialEndsAt: trialEndsAt(entitlements.subscription, now),
      }
    : { ...NO_PLAN_SNAPSHOT };
}

export const NO_PLAN_SNAPSHOT: Readonly<EntitlementSnapshot> = {
  subscriptionActive: false,
  subscriptionPlan: null,
  subscriptionEndsAt: null,
  trialEndsAt: null,
};

/** Shown when the stored plan was set to end and that end has passed. */
export const PLAN_ENDED_MESSAGE =
  "Your ProPo plan was set to end with its billing period, which has passed. Open Billing to check your plan.";

/** An enforced plan limit the shop is over (owner decision 4). */
export interface PlanLimitBreach {
  limit: "locations" | "activeVariants";
  used: number;
  allowed: number;
}

const LIMIT_WORDS: Record<
  PlanLimitBreach["limit"],
  { one: string; many: string; fix: string }
> = {
  locations: {
    one: "active location",
    many: "active locations",
    fix: "deactivate a location",
  },
  activeVariants: {
    one: "active variant",
    many: "active variants",
    fix: "archive products",
  },
};

const counted = new Intl.NumberFormat("en-US");

function amount(n: number, limit: PlanLimitBreach["limit"]): string {
  const words = LIMIT_WORDS[limit];
  return `${counted.format(n)} ${n === 1 ? words.one : words.many}`;
}

/**
 * Why new work is refused for a shop over its plan's limits, in the words
 * the gate's 403 and the page banner both use. It stays within the 200
 * characters the error page shows (lib/route-error.ts, R228-5).
 */
export function planLimitMessage(
  planName: string,
  breaches: readonly PlanLimitBreach[],
): string {
  const over = breaches
    .map(
      (breach) =>
        `${amount(breach.used, breach.limit)} (${counted.format(breach.allowed)} included)`,
    )
    .join(", ");
  return `Over the ${planName} plan: ${over}. To start new work, change the plan in Billing, or ${limitFix(breaches)}.`;
}

function limitFix(limits: readonly PlanLimitBreach[]): string {
  return limits.length === 1
    ? `${LIMIT_WORDS[limits[0].limit].fix} in Shopify`
    : "reduce both in Shopify";
}

/** Share of a limit at which Home warns before the limit blocks new work. */
const PLAN_LIMIT_WARNING_SHARE = 0.8;

/**
 * Within its limit but at or past the warning share of it. A limit of one,
 * such as Essentials' single location, is not warned about: using it is the
 * plan's normal state.
 */
export function isNearingLimit(
  usage: Pick<PlanLimitBreach, "used" | "allowed">,
): boolean {
  return (
    usage.allowed > 1 &&
    usage.used <= usage.allowed &&
    usage.used >= Math.ceil(usage.allowed * PLAN_LIMIT_WARNING_SHARE)
  );
}

/**
 * The warning for a shop close to its plan's limits, before the block in
 * `planLimitMessage` applies.
 */
export function planLimitWarningMessage(
  planName: string,
  nearing: readonly PlanLimitBreach[],
): string {
  const close = nearing
    .map(
      (usage) =>
        `${amount(usage.used, usage.limit)} of ${counted.format(usage.allowed)}`,
    )
    .join(", ");
  return `Close to the ${planName} plan's limits: ${close}. Past a limit, starting new work stops until you change the plan in Billing or ${limitFix(nearing)}.`;
}

/**
 * When a subscription set to stop at the end of its cycle stops: the end of
 * the billing period, or of the trial when Shopify reports no period yet.
 * Null when it renews, or when Shopify gives neither time.
 */
function scheduledEnd(subscription: SubscriptionRecord): Date | null {
  if (!subscription.endsAtPeriodEnd) return null;
  const endMs = timestamp(
    subscription.currentPeriodEnd ?? subscription.trialEndsAt,
  );
  return Number.isFinite(endMs) ? new Date(endMs) : null;
}

function hasPassedScheduledEnd(
  subscription: SubscriptionRecord,
  now: Date,
): boolean {
  const end = scheduledEnd(subscription);
  return end !== null && end.getTime() <= now.getTime();
}

/**
 * The one rule for "the stored snapshot allows changes": an active plan whose
 * recorded end, if any, has not passed. Past that end the plan must be read
 * again (Billing or Replenishment) before changes are allowed.
 */
export function snapshotAllowsChanges(
  settings: {
    subscriptionActive: boolean;
    subscriptionEndsAt: Date | null;
  } | null,
  now: Date = new Date(),
): boolean {
  if (settings?.subscriptionActive !== true) return false;
  const endsAt = settings.subscriptionEndsAt;
  return !endsAt || endsAt.getTime() > now.getTime();
}

/**
 * The stored plan was active when last read, but its recorded end has passed
 * (R172-1): changes are refused until the plan is read again.
 */
export function snapshotHasEnded(
  settings: Parameters<typeof snapshotAllowsChanges>[0],
  now: Date = new Date(),
): boolean {
  return (
    settings?.subscriptionActive === true &&
    !snapshotAllowsChanges(settings, now)
  );
}

/** Measured usage; a value is null when it cannot be established. */
export interface PlanUsage {
  /** Active Shopify locations from synced catalog facts. */
  locations: number | null;
  /** Variants of Active products, from synced catalog facts. */
  activeVariants: number | null;
  /** Purchase orders created in the current 30-day billing period. */
  monthlyPurchaseOrders: number | null;
}

export type LimitCheck =
  | { allowed: true; limit: number | null; remaining: number | null }
  | { allowed: false; reason: "no_active_plan" }
  | { allowed: false; reason: "limit_reached"; limit: number; remaining: number };

function assertCount(name: string, value: number) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative integer`);
  }
}

/**
 * Whether `requested` more units fit within the plan limit given `used`.
 * Fails closed when the shop has no recognized active plan.
 */
export function checkLimit(
  entitlements: ShopEntitlements,
  key: LimitKey,
  used: number,
  requested = 1,
): LimitCheck {
  assertCount("used", used);
  assertCount("requested", requested);

  if (entitlements.state !== "active") {
    return { allowed: false, reason: "no_active_plan" };
  }

  const limit = entitlements.plan.limits[key];
  if (limit === null) return { allowed: true, limit: null, remaining: null };

  const remaining = Math.max(limit - used, 0);
  if (used + requested > limit) {
    return { allowed: false, reason: "limit_reached", limit, remaining };
  }
  return { allowed: true, limit, remaining };
}

/** End of the free trial, or null when the trial is over or never existed. */
export function trialEndsAt(
  subscription: SubscriptionRecord,
  now: Date,
): Date | null {
  const endMs = timestamp(subscription.trialEndsAt);
  if (!Number.isFinite(endMs)) return null;
  return endMs > now.getTime() ? new Date(endMs) : null;
}

/**
 * The 30-day billing period containing `now`, derived from Shopify's
 * currentPeriodEnd. Returns null for annual billing (Shopify has no monthly
 * period to anchor on) or when the period cannot be established.
 */
export function currentMonthlyBillingPeriod(
  subscription: SubscriptionRecord,
  now: Date,
): { start: Date; end: Date } | null {
  if (subscription.billingInterval !== "EVERY_30_DAYS") return null;
  const endMs = timestamp(subscription.currentPeriodEnd);
  if (!Number.isFinite(endMs)) return null;

  const startMs = endMs - THIRTY_DAY_PERIOD_MS;
  const nowMs = now.getTime();
  if (nowMs < startMs || nowMs >= endMs) return null;
  return { start: new Date(startMs), end: new Date(endMs) };
}
