import { ORDER_HISTORY_WINDOW_DAYS } from "../apply/constants";
import type { OrderAdminReadClient, TrustedShopIdentity } from "../admin-read";
import {
  applyNominatedOrderGid,
  nominatedReceipt,
  type OrderShopReads,
} from "./apply-nominated";
import {
  OrderObservationInFlightError,
  probeReceiptBeforeShopifyIo,
  type OrderFactsTxnHost,
} from "./apply-composition";
import {
  ORDER_FACTS_CURSOR_INCREMENTAL,
  ORDER_FACTS_CURSOR_RECONCILE_RESUME,
  ORDER_FACTS_CURSOR_SWEEP,
  ORDER_FACTS_INCREMENTAL_OVERLAP_MS,
  ORDER_FACTS_MAX_WINDOW_PAGES,
  ORDER_FACTS_OBSERVATION_WAIT_REASON,
  ORDER_FACTS_OBSERVATION_WAIT_RECONCILE_RETRY_MS,
  ORDER_FACTS_READ_OLDER_THAN_LISTED_REASON,
  ORDER_FACTS_RECONCILE_JOB_TYPE,
  ORDER_FACTS_WINDOW_PAGE_SIZE,
} from "./constants";
import {
  assertShopProcessingEnabled,
  clearOrderFactsCursor,
  persistOrderFactsCoverageHealth,
  persistOrderFactsCursor,
  readOrderFactsCursor,
  recordOrderFactsDataIssue,
  resolveOrderFactsDataIssue,
} from "./control-plane";
import {
  readGrantedAccessScopes,
  readShopTimezoneCurrencyOrThrow,
} from "./refetch";
import { historyWindowQuery } from "./window-listing";
import { readOrderFactsWindowPage } from "./window-read";
import type { CoverageRecord } from "./types";

export type OrderFactsReconcileMode =
  | "incremental"
  | "window_sweep"
  | "sample"
  | "quarantine_recovery";

export type OrderFactsReconcileStepResult =
  | { status: "SUCCEEDED"; coverage: CoverageRecord }
  | {
      status: "CONTINUE";
      backoffMs: number;
      reason: string;
      coverage: CoverageRecord;
    }
  | { status: "PARTIAL_FAILURE"; reason: string; coverage: CoverageRecord };

function windowStartIso(now: Date): string {
  return new Date(
    now.getTime() - ORDER_HISTORY_WINDOW_DAYS * 24 * 60 * 60 * 1000,
  ).toISOString();
}

/** Where an attempt of one job stopped in its listing. */
type ReconcileResume = {
  /** The job the position belongs to; another job starts from the top. */
  job: string;
  /** The listing query, kept so the next attempt pages the same listing. */
  query: string;
  /** GraphQL cursor of the last page read. */
  after: string;
  /** Newest `updatedAt` read so far, for the watermark at the end. */
  newest: string | null;
  /** Orders this job's attempts so far could not apply. */
  missed: number;
};

/** The SyncCursor column holds at most this many characters. */
const RESUME_MAX_LENGTH = 512;

function parseResume(value: string | null, durableJobId: string): ReconcileResume | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value) as Partial<ReconcileResume>;
    if (
      parsed.job === durableJobId &&
      typeof parsed.query === "string" &&
      typeof parsed.after === "string" &&
      (parsed.newest === null || typeof parsed.newest === "string") &&
      typeof parsed.missed === "number" &&
      Number.isSafeInteger(parsed.missed) &&
      parsed.missed >= 0
    ) {
      return parsed as ReconcileResume;
    }
  } catch {
    // An unreadable position is treated as none: the job starts over.
  }
  return null;
}

function overlapped(watermark: string): string {
  const at = Date.parse(watermark);
  return Number.isNaN(at)
    ? watermark
    : new Date(at - ORDER_FACTS_INCREMENTAL_OVERLAP_MS).toISOString();
}

