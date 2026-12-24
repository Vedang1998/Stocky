/**
 * Centralized entitlement service (§6). Routes and workers ask this module
 * what a shop may do; they never compare plan names or prices themselves.
 */
import { Prisma } from "@prisma/client";
import { HttpResponseError } from "@shopify/shopify-api";
import type { AdminGraphQLClient } from "../services/shopify-gql.server";
import type { TenantDb } from "../tenant/tenant-db.server";
import {
  entitlementSnapshot,
  hasCapability,
  NO_PLAN_SNAPSHOT,
  PLAN_ENDED_MESSAGE,
  planLimitMessage,
  planLimitWarningMessage,
  resolveEntitlements,
  snapshotAllowsChanges,
  snapshotHasEnded,
  snapshotPlanUnrecognized,
  type EntitlementSnapshot,
  type ShopEntitlements,
} from "./entitlements";
import {
  findPlanLimitBreaches,
  findPlanLimitStatus,
} from "./plan-limits.server";
import { findSelfServePlan, type CapabilityKey } from "./plans";
import {
  noPlanAnswerIsTrusted,
  subscriptionSourceFor,
} from "./subscription-source.server";

export {
  hasCapability,
  snapshotAllowsChanges,
  snapshotHasEnded,
} from "./entitlements";
export type { ShopEntitlements } from "./entitlements";

/**
 * Read the shop's subscriptions from Shopify, resolve entitlements and store
 * the snapshot on ShopSettings. Unknown plans resolve to no capabilities.
 */
export async function getShopEntitlements({
  admin,
  db,
}: {
  admin: AdminGraphQLClient;
  db: TenantDb;
}): Promise<ShopEntitlements> {
  const entitlements = await readShopEntitlements({ admin, db });
  await persistEntitlementSnapshot(db, entitlementSnapshot(entitlements));
  return entitlements;
}

/** `getShopEntitlements` without storing the result. */
async function readShopEntitlements({
  admin,
  db,
}: {
  admin: AdminGraphQLClient;
  db: TenantDb;
}): Promise<ShopEntitlements> {
  const source = subscriptionSourceFor(admin);
  const entitlements = resolveEntitlements(await source.listSubscriptions());

  if (entitlements.state === "unrecognized_plan") {
    console.warn(
      "[billing] Active subscription matches no plan in the catalog; capabilities withheld",
      {
        shopId: db.authority.shopId,
        source: source.kind,
        catalogVersion: entitlements.catalogVersion,
        subscriptionName: entitlements.subscription.name,
        planHandle: entitlements.subscription.planHandle,
      },
    );
  }
  return entitlements;
}

/** Each read of the plan in afterAuth; a slow Shopify must not stall the install. */
export const AFTER_AUTH_PLAN_READ_TIMEOUT_MS = 5_000;
const AFTER_AUTH_PLAN_READ_ATTEMPTS = 2;

/**
 * Re-reads the plan once afterAuth has bootstrapped the shop: Shopify cancels
 * the subscription at uninstall, and otherwise only Billing and Replenishment
 * rewrite the snapshot.
 *
 * For a shop that was just reactivated, the stored plan dates from before the
 * uninstall, so it is cleared first (fail closed) and the read then restores
 * the real one. That write must succeed: it throws, like any other failure to
 * write the shop's own settings during the install. A failed or slow read is
 * logged and tried once more; it never throws.
 */
export async function refreshPlanSnapshotAfterAuth({
  admin,
  db,
  reactivated,
  timeoutMs = AFTER_AUTH_PLAN_READ_TIMEOUT_MS,
}: {
  admin: AdminGraphQLClient;
  db: TenantDb;
  reactivated: boolean;
  timeoutMs?: number;
}): Promise<void> {
  if (reactivated) await persistEntitlementSnapshot(db, NO_PLAN_SNAPSHOT);

  for (
    let attempt = 1;
    attempt <= AFTER_AUTH_PLAN_READ_ATTEMPTS;
    attempt += 1
  ) {
    try {
      await readPlanWithTimeout({ admin, db, timeoutMs });
      return;
    } catch (error) {
      console.error(
        "[billing] afterAuth plan refresh failed:",
        describeFailure(error),
        { shopId: db.authority.shopId, reactivated, attempt },
      );
    }
  }
}

