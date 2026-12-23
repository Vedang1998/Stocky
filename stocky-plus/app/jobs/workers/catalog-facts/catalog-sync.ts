import type { SyncRun } from "@prisma/client";
import type { TenantAuthority } from "../../../tenant/authority.server";
import { getControlPlanePrisma } from "../../../sync/control-plane-db.server";
import {
  CATALOG_BULK_QUERY_NO_UNIT_COST,
  CATALOG_BULK_QUERY_WITH_UNIT_COST,
  INVENTORY_LEVEL_BULK_QUERY,
  chooseCatalogBulkQuery,
  preflightUnitCostCapability,
  readAllLocations,
  readBulkOperationById,
  readShopCurrencyCode,
  type CatalogAdminReadClient,
  type LocationRead,
  type UnitCostAccess,
} from "../../../lib/catalog-facts/admin-read";
import type { FullSyncCanonicalObservation } from "../../../lib/catalog-facts/apply/types";
import { applyParsedJsonlBatch } from "../../../lib/catalog-facts/ingest/apply-batch";
import {
  ProductCollectionAccumulator,
  replaceProductCollectionMemberships,
} from "../../../lib/catalog-facts/ingest/collection-memberships";
import {
  acknowledgeJsonlBatch,
  assertPolledBulkOperationMatches,
  attachBulkOperationGid,
  completeSyncRunAndCursor,
  markSyncRunPartialFailure,
  persistBulkCounts,
  persistBulkSubmitIntentAndFence,
  persistFullSyncFence,
  readResumePoint,
} from "../../../lib/catalog-facts/ingest/checkpoint";
import {
  fingerprintBulkQuery,
  readUnitCostProbeIdentity,
  recoverOrphanBulkOperation,
} from "../../../lib/catalog-facts/ingest/bulk-operation-recovery";
import { submitCatalogFactBulkOperation } from "../../../lib/catalog-facts/ingest/bulk-operation-submitter";
import { streamJsonlBatches } from "../../../lib/catalog-facts/ingest/jsonl-stream";
import type {
  JsonlBulkDomain,
  ParsedJsonlBatch,
} from "../../../lib/catalog-facts/ingest/types";
import { nominateAbsenceCandidates } from "./absence";
import { settleExistence } from "./absence-confirmation";
import { applyCanonicalObservationBatches } from "./canonical-batch";
import { reconcileCatalogDiagnostics } from "./diagnostic-reconciler";
import { fetchBulkResult } from "./bulk-result";
import { recoverPendingCompatibilityProjection } from "./projection";

const DOMAIN_ORDER = ["locations", "catalog", "inventory_levels"] as const;
type CatalogSyncDomain = (typeof DOMAIN_ORDER)[number];

export const BULK_POLL_INTERVAL_MS = 5_000;
/** Longest wait between two looks at an export Shopify is still writing. */
export const BULK_POLL_MAX_INTERVAL_MS = 30_000;
/**
 * Looks in a row at which an export had not grown before it counts as stuck,
 * about an hour. An export that keeps growing is waited for however long it
 * takes: Shopify itself ends one after ten days.
 */
export const BULK_POLL_MAX_ATTEMPTS = 120;
/** How long an export that was asked for may stay out of sight. */
export const BULK_POLL_WALL_CLOCK_MAX_MS = 600_000;

/**
 * How long one attempt works before it steps aside. The next attempt continues
 * at the same place, so the size of a store decides how many attempts its sync
 * takes, not whether it finishes, and other shops get their turn in between.
 */
export const SYNC_ATTEMPT_WORK_MS = 30_000;

/**
 * A sync that was given a turn lets waiting webhooks go first for this long
 * after its own last work. Then it works for one attempt anyway, so webhooks
 * that keep coming cannot make it step aside at every turn.
 */
export const WEBHOOK_PREFERENCE_MS = 30_000;

export type CatalogSyncStepResult =
  | { status: "SUCCEEDED" }
  | { status: "CONTINUE"; backoffMs: number; reason: string }
  | { status: "PARTIAL_FAILURE"; reason: string };