export async function runOrderFactsReconcileStep(input: {
  db: OrderFactsTxnHost;
  admin: OrderAdminReadClient;
  shop: TrustedShopIdentity;
  shopId: string;
  durableJobId: string;
  correlationId: string;
  mode: OrderFactsReconcileMode;
  resolvingIssueId?: string | null;
  /** GraphQL connection cursor for resuming an in-progress window page loop. */
  pageAfter?: string | null;
  /** ISO watermark override for incremental `updated_at:>=` filtering. */
  updatedAtGte?: string | null;
  now?: Date;
  requestedCanonicalIdentitiesPerTransaction?: number;
  configuredWorstCaseConcurrentCanonicalTransactions?: number;
  /** The job has no attempt after this one, so a wait cannot be continued. */
  finalAttempt?: boolean;
  /**
   * End the job once the listing has been read through, even if some orders
   * could not be applied: they stay behind the unchanged watermark, so the
   * next run reads them again, and the health record shows them meanwhile.
   * Used by the nightly run, so one bad order does not repeat the whole pass.
   */
  endAfterOnePass?: boolean;
  /** Aborted once another worker has the job. */
  signal?: AbortSignal;
}): Promise<OrderFactsReconcileStepResult> {
  await assertShopProcessingEnabled(input.shopId);
  const now = input.now ?? new Date();
  const storedIncrementalCursor = await readOrderFactsCursor({
    shopId: input.shopId,
    domain: ORDER_FACTS_CURSOR_INCREMENTAL,
  });
  const ignoreIncrementalWatermark =
    input.mode === "quarantine_recovery" || input.mode === "window_sweep";
  const overlappedWatermark =
    storedIncrementalCursor && input.mode === "incremental"
      ? overlapped(storedIncrementalCursor)
      : storedIncrementalCursor;
  // A sample reads one page and never continues; every other mode picks up
  // where this job's previous attempt ran out of pages.
  const resumes = input.mode !== "sample" && input.pageAfter == null;
  const resume = resumes
    ? parseResume(
        await readOrderFactsCursor({
          shopId: input.shopId,
          domain: ORDER_FACTS_CURSOR_RECONCILE_RESUME,
        }),
        input.durableJobId,
      )
    : null;
  const query =
    resume?.query ??
    historyWindowQuery({
      windowStartIso: windowStartIso(now),
      updatedAtGte: ignoreIncrementalWatermark
        ? null
        : (input.updatedAtGte ?? overlappedWatermark),
    });

  let after = input.pageAfter ?? resume?.after ?? null;
  let scanned = 0;
  let applied = 0;
  let incomplete = 0;
  let behindWatermarkExamined = 0;
  let pages = 0;
  let lastGraphQlCursor: string | null = null;
  let maxExaminedUpdatedAt: string | null = resume?.newest ?? null;
  let hasNextPage = true;
  const heldBack: Array<{ id: string; updatedAt: string }> = [];
  // Read again with every page of orders, not with every order.
  let shopReads: OrderShopReads | undefined;

  /**
   * "held" is an order another job is still reading; "stale" is one whose
   * read by id was older than its listing (SEC205-N1). Nothing was written
   * for either, and the sweep comes for it again.
   */
  const applyListed = async (listed: {
    id: string;
    updatedAt: string;
  }): Promise<"applied" | "incomplete" | "held" | "stale"> => {
    input.signal?.throwIfAborted();
    const shopifyGid = listed.id;
    const receipt = nominatedReceipt({
      durableJobId: input.durableJobId,
      shopifyGid,
      sourceJobType: ORDER_FACTS_RECONCILE_JOB_TYPE,
      // A job passes over its window more than once (it comes back for
      // held-back orders, and it is retried). An order Shopify changed in
      // between is a different receipt, so the later pass writes it.
      listedUpdatedAt: listed.updatedAt,
    });
    // An order this job already wrote in the state the listing names is not
    // read from Shopify again on a later pass (SEC177-N1).
    const probed = await probeReceiptBeforeShopifyIo(
      input.db,
      input.shopId,
      receipt,
    );
    if (probed === "already_applied") return "applied";
    let result;
    try {
      result = await applyNominatedOrderGid({
        db: input.db,
        admin: input.admin,
        shop: input.shop,
        shopId: input.shopId,
        shopifyGid,
        sourceKind: "RECONCILE",
        observedAt: now,
        receipt,
        listedUpdatedAt: listed.updatedAt,
        durableJobId: input.durableJobId,
        correlationId: input.correlationId,
        shopReads,
        requestedCanonicalIdentitiesPerTransaction:
          input.requestedCanonicalIdentitiesPerTransaction,
        configuredWorstCaseConcurrentCanonicalTransactions:
          input.configuredWorstCaseConcurrentCanonicalTransactions,
      });
    } catch (error) {
      if (!(error instanceof OrderObservationInFlightError)) throw error;
      return "held";
    }
    if (
      result.status === "incomplete" &&
      result.reason === ORDER_FACTS_READ_OLDER_THAN_LISTED_REASON
    ) {
      return "stale";
    }
    return result.status === "applied" ||
      result.status === "already_applied" ||
      result.status === "noop"
      ? "applied"
      : "incomplete";
  };

  while (hasNextPage && pages < ORDER_FACTS_MAX_WINDOW_PAGES) {
    if (input.mode === "sample" && scanned >= ORDER_FACTS_WINDOW_PAGE_SIZE) {
      break;
    }
    const page = await readOrderFactsWindowPage(input.admin, {
      query,
      first: ORDER_FACTS_WINDOW_PAGE_SIZE,
      after,
    });
    pages += 1;
    hasNextPage = page.hasNextPage && input.mode !== "sample";
    after = page.endCursor;
    lastGraphQlCursor = page.endCursor;
    if (page.orders.length > 0) {
      const context = { admin: input.admin, shop: input.shop };
      shopReads = {
        scopes: await readGrantedAccessScopes(context),
        shopMetadata: await readShopTimezoneCurrencyOrThrow(context),
      };
    }
    for (const listed of page.orders) {
      scanned += 1;
      if (
        maxExaminedUpdatedAt == null ||
        listed.updatedAt > maxExaminedUpdatedAt
      ) {
        maxExaminedUpdatedAt = listed.updatedAt;
      }
      if (
        storedIncrementalCursor &&
        listed.updatedAt < storedIncrementalCursor
      ) {
        behindWatermarkExamined += 1;
      }
      const outcome = await applyListed(listed);
      if (outcome === "applied") applied += 1;
      else if (outcome === "incomplete") incomplete += 1;
      else heldBack.push(listed);
    }
    if (!page.hasNextPage) break;
  }

  // The other job's read is usually over by the time the sweep is: each
  // held-back order gets one more try before the sweep is called unfinished.
  let waitingOnObservation = 0;
  let staleReads = 0;
  for (const listed of heldBack) {
    const outcome = await applyListed(listed);
    if (outcome === "applied") applied += 1;
    else if (outcome === "incomplete") incomplete += 1;
    else {
      waitingOnObservation += 1;
      if (outcome === "stale") staleReads += 1;
    }
  }
  // Orders an earlier attempt of this job could not apply: the run is not
  // complete while any attempt left one, so the watermark stays behind them.
  incomplete += resume?.missed ?? 0;
  input.signal?.throwIfAborted();

  // A sweep left with nothing but held-back orders comes back for them, with
  // no failure, health change or cursor. A sample never comes back and a job
  // on its last attempt cannot: there a held-back order is plainly incomplete.
  const comesBackForHeldOrders =
    waitingOnObservation > 0 &&
    incomplete === 0 &&
    !hasNextPage &&
    input.mode !== "sample" &&
    !input.finalAttempt;
  incomplete += waitingOnObservation;
  if (resumes) {
    const position: ReconcileResume | null =
      hasNextPage && after
        ? {
            job: input.durableJobId,
            query,
            after,
            newest: maxExaminedUpdatedAt,
            missed: incomplete,
          }
        : null;
    const value = position ? JSON.stringify(position) : null;
    if (value && value.length <= RESUME_MAX_LENGTH) {
      await persistOrderFactsCursor({
        shopId: input.shopId,
        domain: ORDER_FACTS_CURSOR_RECONCILE_RESUME,
        cursorValue: value,
      });
    } else if (resume || position) {
      if (position) {
        console.warn(
          `Order reconcile position for job ${input.durableJobId} is too long to keep; the next attempt starts over.`,
        );
      }
      // Read through (or a position too long to keep): the next attempt,
      // if any, starts from the top.
      await clearOrderFactsCursor({
        shopId: input.shopId,
        domain: ORDER_FACTS_CURSOR_RECONCILE_RESUME,
      });
    }
  }

  const completeSweep =
    input.mode !== "sample" && incomplete === 0 && !hasNextPage;
  const coverage: CoverageRecord = {
    mode: input.mode === "sample" ? "sample" : input.mode === "incremental" ? "incremental" : "window_sweep",
    examinedGids: scanned,
    appliedGids: applied,
    incompleteGids: incomplete,
    outOfWindowGids: 0,
    behindWatermarkExamined,
    watermarkPersisted: completeSweep && input.mode !== "sample",
    cursorValue: completeSweep
      ? (maxExaminedUpdatedAt ?? lastGraphQlCursor)
      : lastGraphQlCursor,
  };

  if (comesBackForHeldOrders) {
    return {
      status: "CONTINUE",
      backoffMs: ORDER_FACTS_OBSERVATION_WAIT_RECONCILE_RETRY_MS,
      // The job's record says what the sweep is waiting for.
      reason:
        staleReads === waitingOnObservation
          ? ORDER_FACTS_READ_OLDER_THAN_LISTED_REASON
          : ORDER_FACTS_OBSERVATION_WAIT_REASON,
      coverage,
    };
  }

  if (input.mode === "sample") {
    await recordOrderFactsDataIssue({
      shopId: input.shopId,
      reasonCode: "order_facts_sample_not_coverage",
      severity: "INFO",
      redactedEvidence: { scanned, applied, incomplete },
    });
    await persistOrderFactsCoverageHealth({
      shopId: input.shopId,
      coverage,
      evidence: {
        unresolvedCoverageCount: 1,
        openDiagnosticIssueCount: 1,
        incompletePaginationCount: 0,
        quarantineOpenCount: 0,
      },
    });
    return { status: "SUCCEEDED", coverage };
  }

  if (!completeSweep) {
    await persistOrderFactsCoverageHealth({
      shopId: input.shopId,
      coverage,
      evidence: {
        unresolvedCoverageCount: incomplete + (hasNextPage ? 1 : 0),
        openDiagnosticIssueCount: incomplete > 0 ? 1 : 0,
        incompletePaginationCount: hasNextPage ? 1 : 0,
        quarantineOpenCount: input.mode === "quarantine_recovery" ? 1 : 0,
      },
    });
    if (input.endAfterOnePass && !hasNextPage) {
      return { status: "SUCCEEDED", coverage };
    }
    return {
      status: "PARTIAL_FAILURE",
      reason: hasNextPage ? "window_pages_remaining" : "reconcile_incomplete",
      coverage,
    };
  }

  await persistOrderFactsCursor({
    shopId: input.shopId,
    domain:
      input.mode === "incremental"
        ? ORDER_FACTS_CURSOR_INCREMENTAL
        : ORDER_FACTS_CURSOR_SWEEP,
    cursorValue: maxExaminedUpdatedAt ?? now.toISOString(),
  });
  if (input.resolvingIssueId) {
    await resolveOrderFactsDataIssue({
      shopId: input.shopId,
      issueId: input.resolvingIssueId,
    });
  }
  await persistOrderFactsCoverageHealth({
    shopId: input.shopId,
    coverage,
    evidence: {
      unresolvedCoverageCount: 0,
      openDiagnosticIssueCount: 0,
      incompletePaginationCount: 0,
      quarantineOpenCount: 0,
    },
  });
  return { status: "SUCCEEDED", coverage };
}
