/**
 * Worker side of the save offer: once a day per running offer, sends the
 * credit for the store's latest bill and follows up the one sent before.
 *
 * Nobody checks a credit before it goes out, so the order of writes does:
 * - the row for a bill is committed before Shopify is asked, and the unique
 *   keys allow one row per bill and three per offer;
 * - Shopify's call has no idempotency key. Before a credit is asked for again,
 *   it is looked up by the reference in its description, a refused one too.
 *   When the answer was lost, it is asked for again only once.
 */
import { Prisma, type SaveOffer, type SaveOfferCredit } from "@prisma/client";
import { featureFlags } from "../lib/feature-flags.server";
import { getControlPlanePrisma } from "../sync/control-plane-db.server";
import { describeFailure } from "./entitlements.server";
import { PartnerApiError, type PartnerApiConfig } from "./partner-api.server";
import {
  createAppCredit,
  listCreditEvents,
  type CreateCreditResult,
  type CreditEvent,
  type Money,
} from "./partner-credits.server";
import {
  partnerSubscriptionRecord,
  readActiveSubscription,
} from "./partner-subscription-source.server";
import {
  billToCredit,
  keepsMonthlyPlan,
  saveOfferDeadline,
  type BilledSubscription,
} from "./save-offer";
import { saveOfferConfig } from "./save-offer.server";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const PASS_INTERVAL_MS = 10 * 60_000;
const OFFERS_PER_PASS = 10;
/** A claimed offer is invisible to other workers for this long. */
const CLAIM_LEASE_MS = 15 * 60_000;
/** A credit Shopify neither applied nor failed by then is taken as good. */
const SENT_SETTLES_AFTER_MS = 14 * DAY_MS;
/** Clock differences between this server and Shopify. */
const EVENT_CLOCK_MARGIN_MS = HOUR_MS;
/**
 * One a day. What makes Shopify refuse a credit, such as a bill that is not
 * paid yet or a missing permission, can take most of the 30 days to the next
 * bill to clear.
 */
const MAX_ATTEMPTS = 25;
const MAX_UNCONFIRMED = 1;

export type SaveOfferWithCredits = SaveOffer & { credits: SaveOfferCredit[] };

export interface SaveOfferDeps {
  /** The store's subscription as Shopify bills it; null when it has none. */
  readSubscription: (
    shopifyShopId: string,
  ) => Promise<BilledSubscription | null>;
  createCredit: (input: {
    shopifyShopId: string;
    amount: Money;
    description: string;
  }) => Promise<CreateCreditResult>;
  listCreditEvents: (
    shopifyShopId: string,
    since: Date,
  ) => Promise<CreditEvent[]>;
}

export function partnerSaveOfferDeps(
  config: PartnerApiConfig,
  env: NodeJS.ProcessEnv = process.env,
): SaveOfferDeps {
  // Outside production a credit is only ever a test transaction.
  const test = env.NODE_ENV !== "production";
  return {
    async readSubscription(shopifyShopId) {
      const subscription = await readActiveSubscription({
        config,
        shopGid: `gid://shopify/Shop/${shopifyShopId}`,
      });
      return (
        subscription && {
          ...partnerSubscriptionRecord(subscription),
          cycleStartsAt: subscription.currentBillingCycle?.startTime ?? null,
        }
      );
    },
    createCredit: (input) => createAppCredit({ config, test, ...input }),
    listCreditEvents: (shopifyShopId, since) =>
      listCreditEvents({ config, shopifyShopId, since }),
  };
}

/** `percentOff` of the bill, rounded to the cent. */
export function creditAmount(billAmount: string, percentOff: number): string {
  return new Prisma.Decimal(billAmount)
    .mul(percentOff)
    .div(100)
    .toFixed(2, Prisma.Decimal.ROUND_HALF_UP);
}

/** Names one attempt, so that its credit can be told from any other. */
function reference(credit: SaveOfferCredit): string {
  return `ref ${credit.id}-${credit.attempt}`;
}

function describeCredit(offer: SaveOffer, credit: SaveOfferCredit): string {
  return `ProPo: ${offer.percentOff}% back, bill ${credit.number} of ${offer.billCount} (${reference(credit)})`;
}

/**
 * What Shopify recorded for this attempt. If no event carries a reference of
 * ours, Shopify may have shortened or dropped the descriptions, so a credit of
 * the same amount counts: it must not look missing and be sent a second time.
 */