async function assertProcessingEnabled(
  authority: TenantAuthority,
): Promise<void> {
  const shop = await getControlPlanePrisma().shop.findUnique({
    where: { id: authority.shopId },
    select: { myshopifyDomain: true, processingEnabled: true },
  });
  if (
    !shop?.processingEnabled ||
    shop.myshopifyDomain !== authority.myshopifyDomain
  ) {
    throw new Error("shop_processing_disabled");
  }
}

/** Asked before every batch is stored: the shop is still active and the job still ours. */
async function assertMayGoOn(input: {
  authority: TenantAuthority;
  signal?: AbortSignal;
}): Promise<void> {
  input.signal?.throwIfAborted();
  await assertProcessingEnabled(input.authority);
}

type DomainRunKey = {
  authority: TenantAuthority;
  domain: CatalogSyncDomain;
  correlationId: string;
};

function latestDomainRun(input: DomainRunKey): Promise<SyncRun | null> {
  return getControlPlanePrisma().syncRun.findFirst({
    where: {
      shopId: input.authority.shopId,
      syncDomain: input.domain,
      correlationId: input.correlationId,
    },
    orderBy: { createdAt: "desc" },
  });
}

function isUnfinished(run: SyncRun | null): run is SyncRun {
  return run?.status === "PENDING" || run?.status === "RUNNING";
}

/** The run to continue, or a new one when the last one failed. */
async function domainRun(
  input: DomainRunKey,
  latest: SyncRun | null,
): Promise<SyncRun> {
  if (isUnfinished(latest)) return latest;
  return getControlPlanePrisma().syncRun.create({
    data: {
      shopId: input.authority.shopId,
      syncDomain: input.domain,
      source: "catalog-facts-v1",
      status: "PENDING",
      correlationId: input.correlationId,
      startedAt: new Date(),
    },
  });
}

function mapLocation(
  authority: TenantAuthority,
  location: LocationRead,
  input: {
    syncRunId: string;
    durableJobId: string;
    fenceGeneration: bigint;
    observedAt: Date;
  },
): FullSyncCanonicalObservation {
  return {
    observationKind: "full_sync",
    identity: {
      shopId: authority.shopId,
      resourceKind: "Location",
      shopifyGid: location.id,
    },
    existenceKind: "LIVE_FULL_SYNC_PRESENT",
    existenceObservedAt: input.observedAt,
    shopifyCreatedAt: new Date(location.shopifyCreatedAt),
    shopifyUpdatedAt: new Date(location.shopifyUpdatedAt),
    shopifyLegacyResourceId: location.legacyResourceId,
    sourceKind: "FULL_SYNC",
    lastDurableJobId: input.durableJobId,
    lastSyncRunId: input.syncRunId,
    fenceGeneration: input.fenceGeneration,
    epochId: input.syncRunId,
    attributes: {
      name: location.name,
      isActive: location.isActive,
      deactivatedAt:
        location.deactivatedAt == null
          ? null
          : new Date(location.deactivatedAt),
      fulfillsOnlineOrders: location.fulfillsOnlineOrders,
      shipsInventory: location.shipsInventory,
      isFulfillmentService: location.isFulfillmentService,
      hasActiveInventory: location.hasActiveInventory,
      address1: location.address1,
      city: location.city,
      provinceCode: location.provinceCode,
      countryCode: location.countryCode,
      zip: location.zip,
    },
  };
}

