/**
 * Read-only sync status for merchant-facing pages.
 *
 * Reads SyncHealth, SyncRun and DurableJob for the shop named by a branded
 * TenantAuthority and nothing else. The control-plane client is not tenant
 * scoped, so every query here filters on authority.shopId. Internal detail
 * (job IDs, failure summaries) stays in the control plane; callers get a
 * state, a reason code and a timestamp.
 */
import type { DurableJobState, SyncHealthState } from "@prisma/client";
import {
  assertTenantAuthority,
  type TenantAuthority,
} from "../tenant/authority.server";
import { getControlPlanePrisma } from "./control-plane-db.server";
import { lastInstalledAt } from "./last-installed";

/** Domains the catalog sync fills, in the order it runs them. */
export const CATALOG_SYNC_DOMAINS = [
  "locations",
  "catalog",
  "inventory_levels",
] as const;

const LAST_DOMAIN = "inventory_levels" satisfies (typeof CATALOG_SYNC_DOMAINS)[number];

export type CatalogSyncDomain = (typeof CATALOG_SYNC_DOMAINS)[number];

/** The one job type that fills every catalog domain (jobs/queue.server.ts). */
const CATALOG_SYNC_JOB_TYPE = "catalog-sync";

// RETRY_WAIT is included: a catalog sync waits in it between polls of
// Shopify's bulk export, so it is still working.
const UNFINISHED_JOB_STATES: ReadonlySet<DurableJobState> = new Set([
  "PENDING",
  "DISPATCH_LEASED",
  "ENQUEUED",
  "RUNNING",
  "RETRY_WAIT",
]);

export type SyncDomainStatus = {
  domain: CatalogSyncDomain;
  state: SyncHealthState;
  detailCode: string | null;
  lastSucceededAt: Date | null;
  /**
   * A catalog sync is queued or running and has not finished this domain.
   * SyncHealth is recomputed only when a domain is done, so it cannot say this.
   */
  syncing: boolean;
};

export async function readCatalogSyncStatus(
  authority: TenantAuthority,
): Promise<SyncDomainStatus[]> {
  assertTenantAuthority(authority);
  const prisma = getControlPlanePrisma();
  const shopId = authority.shopId;

  const [health, newestJob, lastSuccesses] = await Promise.all([
    prisma.syncHealth.findMany({
      where: { shopId, syncDomain: { in: [...CATALOG_SYNC_DOMAINS] } },
      select: { syncDomain: true, state: true, detailCode: true },
    }),
    prisma.durableJob.findFirst({
      where: { shopId, jobType: CATALOG_SYNC_JOB_TYPE },
      orderBy: { createdAt: "desc" },
      select: { createdAt: true, state: true, deadLetteredAt: true },
    }),
    Promise.all(
      CATALOG_SYNC_DOMAINS.map((syncDomain) =>
        prisma.syncRun.findFirst({
          where: { shopId, syncDomain, status: "SUCCEEDED" },
          orderBy: { createdAt: "desc" },
          select: { completedAt: true },
        }),
      ),
    ),
  ]);

  const syncIsUnderWay =
    newestJob !== null && UNFINISHED_JOB_STATES.has(newestJob.state);

  return CATALOG_SYNC_DOMAINS.map((domain, index) => {
    const row = health.find((h) => h.syncDomain === domain);
    const lastSucceededAt = lastSuccesses[index]?.completedAt ?? null;
    // The sync fills the domains one after another; a domain is done once it
    // has succeeded since the newest sync was requested. The last one is done
    // only when the job is: it still copies what the sync brought in.
    const doneSince =
      domain === LAST_DOMAIN ? newestJob?.deadLetteredAt : newestJob?.createdAt;
    const done =
      doneSince != null &&
      lastSucceededAt !== null &&
      lastSucceededAt >= doneSince;
    // SyncHealth keeps the state from the last time a sync step ended, and a
    // sync can also give up without one: in a crash, or on its last attempt.
    const gaveUp =
      newestJob?.state === "DEAD_LETTERED" && !done && row?.state !== "DISABLED";
    return {
      domain,
      state: gaveUp ? "FAILED" : (row?.state ?? "NEVER_STARTED"),
      detailCode: gaveUp ? "sync_gave_up" : (row?.detailCode ?? null),
      lastSucceededAt,
      syncing: syncIsUnderWay && !done,
    };
  });
}

/**
 * Whether the shop's locations and products have been read from Shopify once
 * since it was installed or last reinstalled. Work that looks records up in
 * them, such as an import, leaves out what has not arrived.
 *
 * - `under_way`: a catalog sync is queued or running and has not got that far.
 * - `stopped`: none is, so only a new sync brings them in.
 */
export type FirstCatalogSync = "done" | "under_way" | "stopped";

export async function readFirstCatalogSync(
  authority: TenantAuthority,
): Promise<FirstCatalogSync> {
  assertTenantAuthority(authority);
  const [shop, statuses] = await Promise.all([
    getControlPlanePrisma().shop.findUniqueOrThrow({
      where: { id: authority.shopId },
      select: { createdAt: true, reinstalledAt: true },
    }),
    readCatalogSyncStatus(authority),
  ]);
  const installedAt = lastInstalledAt(shop);
  const missing = statuses.filter(
    ({ domain, lastSucceededAt }) =>
      domain !== "inventory_levels" &&
      (lastSucceededAt === null || lastSucceededAt < installedAt),
  );
  if (missing.length === 0) return "done";
  return missing.some((status) => status.syncing) ? "under_way" : "stopped";
}

/** The job that imports a shop's order history, and later keeps it current. */
const ORDER_FACTS_SYNC_JOB_TYPE = "order-facts-sync";

/**
 * Whether the shop's order history is in. Sales reports read it, so they say
 * when it is still arriving instead of showing a partial picture as complete.
 *
 * - `importing`: an order sync is queued or running and none has finished yet.
 * - `ready`: an order sync has finished since the shop was installed or last
 *   reinstalled. A reinstall erases the imported orders, so a success from
 *   before it does not count. A later re-sync does not make the history
 *   "importing" again: the figures were already complete.
 * - `not_started`: no sync is queued and none has finished since then (none was
 *   requested, or every attempt ended in failure).
 */
export type OrderHistoryStatus = "importing" | "ready" | "not_started";

export async function readOrderHistoryStatus(
  authority: TenantAuthority,
): Promise<OrderHistoryStatus> {
  assertTenantAuthority(authority);
  const prisma = getControlPlanePrisma();
  const shopId = authority.shopId;

  const shop = await prisma.shop.findUnique({
    where: { id: shopId },
    select: { createdAt: true, reinstalledAt: true },
  });
  if (!shop) return "not_started";
  const importsSince = lastInstalledAt(shop);

  const [succeeded, unfinished] = await Promise.all([
    prisma.durableJob.findFirst({
      where: {
        shopId,
        jobType: ORDER_FACTS_SYNC_JOB_TYPE,
        state: "SUCCEEDED",
        createdAt: { gte: importsSince },
      },
      select: { id: true },
    }),
    prisma.durableJob.findFirst({
      where: {
        shopId,
        jobType: ORDER_FACTS_SYNC_JOB_TYPE,
        state: { in: [...UNFINISHED_JOB_STATES] },
      },
      select: { id: true },
    }),
  ]);
  if (succeeded) return "ready";
  return unfinished ? "importing" : "not_started";
}