/**
 * Reads the plan from Shopify and stores it, or rejects after `timeoutMs`.
 * `admin` may be a promise, so getting the client counts toward the limit.
 *
 * A read that timed out is not cancelled and still stores when it finishes.
 * Stores are last-write-wins, so if the plan changes within those seconds an
 * older read can land after a newer one; the next read corrects it.
 */
export async function readPlanWithTimeout({
  admin,
  db,
  timeoutMs,
}: {
  admin: AdminGraphQLClient | Promise<AdminGraphQLClient>;
  db: TenantDb;
  timeoutMs: number;
}): Promise<ShopEntitlements> {
  return withTimeout(
    Promise.resolve(admin).then((client) =>
      getShopEntitlements({ admin: client, db }),
    ),
    timeoutMs,
  );
}

/**
 * Rejects after `ms`; the read itself is not cancelled, and if it finishes
 * later it still stores what Shopify reported.
 */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Name and message, or the HTTP status for the Response the Shopify library
 * throws on an HTTP error (for a 401 it has already dropped the stored token,
 * and the next request exchanges again). Never the whole error.
 */
export function describeFailure(error: unknown): string {
  if (error instanceof Response) return `HTTP ${error.status}`;
  return error instanceof Error
    ? `${error.name}: ${error.message}`
    : "unknown error";
}

function isUniqueViolation(error: unknown): boolean {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === "P2002"
  );
}

/** The write lost to another transaction on the same row, after its retries. */
function isWriteConflict(error: unknown): boolean {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === "P2034"
  );
}

function sameSnapshot(a: EntitlementSnapshot, b: EntitlementSnapshot): boolean {
  return (
    a.subscriptionActive === b.subscriptionActive &&
    a.subscriptionPlan === b.subscriptionPlan &&
    a.subscriptionEndsAt?.getTime() === b.subscriptionEndsAt?.getTime() &&
    a.trialEndsAt?.getTime() === b.trialEndsAt?.getTime()
  );
}

/**
 * Marks the shop as having had a plan, when the plan being stored or the one
 * it replaces is active. The mark is never taken back, so it tells a plan
 * that ended from a shop that never chose one (`shopHadPlan`).
 */
function hadPlanMark(
  next: EntitlementSnapshot,
  wasActive = false,
): { hadPlan?: true } {
  return next.subscriptionActive || wasActive ? { hadPlan: true } : {};
}

/** Whether an active plan was ever stored for this shop. */
export async function shopHadPlan(db: TenantDb): Promise<boolean> {
  const settings = await db.shopSettings.findUnique({
    where: { shop: db.authority.myshopifyDomain },
    select: { hadPlan: true },
  });
  return settings?.hadPlan ?? false;
}

/**
 * Whether Home may say "Your ProPo plan has ended": the shop had a plan and
 * Shopify's own record now shows none. An inactive snapshot alone does not say
 * so (R219-6). It is also what an active subscription outside the catalog
 * leaves, and a "no plan" answer from a source that may not list the
 * subscription.
 */
export async function planHasLapsed(
  db: TenantDb,
  settings: EntitlementSnapshot | null,
): Promise<boolean> {
  if (!settings || settings.subscriptionActive) return false;
  if (snapshotPlanUnrecognized(settings) || !noPlanAnswerIsTrusted()) {
    return false;
  }
  return shopHadPlan(db);
}