async function runLocations(input: {
  authority: TenantAuthority;
  admin: CatalogAdminReadClient;
  run: SyncRun;
  durableJobId: string;
  canonicalBatchSize: number;
  canonicalConcurrency: number;
  signal?: AbortSignal;
}): Promise<CatalogSyncStepResult> {
  const fence =
    input.run.fenceGeneration == null
      ? await persistFullSyncFence({
          shopId: input.authority.shopId,
          syncRunId: input.run.id,
        })
      : {
          fenceGeneration: input.run.fenceGeneration,
          fenceAt: input.run.fenceAt ?? new Date(),
        };
  try {
    const locations = await readAllLocations(input.admin);
    const observations = locations.map((location) =>
      mapLocation(input.authority, location, {
        syncRunId: input.run.id,
        durableJobId: input.durableJobId,
        fenceGeneration: fence.fenceGeneration,
        observedAt: new Date(),
      }),
    );
    const results = await applyCanonicalObservationBatches({
      authority: input.authority,
      observations,
      batchSize: input.canonicalBatchSize,
      configuredWorstCaseConcurrentCanonicalTransactions:
        input.canonicalConcurrency,
      assertProcessingEnabled: () => assertMayGoOn(input),
      project: false,
    });
    await nominateAbsenceCandidates({
      authority: input.authority,
      domain: "locations",
      epochId: input.run.id,
      fenceGeneration: fence.fenceGeneration,
    });
    await completeSyncRunAndCursor({
      shopId: input.authority.shopId,
      syncRunId: input.run.id,
      syncDomain: "locations",
      examinedCount: locations.length,
      appliedCount: results.filter((result) => result.outcome === "applied")
        .length,
      skippedCount: results.filter((result) => result.outcome === "noop")
        .length,
    });
    return { status: "SUCCEEDED" };
  } catch (error) {
    input.signal?.throwIfAborted();
    await markSyncRunPartialFailure({
      shopId: input.authority.shopId,
      syncRunId: input.run.id,
      errorCode: "locations_incomplete",
      failureSummary: error instanceof Error ? error.message : String(error),
    });
    return { status: "PARTIAL_FAILURE", reason: "locations_incomplete" };
  }
}

async function chooseCatalogQuery(
  admin: CatalogAdminReadClient,
  persistedShape: string | null,
): Promise<{
  query: string;
  shape: "with-unitCost" | "no-unitCost";
  unitCostAccess: UnitCostAccess;
  unitCostSelected: boolean;
}> {
  if (persistedShape === "with-unitCost" || persistedShape === "no-unitCost") {
    return {
      query:
        persistedShape === "with-unitCost"
          ? CATALOG_BULK_QUERY_WITH_UNIT_COST
          : CATALOG_BULK_QUERY_NO_UNIT_COST,
      shape: persistedShape,
      unitCostAccess:
        persistedShape === "with-unitCost" ? "PRESENT" : "QUERY_ERROR_ISOLATED",
      unitCostSelected: persistedShape === "with-unitCost",
    };
  }
  const probe = await readUnitCostProbeIdentity(admin);
  if (!probe) {
    return {
      query: CATALOG_BULK_QUERY_NO_UNIT_COST,
      shape: "no-unitCost",
      unitCostAccess: "QUERY_ERROR_ISOLATED",
      unitCostSelected: false,
    };
  }
  const preflight = await preflightUnitCostCapability(admin, probe);
  const selected = chooseCatalogBulkQuery(preflight);
  return {
    query: selected.document,
    shape: selected.shape,
    unitCostAccess: preflight.unitCostAccess,
    unitCostSelected: selected.shape === "with-unitCost",
  };
}

/** Records one more look for an export that is not visible yet, within limits. */
async function mayWaitForExport(run: SyncRun): Promise<boolean> {
  const elapsed =
    Date.now() -
    (run.bulkSubmitIntentAt ?? run.startedAt ?? run.createdAt).getTime();
  if (
    run.examinedCount >= BULK_POLL_MAX_ATTEMPTS ||
    elapsed >= BULK_POLL_WALL_CLOCK_MAX_MS
  ) {
    return false;
  }
  await setIdlePolls(run, run.examinedCount + 1);
  return true;
}

/**
 * How long to wait before looking again at an export Shopify is writing, or
 * null when it has stopped growing. While an export runs, `examinedCount`
 * holds the looks in a row that found it no larger.
 */
