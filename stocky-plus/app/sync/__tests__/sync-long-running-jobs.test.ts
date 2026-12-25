/**
 * Issue #352: a sync of a large store takes many attempts and long ones. Only
 * failures may count toward giving up, a job may not be taken from a worker
 * that is still at it, and one that gives up must leave nothing "running".
 */
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from "vitest";
import type { Job } from "bullmq";
import { PrismaClient, type DurableJob } from "@prisma/client";
import { ExportUnavailableError } from "../../lib/catalog-facts/ingest/export-unavailable";
import {
  CATALOG_SYNC_MAX_ATTEMPTS,
  enqueueAfterAuthCatalogSync,
  getCronQueue,
  resetQueueClientsForTests,
} from "../../jobs/queue.server";
import {
  runCatalogFactsSyncStep,
  runInventoryStateReconcileStep,
} from "../../jobs/workers/catalog-facts/catalog-sync";
import {
  runOrderFactsHistoryJob,
  runOrderFactsReconcileJob,
  runOrderFactsSyncJob,
} from "../../jobs/workers/order-facts/sync-jobs";
import { AttemptLeaseLostError } from "../../jobs/workers/attempt-lease";
import { processCronJob } from "../../jobs/workers/webhook-processor";
import {
  JOB_SOURCE_BY_NAME,
  resetTenantJobEnvelopeSecretCache,
} from "../../tenant/job-envelope.server";
import { issueSyncDispatchAuthority } from "../../tenant/sync-dispatch-authority.server";
import { resetControlPlanePrismaForTests } from "../control-plane-db.server";
import { dispatchPendingJobs, formatQueueJobId } from "../dispatcher.server";
import { createTenantJobEnvelopeV3 } from "../envelope-v3.server";
import { computeSyncHealth } from "../health.server";
import { createDurableJob } from "../intake.server";
import { readCatalogSyncStatus } from "../sync-status.server";
import {
  claimAttempt,
  completeAttemptDeadLetter,
  completeAttemptFail,
  completeAttemptRetry,
  DEFAULT_HEARTBEAT_RENEW_MS,
  recoverExpiredRunningAttempts,
  renewAttemptHeartbeat,
} from "../lifecycle.server";
import {
  transitionRetryWaitToEnqueuedForTests,
  transitionToEnqueuedForTests,
} from "./test-state-helpers";

const SHOP = "long-running.myshopify.com";
const SMALL_SHOP = "long-running-small.myshopify.com";

vi.mock("../../shopify.server", () => ({
  unauthenticated: { admin: async () => ({ admin: {} }) },
}));

vi.mock("../../jobs/workers/catalog-facts/catalog-sync", async (original) => ({
  ...(await original<
    typeof import("../../jobs/workers/catalog-facts/catalog-sync")
  >()),
  runCatalogFactsSyncStep: vi.fn(),
  runInventoryStateReconcileStep: vi.fn(),
}));

vi.mock("../../jobs/workers/order-facts/sync-jobs", () => ({
  runOrderFactsSyncJob: vi.fn(),
  runOrderFactsReconcileJob: vi.fn(),
  runOrderFactsHistoryJob: vi.fn(),
}));

/** The jobs whose worker can lose them in the middle of a step. */
const LONG_STEPS = {
  "catalog-sync": runCatalogFactsSyncStep,
  "inventory-state-reconcile": runInventoryStateReconcileStep,
  "order-facts-sync": runOrderFactsSyncJob,
  "order-facts-reconcile": runOrderFactsReconcileJob,
  "order-facts-history": runOrderFactsHistoryJob,
};
type LongJobType = keyof typeof LONG_STEPS;

