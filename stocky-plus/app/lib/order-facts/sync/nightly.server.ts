/**
 * Nightly order-history reconcile (PR6 plan section 11; owner decision
 * 2026-12-11). Each shop gets one incremental reconcile a night, in its own
 * night: it reads the orders Shopify changed since the last complete run
 * (less an overlap; the first run reads the whole history window) and
 * applies them with the same applicator as webhooks, which heals webhooks
 * Shopify never delivered. A run longer than one attempt continues where the
 * last attempt stopped, and orders it cannot apply are left for the next
 * night instead of repeating the run. Shops are spread over two hours of their local night so
 * that shops in one time zone do not all start together.
 */
import { createHash } from "node:crypto";
import { localDateOf } from "../../analytics/shop-calendar";
import type { TenantAuthority } from "../../../tenant/authority.server";
import type { PendingReconcile } from "../../../jobs/queue.server";
import { ORDER_FACTS_NIGHTLY_MAX_ATTEMPTS } from "./constants";

/** Local hour the nightly window opens. */
export const NIGHTLY_RECONCILE_START_HOUR = 3;
/** Shops are spread over this many minutes after the window opens. */
export const NIGHTLY_RECONCILE_SPREAD_MINUTES = 120;
/**
 * A reconcile still in the way after this long has missed at least one night:
 * a worker may have died with it RUNNING (RISK_REGISTER R-196), or its retries
 * have backed off for hours. Nothing heals that on its own, so it is logged.
 * This covers the nightly reconcile only; R-196 itself (any job type left
 * RUNNING) is the job runner's to fix.
 */
export const NIGHTLY_RECONCILE_STALL_MS = 24 * 60 * 60_000;

/** Shop id to the local date its stall was logged: once a night per process. */
const stallLogged = new Map<string, string>();

export type NightlyShop = {
  shopId: string;
  myshopifyDomain: string;
  tenant: TenantAuthority;
};

export type NightlyReconcileDeps = {
  planShops: () => Promise<NightlyShop[]>;
  readTimeZone: (tenant: TenantAuthority) => Promise<string | null>;
  importSettled: (tenant: TenantAuthority) => Promise<boolean>;
  enqueue: (
    tenant: TenantAuthority,
    payload: Record<string, unknown>,
    options: { idempotencyKey: string; maxAttempts: number },
  ) => Promise<{
    enqueued: boolean;
    reason?: string;
    pending?: PendingReconcile;
  }>;
};

export type NightlyReconcileSummary = {
  shops: number;
  /** Reconciles created by this pass. */
  enqueued: number;
  /** Not yet this shop's time tonight, or already done for its night. */
  notDue: number;
  /** Time zone unknown, history not imported yet, or a reconcile already running. */
  waiting: number;
  /** Of `waiting`: blocked by a reconcile created more than a day ago. */
  stalled: number;
  failed: number;
};

/** Minutes after the window opens at which this shop's reconcile is due. */
export function nightlyOffsetMinutes(shopId: string): number {
  const digest = createHash("sha256").update(shopId).digest();
  return digest.readUInt32BE(0) % NIGHTLY_RECONCILE_SPREAD_MINUTES;
}

function minutesSinceLocalMidnight(now: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const hour = Number(parts.find((part) => part.type === "hour")?.value ?? "0");
  const minute = Number(
    parts.find((part) => part.type === "minute")?.value ?? "0",
  );
  return hour * 60 + minute;
}

/**
 * The shop-local date whose nightly reconcile is due at `now`, or null when
 * the shop's slot tonight has not come yet. Once due, it stays due for the
 * rest of that local day; the per-day key makes the reconcile happen once.
 */
export function dueNightlyDate(
  now: Date,
  timeZone: string,
  shopId: string,
): string | null {
  const dueAt =
    NIGHTLY_RECONCILE_START_HOUR * 60 + nightlyOffsetMinutes(shopId);
  if (minutesSinceLocalMidnight(now, timeZone) < dueAt) return null;
  return localDateOf(now, timeZone);
}

export function nightlyReconcileKey(shopId: string, localDate: string): string {
  return `order-facts-reconcile:nightly:${shopId}:${localDate}`;
}

export async function runNightlyOrderFactsReconcile(
  deps: NightlyReconcileDeps,
  now: Date = new Date(),
): Promise<NightlyReconcileSummary> {
  const summary: NightlyReconcileSummary = {
    shops: 0,
    enqueued: 0,
    notDue: 0,
    waiting: 0,
    stalled: 0,
    failed: 0,
  };
  for (const shop of await deps.planShops()) {
    summary.shops += 1;
    try {
      const timeZone = await deps.readTimeZone(shop.tenant);
      if (!timeZone) {
        summary.waiting += 1;
        continue;
      }
      const localDate = dueNightlyDate(now, timeZone, shop.shopId);
      if (!localDate) {
        summary.notDue += 1;
        continue;
      }
      if (!(await deps.importSettled(shop.tenant))) {
        summary.waiting += 1;
        continue;
      }
      const result = await deps.enqueue(
        shop.tenant,
        { reason: "nightly", mode: "incremental", localDate },
        {
          idempotencyKey: nightlyReconcileKey(shop.shopId, localDate),
          maxAttempts: ORDER_FACTS_NIGHTLY_MAX_ATTEMPTS,
        },
      );
      if (result.enqueued) {
        summary.enqueued += 1;
        stallLogged.delete(shop.shopId);
      } else if (result.reason === "already_created") {
        summary.notDue += 1;
      } else {
        summary.waiting += 1;
        if (result.pending && isStalled(result.pending, now)) {
          summary.stalled += 1;
          logStallOncePerNight(shop, localDate, result.pending);
        }
      }
    } catch (error) {
      summary.failed += 1;
      console.error(
        `Nightly order reconcile failed for ${shop.myshopifyDomain}:`,
        error instanceof Error ? error.message : error,
      );
    }
  }
  return summary;
}

function isStalled(pending: PendingReconcile, now: Date): boolean {
  return now.getTime() - pending.createdAt.getTime() > NIGHTLY_RECONCILE_STALL_MS;
}

function logStallOncePerNight(
  shop: NightlyShop,
  localDate: string,
  pending: PendingReconcile,
): void {
  if (stallLogged.get(shop.shopId) === localDate) return;
  stallLogged.set(shop.shopId, localDate);
  console.warn(
    `Nightly order reconcile for ${shop.myshopifyDomain} is blocked by job ${pending.jobId} (${pending.state}) created ${pending.createdAt.toISOString()}`,
  );
}