async function nextPollDelay(
  run: SyncRun,
  snapshot: { objectCount: string | null; rootObjectCount: string | null },
): Promise<number | null> {
  const grew =
    snapshot.objectCount != null &&
    snapshot.objectCount !== run.bulkObjectCount;
  const idlePolls = grew ? 0 : run.examinedCount;
  if (idlePolls >= BULK_POLL_MAX_ATTEMPTS) return null;
  if (grew) {
    await persistBulkCounts({
      shopId: run.shopId,
      syncRunId: run.id,
      bulkOperationGid: run.bulkOperationGid!,
      objectCount: snapshot.objectCount,
      rootObjectCount: snapshot.rootObjectCount,
    });
  }
  await setIdlePolls(run, idlePolls + 1);
  return Math.min(
    BULK_POLL_INTERVAL_MS * (idlePolls + 1),
    BULK_POLL_MAX_INTERVAL_MS,
  );
}

async function setIdlePolls(run: SyncRun, idlePolls: number): Promise<void> {
  await getControlPlanePrisma().syncRun.updateMany({
    where: { id: run.id, shopId: run.shopId },
    data: { examinedCount: idlePolls },
  });
}

/** Ways a read can break off that say nothing against the export itself. */
const INTERRUPTIONS: ReadonlySet<string> = new Set([
  "stream_aborted",
  "batch_apply_failed",
]);

function countOutcome(
  results: ReadonlyArray<{ outcome: string }>,
  outcome: "applied" | "noop",
): number {
  return results.filter((result) => result.outcome === outcome).length;
}

