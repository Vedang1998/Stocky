/**
 * Merchant-facing wording for plans, limits and billing dates.
 * Pure helpers safe for client and server bundles.
 */
import {
  PLAN_ENDED_MESSAGE,
  isNearingLimit,
  snapshotHasEnded,
  trialEndsAt,
  type PlanUsage,
  type SubscriptionRecord,
} from "./entitlements";
import {
  annualSavingsCents,
  findSelfServePlan,
  type SelfServePlan,
  type SelfServeSupportLevel,
} from "./plans";

const LOCALE = "en-US";
const count = new Intl.NumberFormat(LOCALE);

export function formatUsd(cents: number): string {
  return new Intl.NumberFormat(LOCALE, {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: cents % 100 === 0 ? 0 : 2,
  }).format(cents / 100);
}

/**
 * One line for the home page's Plan card, from the cached entitlement
 * snapshot. A stored plan key is shown by its plan name, never as the raw key.
 */
export function planSummary(
  settings: {
    subscriptionActive: boolean;
    subscriptionPlan: string | null;
    subscriptionEndsAt: Date | null;
  } | null,
  now: Date = new Date(),
): string {
  if (!settings?.subscriptionActive) {
    return "No active plan. An active plan is needed to make changes.";
  }
  if (snapshotHasEnded(settings, now)) {
    return PLAN_ENDED_MESSAGE;
  }
  const plan = findSelfServePlan(settings.subscriptionPlan);
  return plan ? `${plan.displayName} plan` : "Your plan is active.";
}

export function monthlyPriceLabel(plan: SelfServePlan): string {
  return `${formatUsd(plan.monthlyPriceCents)}/month`;
}

export function annualPriceLabel(plan: SelfServePlan): string {
  return (
    `${formatUsd(plan.annualPriceCents)}/year ` +
    `(save ${formatUsd(annualSavingsCents(plan))})`
  );
}

const SUPPORT_LABELS: Record<SelfServeSupportLevel, string> = {
  standard_email: "Standard email support",
  priority_email: "Priority email support",
  priority_onboarding: "Priority onboarding and support",
};

export interface PlanTermRow {
  key: string;
  label: string;
  value: string;
  /** Measured usage is above the plan limit. */
  overLimit: boolean;
  /**
   * Measured usage is close to an enforced limit. Home warns too for
   * locations and active variants; the purchase order allowance, which a
   * worksheet enforces when it creates orders, is counted per Shopify billing
   * month, so only Billing (which reads the subscription) marks it.
   */
  nearLimit: boolean;
  /**
   * An allowance refused at its limit is used up: at 50 of 50 purchase orders
   * a worksheet creates none (R294-1). Shown instead of `nearLimit`.
   */
  limitReached: boolean;
}

function capped(limit: number | null, unit = ""): string {
  if (limit === null) return "Unlimited";
  const amount = count.format(limit);
  return `${limit === 1 ? amount : `Up to ${amount}`}${unit}`;
}

function metered(
  limit: number | null,
  used: number | null | undefined,
  usedSuffix: string,
  fallback: string,
  refusedAtLimit = false,
): Pick<PlanTermRow, "value" | "overLimit" | "nearLimit" | "limitReached"> {
  if (limit === null || used === null || used === undefined) {
    return {
      value: fallback,
      overLimit: false,
      nearLimit: false,
      limitReached: false,
    };
  }
  const limitReached = refusedAtLimit && used === limit;
  return {
    value: `${count.format(used)} of ${count.format(limit)} ${usedSuffix}`,
    overLimit: used > limit,
    nearLimit: !limitReached && isNearingLimit({ used, allowed: limit }),
    limitReached,
  };
}

/**
 * The limits and allowances a plan includes. When `usage` is given, measured
 * dimensions read "used of limit" instead of the bare limit. AI credits are in
 * the catalog but not listed: no AI feature exists for a merchant to spend
 * them on yet. Users and reporting history are in the catalog but not listed
 * either (owner decision 2026-12-11): nothing enforces them.
 */
export function planTermRows(
  plan: SelfServePlan,
  usage?: PlanUsage,
): PlanTermRow[] {
  const { limits } = plan;
  return [
    {
      key: "locations",
      label: "Locations",
      ...metered(
        limits.locations,
        usage?.locations,
        "in use",
        capped(limits.locations),
      ),
    },
    {
      key: "activeVariants",
      label: "Active variants",
      ...metered(
        limits.activeVariants,
        usage?.activeVariants,
        "in use",
        capped(limits.activeVariants),
      ),
    },
    {
      key: "monthlyPurchaseOrders",
      label: "Purchase orders",
      ...metered(
        limits.monthlyPurchaseOrders,
        usage?.monthlyPurchaseOrders,
        "created this billing month",
        limits.monthlyPurchaseOrders === null
          ? "Unlimited, subject to fair use"
          : capped(limits.monthlyPurchaseOrders, " per billing month"),
        true,
      ),
    },
    {
      key: "support",
      label: "Support",
      value: SUPPORT_LABELS[plan.supportLevel],
      overLimit: false,
      nearLimit: false,
      limitReached: false,
    },
  ];
}

export interface BillingTerms {
  /** The recurring charge with its cadence, e.g. "$79.00 every 30 days". */
  charge: string | null;
  /** Set while the free trial is running. */
  trialEndsOn: string | null;
  /** Set once the trial is over and Shopify reports a period end. */
  renewsOn: string | null;
  /** Set instead of renewsOn when the subscription stops at the period end. */
  endsOn: string | null;
}

const CADENCE: Record<
  NonNullable<SubscriptionRecord["billingInterval"]>,
  string
> = {
  EVERY_30_DAYS: "every 30 days",
  ANNUAL: "every year",
};

function formatCharge(subscription: SubscriptionRecord): string | null {
  const { price, billingInterval } = subscription;
  if (!price || !billingInterval) return null;
  const amount = Number(price.amount);
  if (!Number.isFinite(amount)) return null;
  try {
    const formatted = new Intl.NumberFormat(LOCALE, {
      style: "currency",
      currency: price.currencyCode,
    }).format(amount);
    return `${formatted} ${CADENCE[billingInterval]}`;
  } catch {
    return null;
  }
}

function dateFormatter(timeZone: string): Intl.DateTimeFormat | null {
  try {
    return new Intl.DateTimeFormat(LOCALE, { dateStyle: "long", timeZone });
  } catch {
    return null;
  }
}

/**
 * Dates are rendered in the shop's IANA time zone. An unusable time zone
 * yields no dates rather than dates that could be a day off.
 */
export function describeBillingTerms(
  subscription: SubscriptionRecord,
  timeZone: string,
  now: Date,
): BillingTerms {
  const charge = formatCharge(subscription);
  const none = { charge, trialEndsOn: null, renewsOn: null, endsOn: null };
  const formatter = dateFormatter(timeZone);
  if (!formatter) return none;

  const trialEnd = trialEndsAt(subscription, now);
  if (trialEnd) return { ...none, trialEndsOn: formatter.format(trialEnd) };

  const periodEnd = subscription.currentPeriodEnd
    ? new Date(subscription.currentPeriodEnd)
    : null;
  if (!periodEnd || Number.isNaN(periodEnd.getTime())) return none;

  const date = formatter.format(periodEnd);
  return subscription.endsAtPeriodEnd
    ? { ...none, endsOn: date }
    : { ...none, renewsOn: date };
}