async function readSnapshot(
  db: TenantDb,
  shop: string,
): Promise<EntitlementSnapshot | null> {
  return db.shopSettings.findUnique({
    where: { shop },
    select: {
      subscriptionActive: true,
      subscriptionPlan: true,
      subscriptionEndsAt: true,
      trialEndsAt: true,
    },
  });
}

/**
 * Requests that arrive together after a plan change all store the same
 * snapshot, and the database lets only some of them write the row. One that
 * lost has nothing left to do once the stored snapshot is the one it was
 * writing. If the row holds anything else the conflict is passed on, so a
 * request never reports a plan as stored that is not.
 */
async function updateSnapshot(
  db: TenantDb,
  shop: string,
  snapshot: EntitlementSnapshot,
  wasActive: boolean,
): Promise<void> {
  try {
    await db.shopSettings.update({
      where: { shop },
      data: { ...snapshot, ...hadPlanMark(snapshot, wasActive) },
    });
  } catch (error) {
    if (!isWriteConflict(error)) throw error;
    const current = await readSnapshot(db, shop);
    if (!current || !sameSnapshot(current, snapshot)) throw error;
  }
}

/**
 * Write-if-changed, safe for requests that arrive together. Creating the row:
 * when a concurrent request creates ShopSettings first, the unique violation
 * on `shop` falls back to an update instead of surfacing as a 500. Updating
 * it: see `updateSnapshot`.
 */
export async function persistEntitlementSnapshot(
  db: TenantDb,
  snapshot: EntitlementSnapshot,
): Promise<void> {
  const shop = db.authority.myshopifyDomain;
  const current = await readSnapshot(db, shop);

  if (current) {
    if (sameSnapshot(current, snapshot)) return;
    await updateSnapshot(db, shop, snapshot, current.subscriptionActive);
    return;
  }

  try {
    await db.shopSettings.create({
      data: { shop, ...snapshot, ...hadPlanMark(snapshot) },
    });
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
    // The request that created the row marked its own plan.
    await updateSnapshot(db, shop, snapshot, false);
  }
}

const NO_ACTIVE_PLAN_MESSAGE =
  "An active ProPo plan is required for this feature. You can choose a plan from Billing.";
const CAPABILITY_NOT_INCLUDED_MESSAGE =
  "Your current ProPo plan does not include this feature. You can change your plan from Billing.";

/** Header marking a 403 as an over-limit refusal (owner decision 4). */
export const PLAN_REFUSAL_HEADER = "X-ProPo-Plan-Refusal";

function planRequired(message: string, reason?: "over_limit"): Response {
  return new Response(message, {
    status: 403,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      ...(reason ? { [PLAN_REFUSAL_HEADER]: reason } : {}),
    },
  });
}

/**
 * Where the plan gate gets an Admin API client to read the plan again: the
 * request's own client, or a function that makes one only when it is needed
 * (POS requests build an offline client).
 */
export type PlanReadAdmin =
  AdminGraphQLClient | (() => Promise<AdminGraphQLClient>);

/** How long a page or a change waits for Shopify to re-read an ended plan. */
export const ENDED_PLAN_READ_TIMEOUT_MS = 5_000;

/**
 * Store what the gate's read found only if the stored plan is still the
 * ended one that read started from (R212-1). A webhook or another read can
 * store a newer plan while this one waits on Shopify, and a read that finishes
 * after its time limit still lands here, so a plain write could replace a
 * newer plan with an older answer. When the row changed, the stored plan
 * stands and is returned instead.
 */