async function runBulkDomain(input: {
  authority: TenantAuthority;
  admin: CatalogAdminReadClient;
  run: SyncRun;
  domain: JsonlBulkDomain;
  durableJobId: string;
  canonicalBatchSize: number;
  canonicalConcurrency: number;
  workMs: number;
  signal?: AbortSignal;
}): Promise<CatalogSyncStepResult> {
  const prisma = getControlPlanePrisma();
  const choice =
    input.domain === "catalog"
      ? await chooseCatalogQuery(input.admin, input.run.cursorBefore)
      : {
          query: INVENTORY_LEVEL_BULK_QUERY,
          shape: "inventory-levels" as const,
          unitCostAccess: "QUERY_ERROR_ISOLATED" as UnitCostAccess,
          unitCostSelected: false,
        };
  let run = input.run;

  if (!run.bulkOperationGid && !run.bulkSubmitIntentAt) {
    const fingerprint = fingerprintBulkQuery({
      query: choice.query,
      shopId: input.authority.shopId,
    });
    await prisma.syncRun.updateMany({
      where: { id: run.id, shopId: input.authority.shopId },
      data: { cursorBefore: choice.shape },
    });
    await persistBulkSubmitIntentAndFence({
      shopId: input.authority.shopId,
      syncRunId: run.id,
      bulkQueryFingerprint: fingerprint,
    });
    const submitted = await submitCatalogFactBulkOperation(
      input.admin,
      choice.query,
    );
    await attachBulkOperationGid({
      shopId: input.authority.shopId,
      syncRunId: run.id,
      bulkOperationGid: submitted.id,
    });
    return {
      status: "CONTINUE",
      backoffMs: BULK_POLL_INTERVAL_MS,
      reason: "bulk_submitted",
    };
  }

  if (!run.bulkOperationGid) {
    if (!run.bulkSubmitIntentAt || !run.bulkQueryFingerprint) {
      await markSyncRunPartialFailure({
        shopId: input.authority.shopId,
        syncRunId: run.id,
        errorCode: "bulk_submit_intent_incomplete",
        failureSummary: "Bulk submit intent is missing recovery identity",
      });
      return {
        status: "PARTIAL_FAILURE",
        reason: "bulk_submit_intent_incomplete",
      };
    }
    const recovered = await recoverOrphanBulkOperation(input.admin, {
      shopId: input.authority.shopId,
      bulkSubmitIntentAt: run.bulkSubmitIntentAt,
      bulkQueryFingerprint: run.bulkQueryFingerprint,
    });
    if (recovered.status === "ADOPTED") {
      await attachBulkOperationGid({
        shopId: input.authority.shopId,
        syncRunId: run.id,
        bulkOperationGid: recovered.bulkOperationGid,
      });
      return {
        status: "CONTINUE",
        backoffMs: BULK_POLL_INTERVAL_MS,
        reason: "orphan_bulk_adopted",
      };
    }
    if (recovered.status === "WAIT" && (await mayWaitForExport(run))) {
      return {
        status: "CONTINUE",
        backoffMs: BULK_POLL_INTERVAL_MS,
        reason: "orphan_bulk_wait",
      };
    }
    await markSyncRunPartialFailure({
      shopId: input.authority.shopId,
      syncRunId: run.id,
      errorCode: "orphan_bulk_unproven",
      failureSummary: `Orphan BulkOperation recovery ${recovered.status}`,
    });
    return { status: "PARTIAL_FAILURE", reason: "orphan_bulk_unproven" };
  }

  const polled = await readBulkOperationById(input.admin, run.bulkOperationGid);
  if (!polled) {
    if (await mayWaitForExport(run)) {
      return {
        status: "CONTINUE",
        backoffMs: BULK_POLL_INTERVAL_MS,
        reason: "bulk_not_visible",
      };
    }
    await markSyncRunPartialFailure({
      shopId: input.authority.shopId,
      syncRunId: run.id,
      errorCode: "bulk_poll_exhausted",
      failureSummary:
        "BulkOperation did not become visible within poll ceiling",
    });
    return { status: "PARTIAL_FAILURE", reason: "bulk_poll_exhausted" };
  }
  assertPolledBulkOperationMatches(run.bulkOperationGid, polled.snapshot.id);
  if (
    polled.snapshot.status === "CREATED" ||
    polled.snapshot.status === "RUNNING" ||
    polled.snapshot.status === "CANCELING"
  ) {
    const backoffMs = await nextPollDelay(run, polled.snapshot);
    if (backoffMs !== null) {
      return { status: "CONTINUE", backoffMs, reason: "bulk_running" };
    }
  }

  if (!polled.canonicalSuccessEligible || !polled.snapshot.url) {
    await persistBulkCounts({
      shopId: input.authority.shopId,
      syncRunId: run.id,
      bulkOperationGid: run.bulkOperationGid,
      objectCount: polled.snapshot.objectCount,
      rootObjectCount: polled.snapshot.rootObjectCount,
    });
    await markSyncRunPartialFailure({
      shopId: input.authority.shopId,
      syncRunId: run.id,
      errorCode: "bulk_not_complete",
      failureSummary: `BulkOperation status=${polled.snapshot.status}; partial data is never canonical completion`,
    });
    return { status: "PARTIAL_FAILURE", reason: "bulk_not_complete" };
  }

  await persistBulkCounts({
    shopId: input.authority.shopId,
    syncRunId: run.id,
    bulkOperationGid: run.bulkOperationGid!,
    objectCount: polled.snapshot.objectCount,
    rootObjectCount: polled.snapshot.rootObjectCount,
  });
  run = (await prisma.syncRun.findUnique({ where: { id: run.id } }))!;
  const checkpoint = run.jsonlCommittedLineOrdinal ?? 0;
  const currencyCode =
    input.domain === "catalog"
      ? await readShopCurrencyCode(input.admin)
      : "USD";
  if (!currencyCode) {
    await markSyncRunPartialFailure({
      shopId: input.authority.shopId,
      syncRunId: run.id,
      errorCode: "shop_currency_missing",
      failureSummary: "Shop currency is required for exact Money facts",
    });
    return { status: "PARTIAL_FAILURE", reason: "shop_currency_missing" };
  }

  const result = await fetchBulkResult(
    polled.snapshot.url,
    readResumePoint(run),
  );
  if (!result.ok) {
    // Shopify signs a new address at the next look, so a busy or broken file
    // host is asked again. Only a refusal means this file cannot be had.
    if (result.transient) {
      return { status: "PARTIAL_FAILURE", reason: "bulk_result_unavailable" };
    }
    await markSyncRunPartialFailure({
      shopId: input.authority.shopId,
      syncRunId: run.id,
      errorCode: "bulk_result_unavailable",
      failureSummary: `Bulk result HTTP ${result.httpStatus}`,
    });
    return { status: "PARTIAL_FAILURE", reason: "bulk_result_unavailable" };
  }

  const collections = new ProductCollectionAccumulator();
  let movedOn = false;
  // The time is counted from the first new batch. An export without a saved
  // place is read again from its first line, and a long way back to where the
  // last attempt stopped must not use up the time for what comes after it.
  let pauseAt = Infinity;
  const streamed = await streamJsonlBatches({
    domain: input.domain,
    source: result.source,
    resumeFrom: result.resumeFrom,
    expectedObjectCount: polled.snapshot.objectCount,
    expectedRootObjectCount: polled.snapshot.rootObjectCount,
    shouldPause: () => Date.now() >= pauseAt,
    onBatch: async (batch, resumePoint) => {
      input.signal?.throwIfAborted();
      const completeSets =
        input.domain === "catalog" ? collections.accept(batch.lines) : [];
      if (batch.endLineOrdinal <= checkpoint) {
        for (const set of completeSets) {
          await replaceProductCollectionMemberships(input.authority, set);
        }
        return;
      }
      if (!movedOn) pauseAt = Date.now() + input.workMs;
      const effectiveBatch: ParsedJsonlBatch =
        checkpoint >= batch.startLineOrdinal
          ? {
              startLineOrdinal: checkpoint + 1,
              endLineOrdinal: batch.endLineOrdinal,
              lines: batch.lines.filter((line) => line.ordinal > checkpoint),
            }
          : batch;
      const applied = await applyParsedJsonlBatch({
        authority: input.authority,
        domain: input.domain,
        batch: effectiveBatch,
        syncRunId: run.id,
        bulkOperationGid: run.bulkOperationGid!,
        fenceGeneration: run.fenceGeneration!,
        durableJobId: input.durableJobId,
        observedAt: new Date(),
        currencyCode,
        unitCostAccess: choice.unitCostAccess,
        unitCostSelected: choice.unitCostSelected,
        canonicalIdentitiesPerTransaction: input.canonicalBatchSize,
        configuredWorstCaseConcurrentCanonicalTransactions:
          input.canonicalConcurrency,
        assertProcessingEnabled: () => assertMayGoOn(input),
      });
      for (const set of completeSets) {
        await replaceProductCollectionMemberships(input.authority, set);
      }
      await acknowledgeJsonlBatch({
        shopId: input.authority.shopId,
        syncRunId: run.id,
        bulkOperationGid: run.bulkOperationGid!,
        endLineOrdinal: batch.endLineOrdinal,
        resumePoint,
        appliedCount: countOutcome(applied.results, "applied"),
        skippedCount: countOutcome(applied.results, "noop"),
      });
      movedOn = true;
    },
  });

  // The run now belongs to the worker that took the job over: nothing about
  // this read may be written to it.
  input.signal?.throwIfAborted();
  if (streamed.status === "PAUSED") {
    return { status: "CONTINUE", backoffMs: 1, reason: "export_partly_read" };
  }
  if (
    streamed.status === "PARTIAL_FAILURE" &&
    INTERRUPTIONS.has(streamed.failureCode)
  ) {
    // The run and its export stay as they are, so the next attempt reads on
    // from the last applied line. Work done since the last one is progress,
    // not a failure.
    return movedOn
      ? {
          status: "CONTINUE",
          backoffMs: BULK_POLL_INTERVAL_MS,
          reason: streamed.failureCode,
        }
      : {
          status: "PARTIAL_FAILURE",
          reason: `${streamed.failureCode}: ${streamed.failureSummary}`,
        };
  }

  await persistBulkCounts({
    shopId: input.authority.shopId,
    syncRunId: run.id,
    bulkOperationGid: run.bulkOperationGid!,
    objectCount: polled.snapshot.objectCount,
    rootObjectCount: polled.snapshot.rootObjectCount,
    streamedObjectCount: streamed.streamedObjectCount,
    streamedRootObjectCount: streamed.streamedRootObjectCount,
  });
  if (streamed.status !== "COMPLETE") {
    collections.discardIncompleteStream();
    await markSyncRunPartialFailure({
      shopId: input.authority.shopId,
      syncRunId: run.id,
      errorCode: streamed.failureCode,
      failureSummary: streamed.failureSummary,
      streamedObjectCount: streamed.streamedObjectCount,
      streamedRootObjectCount: streamed.streamedRootObjectCount,
    });
    return { status: "PARTIAL_FAILURE", reason: streamed.failureCode };
  }
  if (input.domain === "catalog") {
    for (const set of collections.finishCompleteStream()) {
      await replaceProductCollectionMemberships(input.authority, set);
    }
  }
  await nominateAbsenceCandidates({
    authority: input.authority,
    domain: input.domain,
    epochId: run.id,
    fenceGeneration: run.fenceGeneration!,
  });
  await completeSyncRunAndCursor({
    shopId: input.authority.shopId,
    syncRunId: run.id,
    syncDomain: input.domain,
    examinedCount: streamed.lastParsedLineOrdinal,
  });
  return { status: "SUCCEEDED" };
}

