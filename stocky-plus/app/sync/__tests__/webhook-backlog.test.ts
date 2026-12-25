/**
 * Issue 363: a store that changes thousands of products must not wait for
 * minutes, must not hold up other stores, and must still get its sync.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PrismaClient, type Prisma } from "@prisma/client";
import {
  CRON_QUEUE,
  createCronWorker,
  createOrderWorker,
  getCronQueue,
  getOrderQueue,
  getWebhookQueue,
} from "../../jobs/queue.server";
import { ORDER_FACTS_CRON_QUEUE } from "../../lib/order-facts/sync/constants";
import { resetTenantJobEnvelopeSecretCache } from "../../tenant/job-envelope.server";
import { resetControlPlanePrismaForTests } from "../control-plane-db.server";
import {
  MAX_ACTIVE_IN_TROUBLE,
  MAX_ACTIVE_PER_SHOP_IN_TROUBLE,
  SLOW_WEBHOOK_MS,
  TROUBLE_MEMORY_MS,
  WEBHOOK_QUEUE_WINDOW,
  dispatchPendingJobs,
} from "../dispatcher.server";
import { buildFairClaimJobCandidateExplainSql } from "../fair-claim-query.server";

const DOMAIN_PREFIX = "webhook-backlog-";

describe("a backlog of webhooks (issue 363)", () => {
  let prisma: PrismaClient;

  beforeAll(async () => {
    process.env.STOCKY_ALLOW_CONTROL_PLANE_URL_FALLBACK = "1";
    process.env.TENANT_JOB_ENVELOPE_SECRET ??=
      "test-only-tenant-job-envelope-secret-32b!!";
    resetTenantJobEnvelopeSecretCache();
    await resetControlPlanePrismaForTests();
    prisma = new PrismaClient();
  });

  afterAll(async () => {
    await emptyQueues();
    await resetControlPlanePrismaForTests();
    await prisma.$disconnect();
  });

  beforeEach(async () => {
    await prisma.$executeRawUnsafe(`
      TRUNCATE TABLE
        "DataIssue", "SyncHealth", "JobReplay", "DeadLetter", "JobAttempt",
        "JobDispatch", "WebhookDelivery", "DurableJob", "DispatchReadyShop",
        "SyncApplicationReceipt"
      CASCADE
    `);
    await prisma.shop.deleteMany({
      where: { myshopifyDomain: { startsWith: DOMAIN_PREFIX } },
    });
    await emptyQueues();
  });

  async function emptyQueues() {
    for (const queue of [getWebhookQueue(), getCronQueue(), getOrderQueue()]) {
      await queue.obliterate({ force: true });
    }
  }

  async function createShop(name: string): Promise<string> {
    const shop = await prisma.shop.create({
      data: { myshopifyDomain: `${DOMAIN_PREFIX}${name}.myshopify.com` },
    });
    return shop.id;
  }

  /** Jobs that have been waiting since `ageMs` ago, oldest first. */
  async function addJobs(
    shopId: string,
    jobType: string,
    count: number,
    ageMs = 60_000,
    fields: Partial<Prisma.DurableJobCreateManyInput> = {},
  ) {
    const start = Date.now() - ageMs;
    await prisma.durableJob.createMany({
      data: Array.from({ length: count }, (_, index) => {
        const id = `${shopId}-${jobType.replace(/\W/g, "-")}-${index}`;
        const at = new Date(start + index);
        return {
          id,
          shopId,
          jobType,
          source: jobType.startsWith("webhook:")
            ? jobType
            : jobType.replaceAll("-", "_"),
          queueName: jobType.startsWith("webhook:")
            ? "stocky-webhooks"
            : jobType.startsWith("order-facts-")
              ? ORDER_FACTS_CRON_QUEUE
              : CRON_QUEUE,
          payloadSchemaVersion: "v1",
          sanitizedPayload: {},
          payloadDigest: "e".repeat(64),
          idempotencyKey: id,
          correlationId: id,
          authorityVersion: "tenant-job-envelope-v3",
          executionStrategy: "ATOMIC_APPLICATION_RECEIPT" as const,
          nextEligibleAt: at,
          createdAt: at,
          ...fields,
        };
      }),
    });
  }

  /** The workers take this many webhooks out of the queue. */
  async function workOff(count: number) {
    for (const job of await getWebhookQueue().getWaiting(0, count - 1)) {
      await job.remove();
    }
  }

  const enqueued = (shopId: string, jobType: string) =>
    prisma.durableJob.count({ where: { shopId, jobType, state: "ENQUEUED" } });

  it("moves many changes of one store in a pass, and no more than the queue has room for", async () => {
    const shopId = await createShop("busy");
    await addJobs(shopId, "webhook:products/update", 3 * WEBHOOK_QUEUE_WINDOW);

    const first = await dispatchPendingJobs();
    expect(first).toMatchObject({
      enqueued: WEBHOOK_QUEUE_WINDOW,
      webhookQueueFull: false,
    });

    const second = await dispatchPendingJobs();
    expect(second).toMatchObject({ enqueued: 0, webhookQueueFull: true });
    expect(await getWebhookQueue().getWaitingCount()).toBe(
      WEBHOOK_QUEUE_WINDOW,
    );

    // The workers take 10, and the next pass brings 10 more.
    await workOff(10);
    expect((await dispatchPendingJobs()).enqueued).toBe(10);
  });

  it("counts the room of the queue over all the stores of a pass", async () => {
    const busy = await createShop("busy");
    await addJobs(busy, "webhook:products/update", WEBHOOK_QUEUE_WINDOW - 2);
    await dispatchPendingJobs();
    for (const name of ["one", "two", "three", "four", "five", "six"]) {
      const shopId = await createShop(name);
      await addJobs(shopId, "webhook:products/update", 1, 1_000);
    }

    // The first round looks at four stores, and the next one at two more.
    expect((await dispatchPendingJobs({ batchSize: 4 })).enqueued).toBe(2);
    expect(await getWebhookQueue().getWaitingCount()).toBe(
      WEBHOOK_QUEUE_WINDOW,
    );
  });

  it("takes the change of a second store in the next pass, not after the first store's backlog", async () => {
    const busy = await createShop("busy");
    const quiet = await createShop("quiet");
    await addJobs(busy, "webhook:products/update", 4 * WEBHOOK_QUEUE_WINDOW);
    await dispatchPendingJobs();

    await addJobs(quiet, "webhook:products/update", 3, 1_000);
    await workOff(10);
    await dispatchPendingJobs();

    expect(await enqueued(quiet, "webhook:products/update")).toBe(3);
  });

  it.each([1, 2])(
    "lets busy stores take turns when the queue has %i free places a pass",
    async (places) => {
      const shops: string[] = [];
      for (const name of ["one", "two", "three"]) {
        const shopId = await createShop(name);
        await addJobs(shopId, "webhook:products/update", 100);
        shops.push(shopId);
      }
      await dispatchPendingJobs();
      const counts = () =>
        Promise.all(
          shops.map((shopId) => enqueued(shopId, "webhook:products/update")),
        );
      const before = await counts();
      let previous = before;

      const passes = 6;
      for (let pass = 0; pass < passes; pass++) {
        await workOff(places);
        expect((await dispatchPendingJobs()).enqueued).toBe(places);
        // Every free place goes to another store.
        const now = await counts();
        expect(now.filter((count, i) => count > previous[i]!)).toHaveLength(
          places,
        );
        previous = now;
      }

      const given = (await counts()).map((count, i) => count - before[i]!);
      expect(given).toEqual(Array(3).fill((passes * places) / 3));
    },
  );

  it("keeps the turn of a store while the queue is full, and still sends the sync of the store behind it", async () => {
    const full = await createShop("full");
    await addJobs(full, "webhook:products/update", WEBHOOK_QUEUE_WINDOW);
    await dispatchPendingJobs();

    const waiting = await createShop("waiting");
    await addJobs(waiting, "webhook:products/update", 1, 2_000);
    const behind = await createShop("behind");
    await addJobs(behind, "catalog-sync", 1, 1_000);
    const turn = () =>
      prisma.dispatchReadyShop.findUniqueOrThrow({
        where: { shopId: waiting },
        select: { nextDispatchAt: true, lastServedAt: true },
      });
    const before = await turn();

    // One store a round, so the second round has to pass over the first store.
    expect((await dispatchPendingJobs({ batchSize: 1 })).enqueued).toBe(1);

    expect(await enqueued(behind, "catalog-sync")).toBe(1);
    expect(await turn()).toEqual(before);
  });

  it("starts the syncs of all stores in the first pass, also when webhooks alone would fill it", async () => {
    const busy = await createShop("busy");
    await addJobs(busy, "webhook:products/update", 4 * WEBHOOK_QUEUE_WINDOW);
    await addJobs(busy, "catalog-sync", 1, 1_000);
    const other = await createShop("other");
    await addJobs(other, "catalog-sync", 1, 1_000);

    await dispatchPendingJobs();

    expect(await enqueued(busy, "catalog-sync")).toBe(1);
    expect(await enqueued(other, "catalog-sync")).toBe(1);
  });

  it("sends the signal a waiting sync needs although the queue is full of changes", async () => {
    const shopId = await createShop("busy");
    await addJobs(shopId, "webhook:products/update", 2 * WEBHOOK_QUEUE_WINDOW);
    await dispatchPendingJobs();
    await addJobs(shopId, "webhook:bulk_operations/finish", 1, 1_000);

    await dispatchPendingJobs();

    expect(await enqueued(shopId, "webhook:bulk_operations/finish")).toBe(1);
  });

  describe("a store that Shopify does not answer (issue 545)", () => {
    const TOPIC = "webhook:products/update";

    const FAILED = {
      state: "RETRY_WAIT",
      attemptCount: 1,
      failureCode: "processor_error",
    } as const;

    /** Workers have had these webhooks of the store in work since `ageMs` ago. */
    async function addInWork(shopId: string, count: number, ageMs: number) {
      const work = {
        startedAt: new Date(Date.now() - ageMs),
        leaseExpiresAt: new Date(Date.now() + 60_000),
      };
      await addJobs(shopId, "webhook:orders/create", count, ageMs, {
        state: "RUNNING",
        attemptCount: 1,
        ...work,
      });
      const jobs = await prisma.durableJob.findMany({
        where: { shopId, state: "RUNNING" },
        select: { id: true },
      });
      await prisma.jobAttempt.createMany({
        data: jobs.map(({ id }) => ({
          shopId,
          durableJobId: id,
          attemptNumber: 1,
          workerId: "test",
          ...work,
        })),
      });
    }

    async function finishWork(shopId: string) {
      await prisma.jobAttempt.updateMany({
        where: { shopId },
        data: { finishedAt: new Date(), outcome: "SUCCEEDED" },
      });
      await prisma.durableJob.updateMany({
        where: { shopId, state: "ENQUEUED" },
        data: { state: "RUNNING" },
      });
      await prisma.durableJob.updateMany({
        where: { shopId, state: "RUNNING" },
        data: { state: "SUCCEEDED", completedAt: new Date() },
      });
    }

    it("gives the store nothing more, and the other stores everything", async () => {
      const silent = await createShop("silent");
      await addInWork(silent, MAX_ACTIVE_PER_SHOP_IN_TROUBLE, 2 * SLOW_WEBHOOK_MS);
      await addJobs(silent, TOPIC, 20);
      await addJobs(silent, "catalog-sync", 1);
      const healthy = await createShop("healthy");
      await addJobs(healthy, TOPIC, 20, 1_000);

      const pass = await dispatchPendingJobs();

      expect(await enqueued(silent, TOPIC)).toBe(0);
      expect(await enqueued(silent, "catalog-sync")).toBe(1);
      expect(await enqueued(healthy, TOPIC)).toBe(20);
      expect(pass.webhooksHeldBack).toBe(true);
    });

    it("gives the store all places again once its webhooks are done", async () => {
      const silent = await createShop("silent");
      await addInWork(silent, MAX_ACTIVE_PER_SHOP_IN_TROUBLE, 2 * SLOW_WEBHOOK_MS);
      await addJobs(silent, TOPIC, 20);
      await dispatchPendingJobs();
      expect(await enqueued(silent, TOPIC)).toBe(0);

      await finishWork(silent);

      expect(await dispatchPendingJobs()).toMatchObject({
        enqueued: 20,
        webhooksHeldBack: false,
      });
    });

    it("does not hold back a store whose webhooks have only just started", async () => {
      const busy = await createShop("busy");
      await addInWork(busy, 5, 0);
      await addJobs(busy, TOPIC, 20);

      expect((await dispatchPendingJobs()).enqueued).toBe(20);
    });

    it("tries a store with a failed webhook two at a time until none is left", async () => {
      const failing = await createShop("failing");
      await addJobs(failing, TOPIC, 6, 60_000, FAILED);

      for (let pass = 0; pass < 4; pass++) await dispatchPendingJobs();
      expect(await enqueued(failing, TOPIC)).toBe(
        MAX_ACTIVE_PER_SHOP_IN_TROUBLE,
      );

      for (let pass = 0; pass < 4; pass++) {
        await finishWork(failing);
        await dispatchPendingJobs();
      }
      expect(
        await prisma.durableJob.count({
          where: { shopId: failing, state: "RETRY_WAIT" },
        }),
      ).toBe(0);
    });

    it("gives a store all places again a minute after its last failure", async () => {
      const recovered = await createShop("recovered");
      await addJobs(recovered, TOPIC, 6, 2 * TROUBLE_MEMORY_MS, {
        ...FAILED,
        updatedAt: new Date(Date.now() - TROUBLE_MEMORY_MS),
      });

      expect((await dispatchPendingJobs()).enqueued).toBe(6);
    });

    it("keeps places free for the others when many stores are in trouble, and lets those take turns", async () => {
      const silent: string[] = [];
      for (const name of ["a", "b", "c", "d"]) {
        const shopId = await createShop(name);
        await addJobs(shopId, TOPIC, 10, 60_000, FAILED);
        silent.push(shopId);
      }
      const healthy = await createShop("healthy");
      await addJobs(healthy, TOPIC, 5, 1_000);
      const inQueue = () =>
        prisma.durableJob.count({
          where: { shopId: { in: silent }, state: "ENQUEUED" },
        });

      for (let pass = 0; pass < 3; pass++) await dispatchPendingJobs();
      expect(await inQueue()).toBe(MAX_ACTIVE_IN_TROUBLE);
      expect(await enqueued(healthy, TOPIC)).toBe(5);

      const served = new Set<string>();
      for (let pass = 0; pass < 4; pass++) {
        for (const shopId of silent) {
          if (await enqueued(shopId, TOPIC)) served.add(shopId);
          await finishWork(shopId);
        }
        await dispatchPendingJobs();
      }
      expect(served.size).toBe(silent.length);
    });
  });

  it("finds the next jobs of a store without reading its whole backlog", async () => {
    const shopId = await createShop("busy");
    await addJobs(shopId, "webhook:products/update", 10_000);
    await prisma.$executeRawUnsafe(`ANALYZE "DurableJob"`);

    const rows = await prisma.$queryRaw<Array<{ "QUERY PLAN": string }>>(
      buildFairClaimJobCandidateExplainSql({
        now: new Date(),
        batchSize: 50,
        maxPerShop: 50,
        shops: [{ shopId, ordinal: 1 }],
        jobClass: "webhook",
      }),
    );
    const plan = rows.map((row) => row["QUERY PLAN"]).join("\n");
    const read =
      /"DurableJob_shop_claim_pending_idx".*?actual time=\S+ rows=(\d+)/.exec(
        plan,
      );
    expect(Number(read?.[1])).toBe(50);
    expect(plan).not.toContain('Seq Scan on "DurableJob"');
  });

  it("syncs a store's products while another store's order import runs (#362)", async () => {
    const importing = await createShop("importing");
    const installing = await createShop("installing");
    await addJobs(importing, "order-facts-sync", 1);
    await dispatchPendingJobs();
    await addJobs(installing, "catalog-sync", 1);
    await dispatchPendingJobs();

    let finishImport = () => {};
    const importRuns = new Promise<void>((resolve) => {
      finishImport = resolve;
    });
    const started: string[] = [];
    const run = async (job: { name: string }) => {
      started.push(job.name);
      if (job.name === "order-facts-sync") await importRuns;
    };
    const workers = [createCronWorker(run), createOrderWorker(run)];
    try {
      await expect.poll(() => started, { timeout: 5_000 }).toHaveLength(2);
      expect(started.sort()).toEqual(["catalog-sync", "order-facts-sync"]);
    } finally {
      finishImport();
      await Promise.all(workers.map((worker) => worker.close()));
    }
  });
});