export function findCreditOutcome(
  credit: SaveOfferCredit,
  events: readonly CreditEvent[],
): CreditEvent["type"] | null {
  const described = events.some((event) =>
    event.description?.includes("(ref "),
  );
  const ours = events.filter((event) =>
    described
      ? event.description?.includes(`(${reference(credit)})`)
      : event.money.currencyCode === credit.currencyCode &&
        credit.amount.equals(event.money.amount),
  );
  const types = new Set(ours.map((event) => event.type));
  if (types.has("CREDIT_APPLIED")) return "CREDIT_APPLIED";
  if (types.has("CREDIT_FAILED")) return "CREDIT_FAILED";
  return types.has("CREDIT_PENDING") ? "CREDIT_PENDING" : null;
}

function isSettled(credit: SaveOfferCredit, now: Date): boolean {
  if (credit.status === "APPLIED" || credit.status === "ABANDONED") return true;
  return (
    credit.status === "SENT" &&
    now.getTime() - credit.attemptedAt.getTime() >= SENT_SETTLES_AFTER_MS
  );
}

/** Asks Shopify for the credit of a row already committed as SENDING. */
async function send(
  offer: SaveOffer,
  shopifyShopId: string,
  credit: SaveOfferCredit,
  deps: SaveOfferDeps,
): Promise<void> {
  const credits = getControlPlanePrisma().saveOfferCredit;
  let result: CreateCreditResult;
  try {
    result = await deps.createCredit({
      shopifyShopId,
      amount: {
        amount: credit.amount.toFixed(2),
        currencyCode: credit.currencyCode,
      },
      description: describeCredit(offer, credit),
    });
  } catch (error) {
    console.error(
      `[save offer] credit ${credit.id} attempt ${credit.attempt}:`,
      describeFailure(error),
    );
    const known = error instanceof PartnerApiError;
    await credits.update({
      where: { id: credit.id },
      data: {
        // Anything but a request Shopify turned away may have made the credit.
        status: known && error.notRun ? "FAILED" : "SENDING",
        lastErrorCode: known ? error.code : "unexpected_error",
      },
    });
    return;
  }
  if (!result.created) {
    console.error(
      `[save offer] Shopify refused credit ${credit.id}: ${result.reason}`,
    );
  }
  await credits.update({
    where: { id: credit.id },
    data: result.created
      ? { status: "SENT", lastErrorCode: null }
      : { status: "FAILED", lastErrorCode: "refused" },
  });
}

async function abandon(
  offer: SaveOffer,
  credit: SaveOfferCredit,
  code: "refused" | "unconfirmed" | "plan_ended",
): Promise<void> {
  // The store's own choice needs nobody's attention; the others do.
  if (code !== "plan_ended") {
    console.error(
      `[save offer] credit ${credit.id} for ${offer.shopDomain} is given up after ${credit.attempt} attempt(s): ${code}`,
    );
  }
  await getControlPlanePrisma().saveOfferCredit.update({
    where: { id: credit.id },
    data: { status: "ABANDONED", lastErrorCode: code },
  });
}

/** Follows up a credit that is not settled, and sends it again if it must be. */
async function followUp(
  offer: SaveOffer,
  shopifyShopId: string,
  credit: SaveOfferCredit,
  deps: SaveOfferDeps,
  now: Date,
): Promise<void> {
  const credits = getControlPlanePrisma().saveOfferCredit;
  let { unconfirmed } = credit;

  // A credit marked FAILED is looked up too. Should an answer have been taken
  // for a refusal although the credit was made, it is found here.
  const events = await deps.listCreditEvents(
    shopifyShopId,
    new Date(credit.attemptedAt.getTime() - EVENT_CLOCK_MARGIN_MS),
  );
  const outcome = findCreditOutcome(credit, events);
  if (outcome === "CREDIT_APPLIED" || outcome === "CREDIT_PENDING") {
    await credits.update({
      where: { id: credit.id },
      data: {
        status: outcome === "CREDIT_APPLIED" ? "APPLIED" : "SENT",
        lastErrorCode: null,
      },
    });
    return;
  }
  if (outcome === null && credit.status !== "FAILED") {
    // Shopify said yes, and its record of the credit is still to come.
    if (credit.status === "SENT") return;
    // An early look must not take a credit still on its way for a missing one.
    if (now.getTime() - credit.attemptedAt.getTime() < DAY_MS / 2) return;
    if (unconfirmed >= MAX_UNCONFIRMED) {
      await abandon(offer, credit, "unconfirmed");
      return;
    }
    unconfirmed += 1;
  }

  if (credit.attempt >= MAX_ATTEMPTS) {
    await abandon(offer, credit, "refused");
    return;
  }
  if (!keepsMonthlyPlan(await deps.readSubscription(shopifyShopId))) {
    await abandon(offer, credit, "plan_ended");
    return;
  }
  // Conditional on the attempt this run looked at, so that no other run can
  // send the same one.
  const attempt = {
    status: "SENDING" as const,
    attempt: credit.attempt + 1,
    attemptedAt: now,
    unconfirmed,
  };
  const { count } = await credits.updateMany({
    where: { id: credit.id, attempt: credit.attempt, status: credit.status },
    data: attempt,
  });
  if (count === 0) return;
  await send(offer, shopifyShopId, { ...credit, ...attempt }, deps);
}