/**
 * Removes what these syncs did not see and Shopify no longer has. Returns null
 * once nothing is left.
 */
async function settleMissing(
  input: Omit<DomainRunKey, "domain"> & {
    admin: CatalogAdminReadClient;
    durableJobId: string;
    canonicalBatchSize: number;
    canonicalConcurrency: number;
    deadline: number;
    signal?: AbortSignal;
  },
  domains: readonly CatalogSyncDomain[],
): Promise<CatalogSyncStepResult | null> {
  for (const domain of domains) {
    const run = await latestDomainRun({ ...input, domain });
    if (run?.status !== "SUCCEEDED" || run.fenceGeneration == null) continue;
    const { finished } = await settleExistence({
      ...input,
      domain,
      epochId: run.id,
      fenceGeneration: run.fenceGeneration,
      assertMayGoOn: () => assertMayGoOn(input),
    });
    if (!finished) {
      return {
        status: "CONTINUE",
        backoffMs: 1,
        reason: "deletions_continue",
      };
    }
  }
  return null;
}

/**
 * Copies what the sync brought in to the tables the rest of ProPo reads.
 * Returns null once nothing is left.
 */
async function copyPendingFacts(input: {
  authority: TenantAuthority;
  deadline: number;
  through: "variants" | "levels";
  signal?: AbortSignal;
}): Promise<CatalogSyncStepResult | null> {
  const { finished } = await recoverPendingCompatibilityProjection(input);
  return finished
    ? null
    : { status: "CONTINUE", backoffMs: 1, reason: "projection_continues" };
}

