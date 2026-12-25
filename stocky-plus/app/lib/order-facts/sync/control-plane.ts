import type {
  DataIssueSeverity,
  Prisma,
  PrismaClient,
  SyncRun,
} from "@prisma/client";
import { getControlPlanePrisma } from "../../../sync/control-plane-db.server";
import { computeSyncHealth } from "../../../sync/health.server";
import {
  ORDER_FACTS_HEALTH_DOMAIN,
  ORDER_FACTS_SYNC_DOMAIN,
  type OrderFactsCursorDomain,
} from "./constants";
import {
  defaultDScratchRoot,
  inspectDScratchOccupancy,
  sanitizeDScratchOccupancy,
} from "./source-stage";
import type { CoverageRecord, OrderFactsHealthEvidence } from "./types";

export async function recordOrderFactsDataIssue(input: {
  shopId: string;
  reasonCode: string;
  severity?: DataIssueSeverity;
  externalResourceType?: string | null;
  externalResourceId?: string | null;
  redactedEvidence?: Record<string, unknown>;
  /** The sync run that met the problem; a later success of that run closes it. */
  syncRunId?: string | null;
  prisma?: PrismaClient;
}): Promise<{ id: string }> {
  const prisma = input.prisma ?? getControlPlanePrisma();
  const row = await prisma.dataIssue.create({
    data: {
      shopId: input.shopId,
      syncRunId: input.syncRunId ?? null,
      reasonCode: input.reasonCode.slice(0, 64),
      severity: input.severity ?? "ERROR",
      externalResourceType: input.externalResourceType ?? null,
      externalResourceId: input.externalResourceId ?? null,
      redactedEvidence: input.redactedEvidence
        ? (JSON.parse(
            JSON.stringify(input.redactedEvidence),
          ) as Prisma.InputJsonValue)
        : undefined,
    },
  });
  return { id: row.id };
}

export async function resolveOrderFactsDataIssue(input: {
  shopId: string;
  issueId: string;
  prisma?: PrismaClient;
}): Promise<void> {
  const prisma = input.prisma ?? getControlPlanePrisma();
  await prisma.dataIssue.updateMany({
    where: { id: input.issueId, shopId: input.shopId, status: "OPEN" },
    data: { status: "RESOLVED", resolvedAt: new Date() },
  });
}

export async function countOpenOrderFactsIssues(
  shopId: string,
  prisma: PrismaClient = getControlPlanePrisma(),
): Promise<number> {
  return prisma.dataIssue.count({
    where: {
      shopId,
      status: "OPEN",
      reasonCode: { startsWith: "order_facts" },
    },
  });
}

export async function readOrderFactsCursor(input: {
  shopId: string;
  domain: OrderFactsCursorDomain;
  prisma?: PrismaClient;
}): Promise<string | null> {
  const prisma = input.prisma ?? getControlPlanePrisma();
  const row = await prisma.syncCursor.findUnique({
    where: {
      shopId_syncDomain: { shopId: input.shopId, syncDomain: input.domain },
    },
  });
  return row?.cursorValue ?? null;
}

export async function persistOrderFactsCursor(input: {
  shopId: string;
  domain: OrderFactsCursorDomain;
  cursorValue: string;
  prisma?: PrismaClient;
}): Promise<void> {
  const prisma = input.prisma ?? getControlPlanePrisma();
  await prisma.syncCursor.upsert({
    where: {
      shopId_syncDomain: { shopId: input.shopId, syncDomain: input.domain },
    },
    create: {
      shopId: input.shopId,
      syncDomain: input.domain,
      cursorValue: input.cursorValue,
    },
    update: { cursorValue: input.cursorValue },
  });
}

export async function clearOrderFactsCursor(input: {
  shopId: string;
  domain: OrderFactsCursorDomain;
  prisma?: PrismaClient;
}): Promise<void> {
  const prisma = input.prisma ?? getControlPlanePrisma();
  await prisma.syncCursor.deleteMany({
    where: { shopId: input.shopId, syncDomain: input.domain },
  });
}