async function storeIfUnchanged(
  db: TenantDb,
  expected: EntitlementSnapshot,
  next: EntitlementSnapshot,
): Promise<EntitlementSnapshot | null> {
  // No `shop` filter: the tenant scope binds the row by ownership, as the
  // first read finds it. A raw-variant `shop` text would otherwise never
  // match, and a renewed plan would stay refused (R227-1).
  const { count } = await db.shopSettings.updateMany({
    where: {
      subscriptionActive: expected.subscriptionActive,
      subscriptionPlan: expected.subscriptionPlan,
      subscriptionEndsAt: expected.subscriptionEndsAt,
      trialEndsAt: expected.trialEndsAt,
    },
    data: { ...next, ...hadPlanMark(next, expected.subscriptionActive) },
  });
  if (count > 0) return next;
  console.info(
    "[billing] the stored plan changed while the gate read it again; keeping the stored plan",
    { shopId: db.authority.shopId },
  );
  return readSnapshot(db, db.authority.myshopifyDomain);
}

/**
 * The stored plan the snapshot gate and the plan banners decide on.
 *
 * When it records an end that has passed and `admin` is given, the plan is
 * read from Shopify again first and that read is used (R180-5): Shopify sends
 * no webhook when a cancellation at the end of the cycle takes effect, and a
 * renewal whose webhook was lost would otherwise stay refused until someone
 * opens Billing, which POS staff cannot. The read stores what it finds, so
 * the next request sees a renewed plan or no plan and reads Shopify no more
 * (a subscription still listed past its end counts as no plan, R207-4). A
 * failed or slow read is logged and the stored plan decides. Requests of one
 * shop share the read in flight, including making its client, all under the
 * same time limit (R299-2, R299-5). After Shopify fails or does not answer
 * they decide on the stored plan for `ENDED_PLAN_READ_PAUSE_MS` before
 * reading again (R212-3). A client that cannot be made in time, and Shopify
 * refusing the session (401, 403), pause no one (R244-1, R299-1).
 */
export async function readPlanSnapshot(
  db: TenantDb,
  admin?: PlanReadAdmin,
): Promise<EntitlementSnapshot | null> {
  const stored = await db.shopSettings.findUnique({
    where: { shop: db.authority.myshopifyDomain },
    select: {
      subscriptionActive: true,
      subscriptionPlan: true,
      subscriptionEndsAt: true,
      trialEndsAt: true,
    },
  });
  if (!admin || !stored || !snapshotHasEnded(stored)) return stored;

  const { shopId } = db.authority;
  const earlier = endedPlanReads.get(shopId);
  if (earlier?.failedAt !== undefined) {
    if (Date.now() - earlier.failedAt < ENDED_PLAN_READ_PAUSE_MS) return stored;
    endedPlanReads.delete(shopId);
  }
  const shared =
    earlier?.read !== undefined
      ? earlier
      : startEndedPlanRead(db, admin, stored);
  try {
    return await withTimeout(shared.read, ENDED_PLAN_READ_TIMEOUT_MS);
  } catch (error) {
    // No client in time: the next request makes its own, and no one pauses.
    if (!shared.built) forget(shopId, shared.read);
    else if (pausesReads(error)) pauseAfter(shopId, shared.read);
    console.error(
      "[billing] reading an ended plan again failed:",
      describeFailure(error),
      { shopId },
    );
    return stored;
  }
}

/**
 * After a gate read of an ended plan fails or runs out of time, how long
 * this process decides on the stored plan without asking Shopify again
 * (R212-3). The shop is refused either way; the pause keeps its pages from
 * each waiting on Shopify while Shopify is down.
 */
export const ENDED_PLAN_READ_PAUSE_MS = 30_000;

/**
 * A gate read of an ended plan in flight. `built` turns true once its client
 * is made, so a failure after that is Shopify's, not the client's.
 */
type SharedRead = {
  read: Promise<EntitlementSnapshot | null>;
  built: boolean;
  failedAt?: undefined;
};

/**
 * Per shop, in this process: the gate read of an ended plan in flight, which
 * every request of that shop shares, or when the last one failed.
 */
const endedPlanReads = new Map<
  string,
  SharedRead | { read?: undefined; failedAt: number }
>();