async function endOffer(offer: SaveOffer, now: Date): Promise<void> {
  await getControlPlanePrisma().saveOffer.update({
    where: { id: offer.id },
    data: { endedAt: now },
  });
}

/** One daily look at a running offer. */
export async function processSaveOffer(
  offer: SaveOfferWithCredits,
  deps: SaveOfferDeps,
  now: Date,
): Promise<void> {
  const { shopifyShopId } = offer;
  if (!shopifyShopId) return endOffer(offer, now);

  const last = offer.credits.at(-1);
  if (last && !isSettled(last, now)) {
    return followUp(offer, shopifyShopId, last, deps, now);
  }
  if (
    offer.credits.length >= offer.billCount ||
    now >= saveOfferDeadline(offer)
  ) {
    return endOffer(offer, now);
  }

  const bill = billToCredit(
    await deps.readSubscription(shopifyShopId),
    {
      acceptedAt: offer.acceptedAt,
      lastCycleStartsAt: last?.cycleStartsAt ?? null,
    },
    now,
  );
  if (!bill) return;

  const credit = await getControlPlanePrisma().saveOfferCredit.create({
    data: {
      offerId: offer.id,
      number: offer.credits.length + 1,
      cycleStartsAt: bill.cycleStartsAt,
      amount: creditAmount(bill.price.amount, offer.percentOff),
      currencyCode: bill.price.currencyCode,
      attemptedAt: now,
    },
  });
  await send(offer, shopifyShopId, credit, deps);
}

/**
 * Leases due offers to this worker. Rows locked by another worker are skipped,
 * and a leased one stays hidden until its lease runs out.
 */
export async function claimDueSaveOffers(
  now: Date,
): Promise<SaveOfferWithCredits[]> {
  return getControlPlanePrisma().$transaction(async (tx) => {
    const due = await tx.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM "SaveOffer"
      WHERE "endedAt" IS NULL
        AND "nextCheckAt" <= ${now}
      ORDER BY "nextCheckAt" ASC
      LIMIT ${OFFERS_PER_PASS}
      FOR UPDATE SKIP LOCKED
    `;
    if (due.length === 0) return [];
    const ids = due.map((row) => row.id);
    await tx.saveOffer.updateMany({
      where: { id: { in: ids } },
      data: { nextCheckAt: new Date(now.getTime() + CLAIM_LEASE_MS) },
    });
    return tx.saveOffer.findMany({
      where: { id: { in: ids } },
      include: { credits: { orderBy: { number: "asc" } } },
    });
  });
}

export async function runSaveOfferPass(
  deps: SaveOfferDeps,
  now: Date = new Date(),
): Promise<void> {
  for (const offer of await claimDueSaveOffers(now)) {
    let nextCheckAt = new Date(now.getTime() + DAY_MS);
    try {
      await processSaveOffer(offer, deps, now);
    } catch (error) {
      // A failed read, or the database. If a credit was sent just before, its
      // row says SENDING and the next look finds out what became of it.
      nextCheckAt = new Date(now.getTime() + HOUR_MS);
      console.error(
        `[save offer] checking offer ${offer.id} failed:`,
        describeFailure(error),
      );
    }
    await getControlPlanePrisma().saveOffer.updateMany({
      where: { id: offer.id },
      data: { nextCheckAt },
    });
  }
}

/**
 * Starts the loop in the worker process; off while the offer is off. Missing
 * settings are reported, not thrown: the worker's other jobs must run.
 */
export function startSaveOfferLoop(): NodeJS.Timeout | null {
  if (!featureFlags.saveOffer()) return null;
  let config: PartnerApiConfig | null = null;
  let problem = "no Partner API settings";
  try {
    config = saveOfferConfig();
  } catch (error) {
    problem = error instanceof Error ? error.message : problem;
  }
  if (!config) {
    console.error(
      `[save offer] FEATURE_SAVE_OFFER is on, but no credit can be sent: ${problem}`,
    );
    return null;
  }
  const deps = partnerSaveOfferDeps(config);

  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    void runSaveOfferPass(deps)
      .catch((error) => {
        console.error("Save offer pass failed:", describeFailure(error));
      })
      .finally(() => {
        running = false;
      });
  }, PASS_INTERVAL_MS);
  console.log(`Save offer credits checked every ${PASS_INTERVAL_MS}ms`);
  return timer;
}