describe("jobs that take many attempts (#352)", () => {
  let prisma: PrismaClient;
  let shopId: string;

  beforeAll(async () => {
    process.env.STOCKY_ALLOW_CONTROL_PLANE_URL_FALLBACK = "1";
    process.env.TENANT_JOB_ENVELOPE_SECRET =
      process.env.TENANT_JOB_ENVELOPE_SECRET ??
      "test-only-tenant-job-envelope-secret-32b!!";
    process.env.STOCKY_DISPATCHER_PROCESS_COUNT ??= "1";
    resetTenantJobEnvelopeSecretCache();
    await resetControlPlanePrismaForTests();
    prisma = new PrismaClient();
  });

  afterAll(async () => {
    await resetQueueClientsForTests();
    await resetControlPlanePrismaForTests();
    await prisma.$disconnect();
  });

  beforeEach(async () => {
    await prisma.$executeRawUnsafe(`
      TRUNCATE TABLE
        "DataIssue", "SyncHealth", "SyncCursor", "SyncRun", "JobReplay",
        "DeadLetter", "JobAttempt", "JobDispatch", "DurableJob",
        "DispatchReadyShop", "SyncApplicationReceipt"
      CASCADE
    `);
    await prisma.shop.deleteMany({
      where: { myshopifyDomain: { in: [SHOP, SMALL_SHOP] } },
    });
    shopId = (await prisma.shop.create({ data: { myshopifyDomain: SHOP } })).id;
    await resetControlPlanePrismaForTests();
  });

  async function syncJob(input?: {
    maxAttempts?: number;
    correlationId?: string;
    ofShop?: string;
    jobType?: LongJobType;
  }): Promise<DurableJob> {
    const correlationId = input?.correlationId ?? "sync";
    const ofShop = input?.ofShop ?? shopId;
    const jobType = input?.jobType ?? "catalog-sync";
    return createDurableJob({
      shopId: ofShop,
      jobType,
      source: JOB_SOURCE_BY_NAME[jobType]!,
      queueName: "stocky-cron",
      payloadSchemaVersion: "catalog-facts-v1",
      sanitizedPayload: { shopId: ofShop },
      idempotencyKey: `catalog-sync:${correlationId}`,
      correlationId,
      maxAttempts: input?.maxAttempts ?? CATALOG_SYNC_MAX_ATTEMPTS,
    });
  }

  const current = (job: DurableJob) =>
    prisma.durableJob.findUniqueOrThrow({ where: { id: job.id } });

  async function enqueue(job: DurableJob) {
    const { state } = await current(job);
    if (state === "RETRY_WAIT") {
      await transitionRetryWaitToEnqueuedForTests(prisma, job.id);
    } else {
      await transitionToEnqueuedForTests(prisma, job.id);
    }
  }

  async function claim(job: DurableJob, leaseMs?: number) {
    await enqueue(job);
    const { attempt } = await claimAttempt({
      durableJobId: job.id,
      shopId,
      workerId: "worker",
      leaseMs,
    });
    return {
      durableJobId: job.id,
      shopId,
      attemptId: attempt.id,
      workerId: "worker",
    };
  }

  /** One attempt that ends in another try. Returns the wait before it. */
  async function tryAgain(
    job: DurableJob,
    options: { progress?: boolean; backoffMs?: number } = {},
  ): Promise<number> {
    const owner = await claim(job);
    const before = Date.now();
    const after = await completeAttemptRetry({
      ...owner,
      errorCode: options.progress ? "catalog_continuation" : "failed",
      failureSummary: "test",
      backoffMs: options.backoffMs,
      freeRetryLimit: options.progress ? "unlimited" : undefined,
    });
    return after.state === "RETRY_WAIT"
      ? Math.round((after.nextEligibleAt.getTime() - before) / 1000) * 1000
      : -1;
  }

  it("counts failures, not the pages of a large store, toward giving up", async () => {
    const job = await syncJob({ maxAttempts: 3 });

    for (let page = 0; page < 130; page++) {
      await tryAgain(job, { progress: true, backoffMs: 1 });
    }
    await tryAgain(job);
    await tryAgain(job, { progress: true, backoffMs: 1 });
    await tryAgain(job);
    expect((await current(job)).state).toBe("RETRY_WAIT");

    await tryAgain(job);
    expect((await current(job)).state).toBe("DEAD_LETTERED");
  }, 60_000);

  it("waits longer after each failure, five minutes at most", async () => {
    const job = await syncJob();
    for (let page = 0; page < 10; page++) {
      await tryAgain(job, { progress: true, backoffMs: 1 });
    }

    const waits: number[] = [];
    for (let failure = 0; failure < 11; failure++) {
      waits.push(await tryAgain(job));
    }

    expect(waits).toEqual([
      1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 64_000, 128_000, 256_000,
      300_000, 300_000,
    ]);
    // A wait the job asked for itself is left as it is.
    expect(await tryAgain(job, { backoffMs: 900_000 })).toBe(900_000);
  });

  it("leaves no run open when the sync gives up, until a later one succeeds", async () => {
    const run = (
      syncDomain: string,
      status: "SUCCEEDED" | "RUNNING" | "PARTIAL_FAILURE",
      correlationId = "sync",
    ) =>
      prisma.syncRun.create({
        data: {
          shopId,
          syncDomain,
          status,
          correlationId,
          source: "catalog-facts-v1",
        },
      });
    await run("locations", "SUCCEEDED");
    await run("catalog", "PARTIAL_FAILURE");
    await run("catalog", "RUNNING");
    const other = await run("catalog", "RUNNING", "another-sync");
    const job = await syncJob({ maxAttempts: 1 });

    await tryAgain(job);

    const statuses = await prisma.syncRun.findMany({
      where: { correlationId: "sync" },
      select: { syncDomain: true, status: true },
      orderBy: { syncDomain: "asc" },
    });
    expect(statuses).toEqual([
      { syncDomain: "catalog", status: "FAILED" },
      { syncDomain: "catalog", status: "FAILED" },
      { syncDomain: "locations", status: "SUCCEEDED" },
    ]);
    expect(
      (await prisma.syncRun.findUniqueOrThrow({ where: { id: other.id } }))
        .status,
    ).toBe("RUNNING");
    expect((await computeSyncHealth(shopId, "catalog")).state).toBe("FAILED");

    await run("catalog", "SUCCEEDED", "next-sync");
    expect((await computeSyncHealth(shopId, "catalog")).state).toBe("HEALTHY");
  });

  it("does not hold an export that failed against a sync that then succeeded", async () => {
    const run = (status: "SUCCEEDED" | "PARTIAL_FAILURE") =>
      prisma.syncRun.create({
        data: {
          shopId,
          syncDomain: "catalog",
          status,
          correlationId: "sync",
          source: "catalog-facts-v1",
        },
      });
    await run("PARTIAL_FAILURE");
    expect(await computeSyncHealth(shopId, "catalog")).toMatchObject({
      state: "DEGRADED",
      detailCode: "partial_failure_sync_run",
    });
    await run("SUCCEEDED");
    expect((await computeSyncHealth(shopId, "catalog")).state).toBe("HEALTHY");
  });

  it("does not queue the sync again at every sign-in after one gave up", async () => {
    const authority = issueSyncDispatchAuthority({
      shopId,
      myshopifyDomain: SHOP,
      source: "verified_scheduler",
      correlationId: "sign-in",
    });
    const job = await syncJob({ maxAttempts: 1 });
    await tryAgain(job);
    expect(await enqueueAfterAuthCatalogSync(authority)).toEqual({
      enqueued: false,
      reason: "already_requested",
    });

    await prisma.$executeRaw`
      UPDATE "DurableJob"
      SET "createdAt" = NOW() - INTERVAL '8 hours',
          "deadLetteredAt" = NOW() - INTERVAL '7 hours'
      WHERE id = ${job.id}`;
    expect(await enqueueAfterAuthCatalogSync(authority)).toEqual({
      enqueued: true,
    });
  });

  it("takes a job over only once its worker stopped renewing the lease", async () => {
    const job = await syncJob();
    const owner = await claim(job, 1_000);
    const later = new Date(Date.now() + 30_000);
    await renewAttemptHeartbeat(owner);
    expect(await recoverExpiredRunningAttempts({ now: later })).toMatchObject({
      recovered: 0,
    });
    expect((await current(job)).state).toBe("RUNNING");

    const muchLater = new Date(Date.now() + 120_000);
    expect(
      await recoverExpiredRunningAttempts({ now: muchLater }),
    ).toMatchObject({ recovered: 1 });
    expect((await current(job)).state).toBe("RETRY_WAIT");
  });

  it("leaves a job alone whose lease was renewed while recovery came to it", async () => {
    const job = await syncJob();
    const owner = await claim(job, 1);
    const now = new Date(Date.now() + 1_000);

    let recovery: ReturnType<typeof recoverExpiredRunningAttempts>;
    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`
        SELECT id FROM "DurableJob" WHERE id = ${job.id} FOR UPDATE`;
      recovery = recoverExpiredRunningAttempts({ now });
      // It has read its list and waits for the job.
      await vi.waitFor(
        async () => {
          const [{ waiting }] = await prisma.$queryRaw<[{ waiting: number }]>`
            SELECT count(*)::int AS waiting FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock'
              AND query LIKE '%"DurableJob"%'`;
          expect(waiting).toBe(1);
        },
        { timeout: 5_000 },
      );
      await tx.jobAttempt.update({
        where: { id: owner.attemptId },
        data: { leaseExpiresAt: new Date(now.getTime() + 60_000) },
      });
    });

    expect(await recovery!).toMatchObject({ recovered: 0 });
    expect((await current(job)).state).toBe("RUNNING");
  });

  it("waits five minutes at most to recover a job that has had thousands of attempts", async () => {
    const job = await syncJob({ maxAttempts: 5_000 });
    await prisma.durableJob.update({
      where: { id: job.id },
      data: { attemptCount: 2_000 },
    });
    await claim(job, 1);

    const before = Date.now();
    await recoverExpiredRunningAttempts({ now: new Date(before + 1_000) });

    const { state, nextEligibleAt } = await current(job);
    expect(state).toBe("RETRY_WAIT");
    const wait = nextEligibleAt.getTime() - before;
    expect(wait).toBeGreaterThan(290_000);
    expect(wait).toBeLessThan(310_000);
  });

  it.each([
    [
      "retry",
      (owner: Awaited<ReturnType<typeof claim>>) =>
        completeAttemptRetry({
          ...owner,
          errorCode: "late",
          failureSummary: "late",
        }),
    ],
    [
      "fail",
      (owner: Awaited<ReturnType<typeof claim>>) =>
        completeAttemptFail({
          ...owner,
          errorCode: "late",
          failureSummary: "late",
        }),
    ],
    [
      "dead-letter",
      (owner: Awaited<ReturnType<typeof claim>>) =>
        completeAttemptDeadLetter({ ...owner, terminalReason: "late" }),
    ],
  ])(
    "does not let a worker that was given up on %s the job another one runs",
    async (_name, finish) => {
      const job = await syncJob();
      const stale = await claim(job, 1);
      await recoverExpiredRunningAttempts({
        now: new Date(Date.now() + 1_000),
      });
      const live = await claim(job);

      await expect(finish(stale)).rejects.toMatchObject({
        code: "attempt_conflict",
      });

      expect((await current(job)).state).toBe("RUNNING");
      expect(
        (
          await prisma.jobAttempt.findUniqueOrThrow({
            where: { id: live.attemptId },
          })
        ).finishedAt,
      ).toBeNull();
    },
  );

  describe("in the worker", () => {
    async function deliver(job: DurableJob) {
      await enqueue(job);
      const sequence = ((await current(job)).activeDispatchSequence ?? 0) + 1;
      const dispatch = await prisma.jobDispatch.create({
        data: {
          shopId,
          durableJobId: job.id,
          dispatchSequence: sequence,
          queueName: job.queueName,
          queueJobId: formatQueueJobId(job.id, sequence),
          state: "ENQUEUED",
          payloadDigest: job.payloadDigest,
          enqueuedAt: new Date(),
        },
      });
      await prisma.durableJob.update({
        where: { id: job.id },
        data: { activeDispatchSequence: sequence },
      });
      const tenant = createTenantJobEnvelopeV3({
        tenant: issueSyncDispatchAuthority({
          shopId,
          myshopifyDomain: SHOP,
          source: "verified_scheduler",
          correlationId: job.correlationId,
        }),
        source: JOB_SOURCE_BY_NAME[job.jobType]!,
        durableJobId: job.id,
        dispatchId: dispatch.id,
        dispatchSequence: sequence,
        queueJobId: dispatch.queueJobId,
        payloadDigest: job.payloadDigest,
      });
      await processCronJob({
        id: dispatch.queueJobId,
        name: job.jobType,
        data: {
          tenant,
          durableJobId: job.id,
          dispatchId: dispatch.id,
          dispatchSequence: sequence,
          queueJobId: dispatch.queueJobId,
        },
      } as unknown as Job);
      const after = await current(job);
      return {
        state: after.state,
        triesLeft: after.maxAttempts - after.attemptCount,
        waitMs:
          Math.round((after.nextEligibleAt.getTime() - Date.now()) / 1000) *
          1000,
      };
    }

    it("gives a page back its attempt and lets a failure cost one", async () => {
      const step = vi.mocked(runCatalogFactsSyncStep);
      const job = await syncJob();

      step.mockResolvedValue({
        status: "CONTINUE",
        backoffMs: 1,
        reason: "export_partly_read",
      });
      for (let page = 0; page < 3; page++) {
        expect(await deliver(job)).toMatchObject({
          state: "RETRY_WAIT",
          triesLeft: CATALOG_SYNC_MAX_ATTEMPTS,
        });
      }

      step.mockResolvedValue({
        status: "PARTIAL_FAILURE",
        reason: "bulk_result_unavailable",
      });
      for (const [failures, waitMs] of [
        [1, 1_000],
        [2, 2_000],
        [3, 4_000],
      ] as const) {
        expect(await deliver(job)).toEqual({
          state: "RETRY_WAIT",
          triesLeft: CATALOG_SYNC_MAX_ATTEMPTS - failures,
          waitMs,
        });
      }
    });

    it("stops at once when Shopify refuses the export, and can start again", async () => {
      const step = vi.mocked(runCatalogFactsSyncStep);
      const job = await syncJob();
      await prisma.syncRun.create({
        data: {
          shopId,
          syncDomain: "catalog",
          source: "catalog-facts-v1",
          status: "PENDING",
          correlationId: job.correlationId,
        },
      });
      step.mockRejectedValue(
        new ExportUnavailableError("export_access_denied", "Access denied"),
      );

      await expect(deliver(job)).rejects.toThrow("Access denied");

      expect(await current(job)).toMatchObject({
        state: "DEAD_LETTERED",
        attemptCount: 1,
        failureCode: "export_access_denied",
        failureSummary: "Access denied",
      });
      expect(
        await prisma.syncRun.findMany({ select: { status: true } }),
      ).toEqual([{ status: "FAILED" }]);
      const authority = issueSyncDispatchAuthority({
        shopId,
        myshopifyDomain: SHOP,
        source: "verified_scheduler",
        correlationId: "status",
      });
      const status = await readCatalogSyncStatus(authority);
      expect(status.map(({ state, syncing }) => ({ state, syncing }))).toEqual(
        status.map(() => ({ state: "FAILED", syncing: false })),
      );

      step.mockResolvedValue({ status: "SUCCEEDED" });
      const next = await syncJob({ correlationId: "sync-again" });
      expect(await deliver(next)).toMatchObject({ state: "SUCCEEDED" });
    });

    it("goes on with a job whose worker stopped in the middle", async () => {
      const step = vi.mocked(runCatalogFactsSyncStep);
      const job = await syncJob();
      // Claimed, then the worker was restarted: nobody renews this lease.
      await claim(job, 1);
      await recoverExpiredRunningAttempts({ now: new Date(Date.now() + 1_000) });

      step.mockResolvedValue({ status: "SUCCEEDED" });

      expect(await deliver(job)).toMatchObject({ state: "SUCCEEDED" });
      expect(step).toHaveBeenLastCalledWith(
        expect.objectContaining({ correlationId: job.correlationId }),
      );
    });

    describe("while a long step runs", () => {
      beforeEach(() => {
        vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
      });

      afterEach(() => {
        vi.useRealTimers();
      });

      const openAttempt = () =>
        prisma.jobAttempt.findFirstOrThrow({ where: { finishedAt: null } });

      it("keeps the job's lease", async () => {
        const job = await syncJob();
        vi.mocked(runCatalogFactsSyncStep).mockImplementation(async () => {
          const { id } = await openAttempt();
          const old = new Date(Date.now() + 1_000);
          await prisma.jobAttempt.update({
            where: { id },
            data: { leaseExpiresAt: old },
          });
          await vi.advanceTimersByTimeAsync(DEFAULT_HEARTBEAT_RENEW_MS);
          await vi.waitFor(async () =>
            expect(
              (await openAttempt()).leaseExpiresAt!.getTime(),
            ).toBeGreaterThan(old.getTime()),
          );
          return { status: "SUCCEEDED" };
        });

        expect(await deliver(job)).toMatchObject({ state: "SUCCEEDED" });
      });

      it.each(
        Object.keys(LONG_STEPS) as LongJobType[],
      )("stops %s once the job was given to another worker", async (jobType) => {
        const job = await syncJob({ jobType });
        const step = LONG_STEPS[jobType] as unknown as Mock<
          (input: { signal?: AbortSignal }) => Promise<never>
        >;
        let stoppedBy: unknown;
        step.mockImplementation(async ({ signal }) => {
          await recoverExpiredRunningAttempts({
            now: new Date(Date.now() + 120_000),
          });
          await vi.advanceTimersByTimeAsync(DEFAULT_HEARTBEAT_RENEW_MS);
          await vi.waitFor(() => expect(signal?.aborted).toBe(true));
          stoppedBy = signal!.reason;
          throw stoppedBy;
        });

        await expect(deliver(job)).rejects.toMatchObject({
          code: "attempt_conflict",
        });

        expect(stoppedBy).toBeInstanceOf(AttemptLeaseLostError);
        // Recovery's record of the lost attempt stands: it cost one try.
        const after = await current(job);
        expect(after.state).toBe("RETRY_WAIT");
        expect(await prisma.jobAttempt.findMany()).toMatchObject([
          { outcome: "LEASE_EXPIRED" },
        ]);
      });
    });

    it("finishes a small store's sync while a large store's goes on (#362)", async () => {
      const queue = getCronQueue();
      await queue.obliterate({ force: true });
      const small = await prisma.shop.create({
        data: { myshopifyDomain: SMALL_SHOP },
      });
      const largeSync = await syncJob({ correlationId: "large" });
      const smallSync = await syncJob({
        correlationId: "small",
        ofShop: small.id,
      });
      const steps: string[] = [];
      vi.mocked(runCatalogFactsSyncStep).mockImplementation(
        async ({ correlationId }) => {
          steps.push(correlationId!);
          const ofSmall = steps.filter((step) => step === "small").length;
          return correlationId === "small" && ofSmall === 5
            ? { status: "SUCCEEDED" }
            : { status: "CONTINUE", backoffMs: 1, reason: "export_partly_read" };
        },
      );

      // One worker takes one job at a time, for all stores.
      for (let turn = 0; turn < 30; turn++) {
        await dispatchPendingJobs();
        const [next] = await queue.getJobs(["waiting", "prioritized"], 0, 0, true);
        if (!next) continue;
        await processCronJob(next);
        await next.remove();
        if ((await current(smallSync)).state === "SUCCEEDED") break;
      }

      expect((await current(smallSync)).state).toBe("SUCCEEDED");
      expect((await current(largeSync)).state).not.toBe("SUCCEEDED");
      // The small store waited for one step of the large one at a time.
      expect(steps.filter((step) => step === "large").length).toBeLessThan(8);
      await queue.obliterate({ force: true });
    });
  });
});
