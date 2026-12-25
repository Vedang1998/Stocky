import {
  enqueueNightlyCatalogSync,
  enqueueOrderFactsHistory,
  enqueueOrderFactsReconcile,
  orderFactsImportSettled,
} from "../queue.server";
import { scheduleOrderHistoryImports } from "../../lib/order-facts/sync/history-schedule.server";
import { readOrderHistoryState } from "../../lib/order-facts/sync/history-state";
import { hasSkippedOrders } from "../../lib/order-facts/sync/skipped-orders";
import {
  runNightlyOrderFactsReconcile,
  type NightlyReconcileSummary,
} from "../../lib/order-facts/sync/nightly.server";
import type { TenantAuthority } from "../../tenant/authority.server";
import { readShopReportingProfile } from "../../tenant/bootstrap.server";
import { planPerShopSchedulerJobs } from "../../tenant/scheduler.server";
import { scheduleNightlyCatalogSyncs } from "./catalog-sync-nightly";

export const DEFAULT_ORDER_RECONCILE_CHECK_INTERVAL_MS = 10 * 60_000;

export function resolveOrderReconcileCheckIntervalMs(
  env: NodeJS.ProcessEnv = process.env,
): number {
  const raw = env.STOCKY_ORDER_RECONCILE_CHECK_INTERVAL_MS?.trim();
  if (!raw) return DEFAULT_ORDER_RECONCILE_CHECK_INTERVAL_MS;
  const value = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(value)) {
    throw new Error(
      "STOCKY_ORDER_RECONCILE_CHECK_INTERVAL_MS must be a whole number of milliseconds",
    );
  }
  return value;
}

const readTimeZone = async (tenant: TenantAuthority): Promise<string | null> =>
  (await readShopReportingProfile(tenant)).ianaTimezone ?? null;

export const runNightlyOrderReconcilePass =
  async (): Promise<NightlyReconcileSummary> => {
    const summary = await runNightlyOrderFactsReconcile({
      planShops: planPerShopSchedulerJobs,
      readTimeZone,
      importSettled: orderFactsImportSettled,
      enqueue: enqueueOrderFactsReconcile,
    });
    const imports = await scheduleOrderHistoryImports({
      planShops: planPerShopSchedulerJobs,
      readState: readOrderHistoryState,
      hasSkippedOrders,
      importSettled: orderFactsImportSettled,
      enqueue: enqueueOrderFactsHistory,
    });
    if (imports > 0) console.log(`Order history import: ${imports} shop(s) queued`);
    const syncs = await scheduleNightlyCatalogSyncs({
      planShops: planPerShopSchedulerJobs,
      readTimeZone,
      enqueue: enqueueNightlyCatalogSync,
    });
    if (syncs > 0) console.log(`Nightly catalog sync: ${syncs} shop(s) queued`);
    return summary;
  };

/**
 * Looks at every shop on each pass and creates the nightly order-history
 * reconcile and catalog sync for the shops whose slot has come (see
 * nightly.server.ts and catalog-sync-nightly.ts). Passes never overlap within
 * one process; across processes the per-day keys let only one of each a night
 * through.
 */
export function startNightlyOrderReconcileLoop(
  env: NodeJS.ProcessEnv = process.env,
  run: () => Promise<NightlyReconcileSummary> = runNightlyOrderReconcilePass,
): NodeJS.Timeout | null {
  const intervalMs = resolveOrderReconcileCheckIntervalMs(env);
  if (intervalMs === 0) {
    console.warn(
      "Nightly order reconcile is off (STOCKY_ORDER_RECONCILE_CHECK_INTERVAL_MS=0): webhooks Shopify did not deliver are not healed, products and stock are not read again at night, and orders older than the import at install are not filled in",
    );
    return null;
  }

  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    void run()
      .then((summary) => {
        if (summary.enqueued > 0 || summary.failed > 0) {
          console.log(
            `Nightly order reconcile: ${summary.enqueued} shop(s) queued, ${summary.waiting} waiting (${summary.stalled} blocked over a day), ${summary.failed} failed`,
          );
        }
      })
      .catch((error) => {
        console.error(
          "Nightly order reconcile pass failed:",
          error instanceof Error ? error.message : error,
        );
      })
      .finally(() => {
        running = false;
      });
  }, intervalMs);
  console.log(`Nightly order reconcile checked every ${intervalMs}ms`);
  return timer;
}
