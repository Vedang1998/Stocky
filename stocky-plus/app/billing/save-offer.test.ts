import { describe, expect, it } from "vitest";
import type { ShopEntitlements, SubscriptionRecord } from "./entitlements";
import { resolveEntitlements } from "./entitlements";
import {
  billToCredit,
  nextSaveOffer,
  SAVE_OFFERS,
  saveOfferDeadline,
  saveOfferHeadline,
  saveOfferProgress,
  type BilledSubscription,
} from "./save-offer";

const NOW = new Date("2026-12-23T12:00:00Z");
const [FIRST, SECOND] = SAVE_OFFERS;

function onPlan(overrides: Partial<SubscriptionRecord> = {}): ShopEntitlements {
  return resolveEntitlements([
    {
      id: "gid://shopify/AppSubscription/1",
      name: "Growth",
      status: "ACTIVE",
      planHandle: "growth",
      createdAt: "2026-10-01T00:00:00Z",
      trialEndsAt: null,
      currentPeriodEnd: "2027-01-10T00:00:00Z",
      endsAtPeriodEnd: false,
      billingInterval: "EVERY_30_DAYS",
      price: { amount: "79.00", currencyCode: "USD" },
      ...overrides,
    },
  ]);
}

describe("nextSaveOffer", () => {
  it("offers 50% on 3 bills first, 25% on 3 bills second, then nothing", () => {
    const ended = NOW;
    expect(nextSaveOffer(onPlan(), [], NOW)).toEqual({
      tier: 1,
      percentOff: 50,
      billCount: 3,
    });
    expect(
      nextSaveOffer(onPlan(), [{ ...FIRST, endedAt: ended }], NOW),
    ).toEqual({ tier: 2, percentOff: 25, billCount: 3 });
    expect(
      nextSaveOffer(
        onPlan(),
        [
          { ...FIRST, endedAt: ended },
          { ...SECOND, endedAt: ended },
        ],
        NOW,
      ),
    ).toBeNull();
  });

  it("offers nothing while an offer runs", () => {
    expect(
      nextSaveOffer(onPlan(), [{ ...FIRST, endedAt: null }], NOW),
    ).toBeNull();
  });

  it("offers nothing without a monthly bill to give part of back", () => {
    const none: ShopEntitlements[] = [
      resolveEntitlements([]),
      onPlan({ trialEndsAt: "2026-12-30T00:00:00Z" }),
      onPlan({ billingInterval: "ANNUAL" }),
      onPlan({ endsAtPeriodEnd: true }),
      onPlan({ price: null }),
      onPlan({ price: { amount: "0.00", currencyCode: "USD" } }),
      onPlan({ planHandle: "something-else", name: "Something else" }),
    ];
    for (const entitlements of none) {
      expect(nextSaveOffer(entitlements, [], NOW)).toBeNull();
    }
  });

  it("offers again once a trial is over", () => {
    expect(
      nextSaveOffer(onPlan({ trialEndsAt: "2026-12-01T00:00:00Z" }), [], NOW),
    ).toEqual(FIRST);
  });
});

describe("billToCredit", () => {
  const acceptedAt = new Date("2026-12-23T12:00:00Z");
  const bill = (
    overrides: Partial<BilledSubscription> = {},
  ): BilledSubscription => ({
    billingInterval: "EVERY_30_DAYS",
    price: { amount: "79.00", currencyCode: "USD" },
    trialEndsAt: null,
    endsAtPeriodEnd: false,
    cycleStartsAt: "2027-01-10T00:00:00Z",
    ...overrides,
  });
  const credited = (
    subscription: BilledSubscription | null,
    lastCycleStartsAt: Date | null = null,
  ) =>
    billToCredit(
      subscription,
      { acceptedAt, lastCycleStartsAt },
      new Date("2027-01-11T00:00:00Z"),
    );

  it("credits the first bill after the offer was accepted", () => {
    expect(credited(bill())).toEqual({
      cycleStartsAt: new Date("2027-01-10T00:00:00Z"),
      price: { amount: "79.00", currencyCode: "USD" },
    });
  });

  it("does not credit the bill that was already paid when it was accepted", () => {
    expect(
      credited(bill({ cycleStartsAt: "2026-12-11T00:00:00Z" })),
    ).toBeNull();
  });

  it("stops as soon as the store has cancelled", () => {
    expect(credited(bill({ endsAtPeriodEnd: true }))).toBeNull();
    expect(credited(null)).toBeNull();
  });

  it("credits no trial, yearly, free or unreadable bill", () => {
    for (const overrides of [
      { trialEndsAt: "2027-01-20T00:00:00Z" },
      { billingInterval: "ANNUAL" as const },
      { price: null },
      { price: { amount: "0", currencyCode: "USD" } },
      { cycleStartsAt: null },
    ]) {
      expect(credited(bill(overrides))).toBeNull();
    }
  });

  it("credits a bill whose trial is over, if Shopify still states its end", () => {
    expect(
      credited(bill({ trialEndsAt: "2027-01-10T00:00:00Z" })),
    ).not.toBeNull();
  });

  it("credits one bill per cycle, and no extra one for switching plans", () => {
    expect(credited(bill(), new Date("2027-01-10T00:00:00Z"))).toBeNull();
    expect(credited(bill(), new Date("2027-01-05T00:00:00Z"))).toBeNull();
    expect(credited(bill(), new Date("2026-12-11T00:00:00Z"))).not.toBeNull();
  });
});

describe("save offer wording and end", () => {
  it("ends two cycles after the last bill it could cover", () => {
    expect(
      saveOfferDeadline({ acceptedAt: NOW, billCount: 3 }).toISOString(),
    ).toBe("2027-05-22T12:00:00.000Z");
  });

  it("names the percentage, the bills and the credits sent", () => {
    expect(saveOfferHeadline(SECOND)).toBe("25% back on 3 monthly bills");
    expect(saveOfferProgress({ ...FIRST, creditsSent: 1 })).toBe(
      "You get 50% back on 3 monthly bills. 1 of 3 credits sent.",
    );
  });
});