function startEndedPlanRead(
  db: TenantDb,
  admin: PlanReadAdmin,
  stored: EntitlementSnapshot,
): SharedRead {
  const { shopId } = db.authority;
  const shared: SharedRead = {
    built: false,
    // Inside the chain: a builder that throws at once fails this read like
    // one that rejects (R244-4).
    read: Promise.resolve()
      .then(() => (typeof admin === "function" ? admin() : admin))
      .then((client) => {
        shared.built = true;
        return readShopEntitlements({ admin: client, db });
      })
      .then((entitlements) =>
        storeIfUnchanged(db, stored, entitlementSnapshot(entitlements)),
      ),
  };
  const { read } = shared;
  endedPlanReads.set(shopId, shared);
  // When the read lands, even after its waiters stopped waiting: a success
  // ends the shop's entry or its pause, so the next ended request reads
  // again; a failure pauses only if this read is still the shop's current
  // one. A newer read in flight is left alone.
  read.then(
    () => {
      const entry = endedPlanReads.get(shopId);
      if (!entry?.read || entry.read === read) endedPlanReads.delete(shopId);
    },
    (error: unknown) => {
      if (shared.built && pausesReads(error)) pauseAfter(shopId, read);
      else forget(shopId, read);
    },
  );
  return shared;
}

/**
 * Shopify down, throttling or not answering pauses the shop's reads. Shopify
 * refusing the request's session (401, 403) does not: the next request, with
 * its own session, reads again (R244-1). The embedded client throws these as
 * a `Response`, the offline client used for POS as `HttpResponseError`
 * (R299-1, R299-3).
 */
function pausesReads(error: unknown): boolean {
  const status =
    error instanceof Response
      ? error.status
      : error instanceof HttpResponseError
        ? error.response.code
        : undefined;
  return status !== 401 && status !== 403;
}

/** Ends the shop's entry if `read` is still the one in flight. */
function forget(
  shopId: string,
  read: Promise<EntitlementSnapshot | null>,
): void {
  if (endedPlanReads.get(shopId)?.read === read) endedPlanReads.delete(shopId);
}

/**
 * Starts the pause only while `read` is still the shop's read in flight: a
 * pause already running is not moved forward by a later waiter's time-out,
 * and a read that fails after its pause ended starts none (R244-3).
 */
function pauseAfter(
  shopId: string,
  read: Promise<EntitlementSnapshot | null>,
): void {
  if (endedPlanReads.get(shopId)?.read !== read) return;
  endedPlanReads.set(shopId, { failedAt: Date.now() });
}

/** Tests only: forget every shared read and pause. */
export function forgetEndedPlanReadsForTests(): void {
  endedPlanReads.clear();
}

/**
 * Gate for routes that still use the stored snapshot rather than
 * per-capability entitlements: throws a 403 unless the last snapshot recorded
 * an active plan whose recorded end has not passed (`snapshotAllowsChanges`).
 * Actions must call it too; hiding a form is not a gate. Pass `admin` so a
 * plan whose recorded end has passed is read again first (R180-5).
 *
 * It also refuses a shop over its plan's location or active variant limit
 * (owner decision 4, `planLimitRefusal`). `limits: false` skips only that
 * check, for an action that helps the shop get back within its plan, such
 * as a catalog sync.
 */
export async function requireActivePlanSnapshot(
  db: TenantDb,
  admin?: PlanReadAdmin,
  { limits = true }: { limits?: boolean } = {},
): Promise<void> {
  const settings = await readPlanSnapshot(db, admin);
  if (!snapshotAllowsChanges(settings)) {
    throw planRequired(
      settings?.subscriptionActive
        ? PLAN_ENDED_MESSAGE
        : NO_ACTIVE_PLAN_MESSAGE,
    );
  }
  if (!limits) return;
  const overLimit = await planLimitRefusal(db, settings);
  if (overLimit) throw planRequired(overLimit, "over_limit");
}

/**
 * Why a shop whose stored plan allows changes still cannot start new work:
 * it is over its plan's location or active variant limit (owner decision 4),
 * or null. A stored plan the catalog does not know has no limits to check.
 */