export async function runCatalogFactsSyncStep(input: {
  authority: TenantAuthority;
  admin: CatalogAdminReadClient;
  durableJobId: string;
  correlationId: string;
  canonicalBatchSize: number;
  canonicalConcurrency: number;
  workMs?: number;
  signal?: AbortSignal;
}): Promise<CatalogSyncStepResult> {
  await assertProcessingEnabled(input.authority);
  if (await webhooksGoFirst(input)) return WEBHOOKS_FIRST;
  const workMs = input.workMs ?? SYNC_ATTEMPT_WORK_MS;
  const deadline = Date.now() + workMs;

  for (const domain of DOMAIN_ORDER) {
    input.signal?.throwIfAborted();
    const latest = await latestDomainRun({ ...input, domain });
    if (latest?.status === "SUCCEEDED") continue;
    if (domain === "inventory_levels" && !isUnfinished(latest)) {
      // Products show up, and deleted ones go, while the much longer stock
      // export is still running.
      const deleting = await settleMissing({ ...input, deadline }, [
        "locations",
        "catalog",
      ]);
      if (deleting) return deleting;
      const unfinished = await copyPendingFacts({
        authority: input.authority,
        signal: input.signal,
        deadline,
        through: "variants",
      });
      if (unfinished) return unfinished;
      await reconcileCatalogDiagnostics(input.authority, "locations");
      await reconcileCatalogDiagnostics(input.authority, "catalog");
    }
    const run = await domainRun({ ...input, domain }, latest);
    const result =
      domain === "locations"
        ? await runLocations({ ...input, run })
        : await runBulkDomain({ ...input, run, domain, workMs });
    if (result.status === "PARTIAL_FAILURE") {
      await reconcileCatalogDiagnostics(input.authority, domain);
    }
    if (result.status !== "SUCCEEDED") return result;
  }

  const deleting = await settleMissing({ ...input, deadline }, [
    "inventory_levels",
  ]);
  if (deleting) return deleting;
  const unfinished = await copyPendingFacts({
    authority: input.authority,
    signal: input.signal,
    deadline,
    through: "levels",
  });
  if (unfinished) return unfinished;
  for (const domain of DOMAIN_ORDER) {
    await reconcileCatalogDiagnostics(input.authority, domain);
  }
  return { status: "SUCCEEDED" };
}