export async function persistOrderFactsCoverageHealth(input: {
  shopId: string;
  coverage: CoverageRecord;
  evidence: OrderFactsHealthEvidence;
  prisma?: PrismaClient;
  scratchRoot?: string;
}): Promise<void> {
  void input.coverage;
  const prisma = input.prisma ?? getControlPlanePrisma();
  const occupancy = sanitizeDScratchOccupancy(
    await inspectDScratchOccupancy({
      scratchRoot: input.scratchRoot ?? defaultDScratchRoot(),
    }),
  );
  const residual =
    occupancy.operatorInterventionRequired ||
    occupancy.leftoverAttemptCount > 0 ||
    occupancy.unknownAttemptCount > 0 ||
    occupancy.observedBytes > 0 ||
    (occupancy.ledgerIntegrity !== "ok" &&
      occupancy.ledgerIntegrity !== "uninitialized");
  const scratchHold = residual ? 1 : 0;
  await computeSyncHealth(input.shopId, ORDER_FACTS_HEALTH_DOMAIN, {
    catalogEvidence: {
      incompleteIngestionCount: input.evidence.incompletePaginationCount,
      unknownAuthoritativeQuantityCount: 0,
      projectionPendingCount: 0,
      projectionFailedCount: 0,
      absenceCandidateCount: 0,
      absenceUncertaintyCount: 0,
      reconcileUncertaintyCount:
        input.evidence.unresolvedCoverageCount +
        input.evidence.openDiagnosticIssueCount +
        input.evidence.quarantineOpenCount +
        scratchHold,
    },
    orderFactsScratch: {
      ...occupancy,
      operatorInterventionRequired: residual,
    },
  });
  void prisma;
}

/**
 * Failures that end a run's export. Reading it again gives the same answer, so
 * the job's next attempt asks Shopify for a new one. After any other failure
 * the next attempt continues the run where it stopped.
 */
const EXPORT_LOST_CODES: ReadonlySet<string> = new Set([
  "ORDER_FACTS_BULK_FAILED",
  "ORDER_FACTS_BULK_FINGERPRINT_MISMATCH",
  "ORDER_FACTS_BULK_PARTIAL_URL",
  "ORDER_FACTS_JSONL_EMPTY_NONEMPTY",
  "order_facts_bulk_poll_missing",
]);

export async function createOrderFactsSyncRun(input: {
  shopId: string;
  source: string;
  correlationId: string;
  prisma?: PrismaClient;
}): Promise<SyncRun> {
  const prisma = input.prisma ?? getControlPlanePrisma();
  const latest = await prisma.syncRun.findFirst({
    where: {
      shopId: input.shopId,
      syncDomain: ORDER_FACTS_SYNC_DOMAIN,
      correlationId: input.correlationId,
    },
    orderBy: { createdAt: "desc" },
  });
  if (
    latest &&
    (latest.status === "PENDING" ||
      latest.status === "RUNNING" ||
      (latest.status === "PARTIAL_FAILURE" &&
        !EXPORT_LOST_CODES.has(latest.errorCode ?? "")))
  ) {
    return latest;
  }
  return prisma.syncRun.create({
    data: {
      shopId: input.shopId,
      syncDomain: ORDER_FACTS_SYNC_DOMAIN,
      source: input.source,
      status: "PENDING",
      correlationId: input.correlationId,
      startedAt: new Date(),
    },
  });
}

export async function assertShopProcessingEnabled(
  shopId: string,
  prisma: PrismaClient = getControlPlanePrisma(),
): Promise<void> {
  const shop = await prisma.shop.findUnique({
    where: { id: shopId },
    select: { processingEnabled: true },
  });
  if (!shop?.processingEnabled) {
    throw new Error("shop_processing_disabled");
  }
}

/** Closes one run of a job as failed and says how many runs the job has had. */
export async function closeOrderFactsSyncRun(input: {
  shopId: string;
  syncRunId: string;
  correlationId: string;
  errorCode: string;
  failureSummary: string;
}): Promise<number> {
  const { shopId, syncRunId, correlationId } = input;
  const runs = getControlPlanePrisma().syncRun;
  await runs.updateMany({
    where: { id: syncRunId, shopId },
    data: {
      status: "FAILED",
      failedAt: new Date(),
      errorCode: input.errorCode,
      failureSummary: input.failureSummary,
    },
  });
  return runs.count({
    where: { shopId, correlationId, syncDomain: ORDER_FACTS_SYNC_DOMAIN },
  });
}
