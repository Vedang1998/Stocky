/**
 * The save offer: what a store that is about to cancel is offered to stay
 * (owner decisions 2026-12-18 and 2026-12-23, docs/SAVE_OFFER.md).
 *
 * Shopify App Pricing lets no app set a discount, so the store pays its bill
 * and gets part of it back as an app credit. A credit follows a bill the store
 * was given after it accepted, never comes before one, so accepting and then
 * cancelling collects nothing.
 *
 * Pure rules; the database and the Partner API are in save-offer.server.ts
 * and save-offer-credits.server.ts.
 */
import type { ShopEntitlements } from "./entitlements";

const DAY_MS = 24 * 60 * 60 * 1000;

export interface SaveOfferTerms {
  tier: number;
  percentOff: number;
  /** How many monthly bills are covered. */
  billCount: number;
}

/** A store's first offer, then its second. There is no third. */
export const SAVE_OFFERS: readonly SaveOfferTerms[] = [
  { tier: 1, percentOff: 50, billCount: 3 },
  { tier: 2, percentOff: 25, billCount: 3 },
];

function isOnTrial(trialEndsAt: string | null, now: Date): boolean {
  return trialEndsAt !== null && Date.parse(trialEndsAt) > now.getTime();
}

/** An offer the store has accepted, now or before a reinstall. */
export interface TakenSaveOffer extends SaveOfferTerms {
  endedAt: Date | null;
}

/**
 * What to offer a store that wants to cancel, or null for nothing: it has an
 * offer running, had both, or has no monthly bill to give part of back (a free
 * trial, a yearly plan, a plan already discounted or free, one that is
 * already ending).
 */
export function nextSaveOffer(
  entitlements: ShopEntitlements,
  taken: readonly TakenSaveOffer[],
  now: Date,
): SaveOfferTerms | null {
  if (entitlements.state !== "active") return null;
  const { subscription } = entitlements;
  if (
    isOnTrial(subscription.trialEndsAt, now) ||
    subscription.endsAtPeriodEnd ||
    subscription.billingInterval !== "EVERY_30_DAYS" ||
    !(Number(subscription.price?.amount) > 0)
  ) {
    return null;
  }
  if (taken.some((offer) => offer.endedAt === null)) return null;
  return SAVE_OFFERS[taken.length] ?? null;
}

/** The part of the subscription that a bill is read from. */
export interface BilledSubscription {
  billingInterval: "EVERY_30_DAYS" | "ANNUAL" | null;
  /** Null when a discount already applies or no flat price is stated. */
  price: { amount: string; currencyCode: string } | null;
  trialEndsAt: string | null;
  endsAtPeriodEnd: boolean;
  cycleStartsAt: string | null;
}

export interface CreditableBill {
  cycleStartsAt: Date;
  price: { amount: string; currencyCode: string };
}

/**
 * Billing cycles are 30 days, but a plan change starts a new one at once.
 * Bills closer together than this count as one, so changing plans back and
 * forth does not use up the offer in a week.
 */
const MIN_DAYS_BETWEEN_BILLS = 28;

/** Credits stop when the store cancels or moves to yearly billing. */
export function keepsMonthlyPlan(
  subscription: BilledSubscription | null,
): subscription is BilledSubscription {
  return (
    subscription !== null &&
    subscription.billingInterval === "EVERY_30_DAYS" &&
    !subscription.endsAtPeriodEnd
  );
}

/**
 * The bill the store should get part of back now, or null. A bill counts when
 * its cycle began after the offer was accepted and the store is staying.
 */
export function billToCredit(
  subscription: BilledSubscription | null,
  offer: { acceptedAt: Date; lastCycleStartsAt: Date | null },
  now: Date,
): CreditableBill | null {
  if (!keepsMonthlyPlan(subscription)) return null;
  const { price, cycleStartsAt } = subscription;
  if (
    isOnTrial(subscription.trialEndsAt, now) ||
    price === null ||
    !(Number(price.amount) > 0) ||
    cycleStartsAt === null
  ) {
    return null;
  }
  const start = new Date(cycleStartsAt);
  if (start < offer.acceptedAt) return null;
  if (
    offer.lastCycleStartsAt &&
    start.getTime() - offer.lastCycleStartsAt.getTime() <
      MIN_DAYS_BETWEEN_BILLS * DAY_MS
  ) {
    return null;
  }
  return { cycleStartsAt: start, price };
}

/**
 * When an offer ends even if bills are left: two cycles more than it covers.
 * A store that stopped its plan soon after accepting can then have its next
 * offer instead of an old one that never ends.
 */
export function saveOfferDeadline(offer: {
  acceptedAt: Date;
  billCount: number;
}): Date {
  return new Date(
    offer.acceptedAt.getTime() + (offer.billCount + 2) * 30 * DAY_MS,
  );
}

export function saveOfferHeadline(terms: SaveOfferTerms): string {
  return `${terms.percentOff}% back on ${terms.billCount} monthly bills`;
}

export function saveOfferProgress(
  offer: SaveOfferTerms & { creditsSent: number },
): string {
  return `You get ${saveOfferHeadline(offer)}. ${offer.creditsSent} of ${offer.billCount} credits sent.`;
}