const WEBHOOKS_FIRST: CatalogSyncStepResult = {
  status: "CONTINUE",
  backoffMs: BULK_POLL_INTERVAL_MS,
  reason: "webhook_backlog_preferred",
};

async function webhooksGoFirst(input: {
  authority: TenantAuthority;
  durableJobId: string;
  correlationId: string;
}): Promise<boolean> {
  const { shopId } = input.authority;
  if (!(await hasWebhookClassBacklog(shopId))) return false;
  const prisma = getControlPlanePrisma();
  const [lastWork, job] = await Promise.all([
    prisma.syncRun.findFirst({
      where: { shopId, correlationId: input.correlationId },
      orderBy: { updatedAt: "desc" },
      select: { updatedAt: true },
    }),
    prisma.durableJob.findFirst({
      where: { id: input.durableJobId, shopId },
      select: { createdAt: true },
    }),
  ]);
  const since = lastWork?.updatedAt ?? job?.createdAt;
  return !since || Date.now() - since.getTime() < WEBHOOK_PREFERENCE_MS;
}

export async function hasWebhookClassBacklog(shopId: string): Promise<boolean> {
  return (
    (await getControlPlanePrisma().durableJob.count({
      where: {
        shopId,
        jobType: { startsWith: "webhook:" },
        state: { in: ["PENDING", "RETRY_WAIT", "DISPATCH_LEASED"] },
        NOT: { jobType: "webhook:bulk_operations/finish" },
      },
    })) > 0
  );
}

export async function runInventoryStateReconcileStep(input: {
  authority: TenantAuthority;
  admin: CatalogAdminReadClient;
  durableJobId: string;
  correlationId: string;
  canonicalBatchSize: number;
  canonicalConcurrency: number;
  workMs?: number;
  signal?: AbortSignal;
}): Promise<CatalogSyncStepResult> {
  await assertProcessingEnabled(input.authority);
  if (await webhooksGoFirst(input)) return WEBHOOKS_FIRST;
  const workMs = input.workMs ?? SYNC_ATTEMPT_WORK_MS;
  const deadline = Date.now() + workMs;
  const domain = "inventory_levels" as const;
  const latest = await latestDomainRun({ ...input, domain });
  if (latest?.status !== "SUCCEEDED") {
    const result = await runBulkDomain({
      ...input,
      run: await domainRun({ ...input, domain }, latest),
      domain,
      workMs,
    });
    if (result.status !== "SUCCEEDED") return result;
  }
  const deleting = await settleMissing({ ...input, deadline }, [
    "inventory_levels",
  ]);
  if (deleting) return deleting;
  const unfinished = await copyPendingFacts({
    authority: input.authority,
    signal: input.signal,
    deadline,
    through: "levels",
  });
  if (unfinished) return unfinished;
  await reconcileCatalogDiagnostics(input.authority, domain);
  return { status: "SUCCEEDED" };
}
