import type { Prisma, PrismaClient, SyncRun } from "@prisma/client";
import { getControlPlanePrisma } from "../../../sync/control-plane-db.server";
import type { JsonlResumePoint } from "./types";

type ControlPlaneClient = Pick<
  PrismaClient,
  "$transaction" | "syncRun" | "syncCursor" | "shop"
>;

export class JsonlCheckpointError extends Error {
  constructor(
    readonly code:
      | "sync_run_missing"
      | "shop_processing_disabled"
      | "bulk_operation_gid_mismatch"
      | "checkpoint_ordinal_invalid"
      | "checkpoint_regression"
      | "bulk_submit_already_intended",
    message: string,
  ) {
    super(message);
    this.name = "JsonlCheckpointError";
  }
}

function requireOrdinal(ordinal: number): void {
  if (!Number.isSafeInteger(ordinal) || ordinal < 1) {
    throw new JsonlCheckpointError(
      "checkpoint_ordinal_invalid",
      "JSONL checkpoint ordinal must be a 1-based safe integer",
    );
  }
}

/**
 * The saved resume point of an export, or null to read it from the start. A
 * point is only good for the export it was saved with, and never lies past the
 * last applied line.
 */
export function readResumePoint(
  run: Pick<
    SyncRun,
    "cursorAfter" | "bulkOperationGid" | "jsonlCommittedLineOrdinal"
  >,
): JsonlResumePoint | null {
  if (!run.cursorAfter || run.jsonlCommittedLineOrdinal == null) return null;
  let saved: unknown;
  try {
    saved = JSON.parse(run.cursorAfter);
  } catch {
    return null;
  }
  if (typeof saved !== "object" || saved === null) return null;
  const point = saved as Record<string, unknown>;
  const { byteOffset, lines, roots } = point;
  if (
    point.bulkOperationGid !== run.bulkOperationGid ||
    !isCount(byteOffset) ||
    !isCount(lines) ||
    !isCount(roots) ||
    roots > lines ||
    lines > run.jsonlCommittedLineOrdinal
  ) {
    return null;
  }
  return { byteOffset, lines, roots };
}

