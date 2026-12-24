/**
 * Accepting a save offer, cancelling a plan from ProPo, and what is left of an
 * offer once a shop is erased. The rules are in save-offer.ts; the worker
 * sends the credits (save-offer-credits.server.ts).
 *
 * The tables are control-plane tables without a tenant scope, so every
 * statement here names the shop domain of the authenticated tenant.
 */
import { Prisma } from "@prisma/client";
import { featureFlags } from "../lib/feature-flags.server";
import type { AdminGraphQLClient } from "../services/shopify-gql.server";
import { getControlPlanePrisma } from "../sync/control-plane-db.server";
import type { TenantDb } from "../tenant/tenant-db.server";
import { describeFailure, getShopEntitlements } from "./entitlements.server";
import type { ShopEntitlements } from "./entitlements";
import {
  loadPartnerApiConfig,
  type PartnerApiConfig,
} from "./partner-api.server";
import { cancelSubscriptionAtPeriodEnd } from "./partner-credits.server";
import { nextSaveOffer, type SaveOfferTerms } from "./save-offer";
import { fetchShopGid } from "./subscription-source.server";

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The Partner API settings, or null while the offer is off. It is on only
 * where FEATURE_SAVE_OFFER is set: the credits are real money, and they and
 * the cancellation need a Partner API permission that has to be granted first.
 */
export function saveOfferConfig(): PartnerApiConfig | null {
  return featureFlags.saveOffer() ? loadPartnerApiConfig() : null;
}

export interface RunningSaveOffer extends SaveOfferTerms {
  creditsSent: number;
}

export interface SaveOfferState {
  /** What the store would be offered now; null for nothing. */
  next: SaveOfferTerms | null;
  running: RunningSaveOffer | null;
}

export async function readSaveOfferState(
  shopDomain: string,
  entitlements: ShopEntitlements,
  now: Date = new Date(),
): Promise<SaveOfferState> {
  const taken = await getControlPlanePrisma().saveOffer.findMany({
    where: { shopDomain },
    orderBy: { tier: "asc" },
    select: {
      tier: true,
      percentOff: true,
      billCount: true,
      endedAt: true,
      _count: {
        select: { credits: { where: { status: { in: ["SENT", "APPLIED"] } } } },
      },
    },
  });
  const running = taken.find((offer) => offer.endedAt === null);
  return {
    next: nextSaveOffer(entitlements, taken, now),
    running: running
      ? {
          tier: running.tier,
          percentOff: running.percentOff,
          billCount: running.billCount,
          creditsSent: running._count.credits,
        }
      : null,
  };
}

/**
 * Records that the store takes its next offer. The plan is read from Shopify
 * again and the terms come from here, never from the request. Nothing is sent
 * to Shopify: credits follow the store's next bills.
 *
 * Two requests at once: the unique indexes let one of them in, and the other
 * finds the store in the state it asked for.
 */
export async function acceptSaveOffer({
  admin,
  db,
  now = new Date(),
}: {
  admin: AdminGraphQLClient;
  db: TenantDb;
  now?: Date;
}): Promise<"accepted" | "not_available"> {
  const shopDomain = db.authority.myshopifyDomain;
  const [entitlements, shopGid] = await Promise.all([
    getShopEntitlements({ admin, db }),
    fetchShopGid(admin),
  ]);
  const { next, running } = await readSaveOfferState(
    shopDomain,
    entitlements,
    now,
  );
  if (running) return "accepted";
  if (!next) return "not_available";

  try {
    await getControlPlanePrisma().saveOffer.create({
      data: {
        shopDomain,
        ...next,
        acceptedAt: now,
        shopifyShopId: shopGid.slice(shopGid.lastIndexOf("/") + 1),
        nextCheckAt: new Date(now.getTime() + DAY_MS),
      },
    });
  } catch (error) {
    const lostRace =
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2002";
    if (!lostRace) throw error;
  }
  return "accepted";
}

/**
 * Cancels the plan at the end of the period the store has paid for, and
 * stores the plan as Shopify then reports it. When Shopify's answer is lost,
 * that second read settles whether the plan was cancelled.
 */
export async function cancelPlan({
  config,
  admin,
  db,
}: {
  config: PartnerApiConfig;
  admin: AdminGraphQLClient;
  db: TenantDb;
}): Promise<"cancelled" | "failed"> {
  let confirmed = false;
  try {
    const result = await cancelSubscriptionAtPeriodEnd({
      config,
      shopGid: await fetchShopGid(admin),
    });
    confirmed = result.cancelled;
    if (!result.cancelled) {
      console.error(
        `[billing] Shopify refused the cancellation: ${result.reason}`,
        { shopId: db.authority.shopId },
      );
    }
  } catch (error) {
    console.error(
      "[billing] cancelling the plan failed:",
      describeFailure(error),
      { shopId: db.authority.shopId },
    );
  }
  try {
    const plan = await getShopEntitlements({ admin, db });
    confirmed ||=
      plan.state === "no_subscription" || plan.subscription.endsAtPeriodEnd;
  } catch (error) {
    console.error(
      "[billing] reading the plan after its cancellation failed:",
      describeFailure(error),
      { shopId: db.authority.shopId },
    );
  }
  return confirmed ? "cancelled" : "failed";
}

/**
 * Before a shop is erased: ends its offer, clears Shopify's shop number and
 * deletes the credits. The domain, which offer it was and the dates stay, so
 * a later install is not offered the same again.
 */
export async function closeSaveOffersForErasure(
  shopDomain: string,
  now: Date,
): Promise<void> {
  const prisma = getControlPlanePrisma();
  await prisma.$transaction([
    prisma.saveOfferCredit.deleteMany({ where: { offer: { shopDomain } } }),
    prisma.saveOffer.updateMany({
      where: { shopDomain },
      data: { shopifyShopId: null },
    }),
    prisma.saveOffer.updateMany({
      where: { shopDomain, endedAt: null },
      data: { endedAt: now },
    }),
  ]);
}