export async function planLimitRefusal(
  db: TenantDb,
  settings: EntitlementSnapshot | null,
): Promise<string | null> {
  const plan = findSelfServePlan(settings?.subscriptionPlan);
  if (!plan) return null;
  const breaches = await findPlanLimitBreaches(db, plan);
  return breaches.length > 0
    ? planLimitMessage(plan.displayName, breaches)
    : null;
}

/**
 * Home's warning for a shop that may still start new work but is close to
 * its plan's location or active variant limit, or null.
 */
export async function planLimitWarning(
  db: TenantDb,
  settings: EntitlementSnapshot | null,
): Promise<string | null> {
  const plan = findSelfServePlan(settings?.subscriptionPlan);
  if (!plan) return null;
  const { nearing } = await findPlanLimitStatus(db, plan);
  return nearing.length > 0
    ? planLimitWarningMessage(plan.displayName, nearing)
    : null;
}

/**
 * Server-side capability gate for loaders and actions. Throws a 403 Response;
 * hiding a button is not authorization. The app error boundary shows the
 * short plain-text body to the merchant (see lib/route-error.ts).
 */
export function requireCapability(
  entitlements: ShopEntitlements,
  capability: CapabilityKey,
): void {
  if (hasCapability(entitlements, capability)) return;

  throw planRequired(
    entitlements.state === "active"
      ? CAPABILITY_NOT_INCLUDED_MESSAGE
      : NO_ACTIVE_PLAN_MESSAGE,
  );
}

/**
 * The capability gate for a loader or export that only reads a shop's own
 * records. Without an active plan the records stay readable and exportable,
 * as on the other lapsed-plan pages (`PlanRequiredBanner` says so), so only
 * an active plan that leaves the capability out refuses it.
 * Every action that creates or changes something keeps
 * `requireCapabilityToStart`.
 */
export function requireCapabilityToRead(
  entitlements: ShopEntitlements,
  capability: CapabilityKey,
): void {
  if (entitlements.state === "active") requireCapability(entitlements, capability);
}

/**
 * The capability gate for an action that starts or changes work: as
 * `requireCapability`, and also refused while the shop is over its plan's
 * location or active variant limit (owner decision 4, R228-1). Loaders use
 * `requireCapabilityToRead`, so the records stay readable.
 */
export async function requireCapabilityToStart(
  db: TenantDb,
  entitlements: ShopEntitlements,
  capability: CapabilityKey,
): Promise<void> {
  requireCapability(entitlements, capability);
  const overLimit = await entitlementsOverLimit(db, entitlements);
  if (overLimit) throw planRequired(overLimit, "over_limit");
}

/**
 * What a page that stays readable without a plan tells its component, from
 * the entitlements it just read: whether its forms are locked (no active
 * plan, or over the plan's limits, the same rule as
 * `requireCapabilityToStart`), and what the plan banner needs to say why.
 * Unlike `readPlanAccess` (inventory writes), it needs no stored snapshot:
 * these pages have no in-progress document to finish after a plan ends.
 */
export async function pagePlanLock(
  db: TenantDb,
  entitlements: ShopEntitlements,
): Promise<{ locked: boolean; planEnded: boolean; overLimit: string | null }> {
  const overLimit =
    entitlements.state === "active" ? await entitlementsOverLimit(db, entitlements) : null;
  return {
    locked: entitlements.state !== "active" || overLimit !== null,
    planEnded: snapshotHasEnded(entitlementSnapshot(entitlements)),
    overLimit,
  };
}

/** `planLimitRefusal` for a page that already read the shop's entitlements. */
export function entitlementsOverLimit(
  db: TenantDb,
  entitlements: ShopEntitlements,
): Promise<string | null> {
  return planLimitRefusal(db, entitlementSnapshot(entitlements));
}