function isCount(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

async function lockSyncRun(
  tx: Prisma.TransactionClient,
  syncRunId: string,
  shopId: string,
): Promise<SyncRun> {
  const rows = await tx.$queryRaw<SyncRun[]>`
    SELECT * FROM "SyncRun"
    WHERE id = ${syncRunId} AND "shopId" = ${shopId}
    FOR UPDATE
  `;
  if (rows.length !== 1) {
    throw new JsonlCheckpointError(
      "sync_run_missing",
      "SyncRun checkpoint row is missing",
    );
  }
  return rows[0]!;
}

async function requireProcessingEnabled(
  tx: Prisma.TransactionClient,
  shopId: string,
): Promise<void> {
  const shop = await tx.shop.findUnique({
    where: { id: shopId },
    select: { processingEnabled: true },
  });
  if (!shop?.processingEnabled) {
    throw new JsonlCheckpointError(
      "shop_processing_disabled",
      "Shop processing is disabled; checkpoint must not advance",
    );
  }
}

async function persistFence(
  input: {
    shopId: string;
    syncRunId: string;
    bulkQueryFingerprint?: string;
  },
  prisma: ControlPlaneClient = getControlPlanePrisma(),
): Promise<{ fenceGeneration: bigint; fenceAt: Date; submitIntentAt: Date }> {
  if (
    input.bulkQueryFingerprint !== undefined &&
    !/^[0-9a-f]{64}$/.test(input.bulkQueryFingerprint)
  ) {
    throw new Error("bulk_query_fingerprint_invalid");
  }
  return prisma.$transaction(async (tx) => {
    await requireProcessingEnabled(tx, input.shopId);
    const run = await lockSyncRun(tx, input.syncRunId, input.shopId);
    // Another worker asked for this run's export. A second fence would make
    // that export look younger than it is.
    if (
      input.bulkQueryFingerprint !== undefined &&
      (run.bulkSubmitIntentAt || run.bulkOperationGid)
    ) {
      throw new JsonlCheckpointError(
        "bulk_submit_already_intended",
        "SyncRun already has an export; it must not be asked for again",
      );
    }
    const generated = await tx.$queryRaw<
      Array<{ generation: bigint; observed_at: Date }>
    >`
      SELECT
        nextval('stocky_catalog_observation_gen_seq') AS generation,
        clock_timestamp() AS observed_at
    `;
    const generation = generated[0]?.generation;
    const observedAt = generated[0]?.observed_at;
    if (typeof generation !== "bigint" || !(observedAt instanceof Date)) {
      throw new Error("bulk_fence_generation_missing");
    }
    const updated = await tx.syncRun.update({
      where: { id: input.syncRunId },
      data: {
        status: "RUNNING",
        fenceGeneration: generation,
        fenceAt: observedAt,
        ...(input.bulkQueryFingerprint !== undefined
          ? {
              bulkSubmitIntentAt: observedAt,
              bulkQueryFingerprint: input.bulkQueryFingerprint,
            }
          : {}),
      },
    });
    return {
      fenceGeneration: generation,
      fenceAt: observedAt,
      submitIntentAt: updated.bulkSubmitIntentAt!,
    };
  });
}

export async function persistBulkSubmitIntentAndFence(
  input: {
    shopId: string;
    syncRunId: string;
    bulkQueryFingerprint: string;
  },
  prisma: ControlPlaneClient = getControlPlanePrisma(),
): Promise<{ fenceGeneration: bigint; fenceAt: Date; submitIntentAt: Date }> {
  return persistFence(input, prisma);
}

export async function persistFullSyncFence(
  input: { shopId: string; syncRunId: string },
  prisma: ControlPlaneClient = getControlPlanePrisma(),
): Promise<{ fenceGeneration: bigint; fenceAt: Date }> {
  const result = await persistFence(input, prisma);
  return {
    fenceGeneration: result.fenceGeneration,
    fenceAt: result.fenceAt,
  };
}

export async function attachBulkOperationGid(
  input: { shopId: string; syncRunId: string; bulkOperationGid: string },
  prisma: ControlPlaneClient = getControlPlanePrisma(),
): Promise<void> {
  await prisma.$transaction(async (tx) => {
    await requireProcessingEnabled(tx, input.shopId);
    const run = await lockSyncRun(tx, input.syncRunId, input.shopId);
    if (run.bulkOperationGid === input.bulkOperationGid) return;
    await tx.syncRun.update({
      where: { id: input.syncRunId },
      data: {
        bulkOperationGid: input.bulkOperationGid,
        jsonlCommittedLineOrdinal: null,
        cursorAfter: null,
        bulkObjectCount: null,
        bulkRootObjectCount: null,
        streamedObjectCount: null,
        streamedRootObjectCount: null,
      },
    });
  });
}

export function assertPolledBulkOperationMatches(
  persistedGid: string | null,
  polledGid: string,
): asserts persistedGid is string {
  if (!persistedGid || persistedGid !== polledGid) {
    throw new JsonlCheckpointError(
      "bulk_operation_gid_mismatch",
      "Polled BulkOperation GID does not match the paired checkpoint GID",
    );
  }
}

export async function acknowledgeJsonlBatch(
  input: {
    shopId: string;
    syncRunId: string;
    bulkOperationGid: string;
    endLineOrdinal: number;
    resumePoint?: JsonlResumePoint;
    /** Facts this batch changed or left as they were, added to the run's totals. */
    appliedCount?: number;
    skippedCount?: number;
  },
  prisma: ControlPlaneClient = getControlPlanePrisma(),
): Promise<void> {
  requireOrdinal(input.endLineOrdinal);
  await prisma.$transaction(async (tx) => {
    await requireProcessingEnabled(tx, input.shopId);
    const run = await lockSyncRun(tx, input.syncRunId, input.shopId);
    assertPolledBulkOperationMatches(
      run.bulkOperationGid,
      input.bulkOperationGid,
    );
    const current = run.jsonlCommittedLineOrdinal;
    if (current != null && input.endLineOrdinal < current) {
      throw new JsonlCheckpointError(
        "checkpoint_regression",
        "JSONL checkpoint cannot move backward within one BulkOperation",
      );
    }
    if (current === input.endLineOrdinal) return;
    await tx.syncRun.update({
      where: { id: input.syncRunId },
      data: {
        jsonlCommittedLineOrdinal: input.endLineOrdinal,
        appliedCount: { increment: input.appliedCount ?? 0 },
        skippedCount: { increment: input.skippedCount ?? 0 },
        cursorAfter: input.resumePoint
          ? JSON.stringify({
              bulkOperationGid: input.bulkOperationGid,
              ...input.resumePoint,
            })
          : null,
      },
    });
  });
}

export async function persistBulkCounts(
  input: {
    shopId: string;
    syncRunId: string;
    bulkOperationGid: string;
    objectCount: string | null;
    rootObjectCount: string | null;
    streamedObjectCount?: string;
    streamedRootObjectCount?: string;
  },
  prisma: ControlPlaneClient = getControlPlanePrisma(),
): Promise<void> {
  await prisma.$transaction(async (tx) => {
    const run = await lockSyncRun(tx, input.syncRunId, input.shopId);
    assertPolledBulkOperationMatches(
      run.bulkOperationGid,
      input.bulkOperationGid,
    );
    await tx.syncRun.update({
      where: { id: input.syncRunId },
      data: {
        bulkObjectCount: input.objectCount,
        bulkRootObjectCount: input.rootObjectCount,
        ...(input.streamedObjectCount !== undefined
          ? { streamedObjectCount: input.streamedObjectCount }
          : {}),
        ...(input.streamedRootObjectCount !== undefined
          ? { streamedRootObjectCount: input.streamedRootObjectCount }
          : {}),
      },
    });
  });
}

export const BULK_POLL_INTERVAL_MS = 5_000;
/** Longest wait between two looks at an export Shopify is still writing. */
export const BULK_POLL_MAX_INTERVAL_MS = 30_000;
/**
 * Looks in a row at which an export had not grown before it counts as stuck,
 * about an hour. An export that keeps growing is waited for however long it
 * takes: Shopify itself ends one after ten days.
 */
export const BULK_POLL_MAX_ATTEMPTS = 120;

/**
 * How long to wait before looking again at an export Shopify is writing, or
 * null when it has stopped growing. While an export runs, `examinedCount`
 * holds the looks in a row that found it no larger.
 */
export async function nextPollDelay(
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

export async function setIdlePolls(run: SyncRun, idlePolls: number): Promise<void> {
  await getControlPlanePrisma().syncRun.updateMany({
    where: { id: run.id, shopId: run.shopId },
    data: { examinedCount: idlePolls },
  });
}

export function fullSyncCursorValue(syncRunId: string): string {
  if (!syncRunId) throw new Error("sync_run_id_missing");
  return `full-sync-epoch:${syncRunId}`;
}

export async function markSyncRunPartialFailure(
  input: {
    shopId: string;
    syncRunId: string;
    errorCode: string;
    failureSummary: string;
    streamedObjectCount?: string;
    streamedRootObjectCount?: string;
  },
  prisma: ControlPlaneClient = getControlPlanePrisma(),
): Promise<void> {
  await prisma.$transaction(async (tx) => {
    await lockSyncRun(tx, input.syncRunId, input.shopId);
    await tx.syncRun.update({
      where: { id: input.syncRunId },
      data: {
        status: "PARTIAL_FAILURE",
        partialFailure: true,
        errorCode: input.errorCode.slice(0, 64),
        failureSummary: input.failureSummary.slice(0, 512),
        failedAt: new Date(),
        ...(input.streamedObjectCount !== undefined
          ? { streamedObjectCount: input.streamedObjectCount }
          : {}),
        ...(input.streamedRootObjectCount !== undefined
          ? { streamedRootObjectCount: input.streamedRootObjectCount }
          : {}),
      },
    });
  });
}

export async function completeSyncRunAndCursor(
  input: {
    shopId: string;
    syncRunId: string;
    syncDomain: string;
    examinedCount: number;
    /** Left out when the run added them up batch by batch. */
    appliedCount?: number;
    skippedCount?: number;
    /**
     * Also close, in the same transaction, the open records the run wrote
     * about itself, so a run is never done with its own failure still open.
     */
    resolveRunIssues?: boolean;
  },
  prisma: ControlPlaneClient = getControlPlanePrisma(),
): Promise<void> {
  await prisma.$transaction(async (tx) => {
    await requireProcessingEnabled(tx, input.shopId);
    await lockSyncRun(tx, input.syncRunId, input.shopId);
    const now = new Date();
    if (input.resolveRunIssues) {
      await tx.dataIssue.updateMany({
        where: {
          shopId: input.shopId,
          syncRunId: input.syncRunId,
          status: "OPEN",
        },
        data: { status: "RESOLVED", resolvedAt: now },
      });
    }
    await tx.syncRun.update({
      where: { id: input.syncRunId },
      data: {
        status: "SUCCEEDED",
        partialFailure: false,
        completedAt: now,
        cursorAfter: null,
        failedAt: null,
        errorCode: null,
        failureSummary: null,
        examinedCount: input.examinedCount,
        appliedCount: input.appliedCount,
        skippedCount: input.skippedCount,
      },
    });
    await tx.syncCursor.upsert({
      where: {
        shopId_syncDomain: {
          shopId: input.shopId,
          syncDomain: input.syncDomain,
        },
      },
      create: {
        shopId: input.shopId,
        syncDomain: input.syncDomain,
        cursorValue: fullSyncCursorValue(input.syncRunId),
      },
      update: {
        cursorValue: fullSyncCursorValue(input.syncRunId),
      },
    });
  });
}
