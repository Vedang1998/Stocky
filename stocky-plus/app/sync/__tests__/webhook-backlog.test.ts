/**
 * Issue 363: a store that changes thousands of products must not wait for
 * minutes, must not hold up other stores, and must still get its sync.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PrismaClient } from "@prisma/client";
import {
  CRON_QUEUE,
  getCronQueue,
  getWebhookQueue,
} from "../../jobs/queue.server";
import { resetTenantJobEnvelopeSecretCache } from "../../tenant/job-envelope.server";
import { resetControlPlanePrismaForTests } from "../control-plane-db.server";
import {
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
    for (const queue of [getWebhookQueue(), getCronQueue()]) {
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
          source: jobType === "catalog-sync" ? "catalog_sync" : jobType,
          queueName: jobType.startsWith("webhook:")
            ? "stocky-webhooks"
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
        };
      }),
    });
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
    for (const job of await getWebhookQueue().getWaiting(0, 9)) {
      await job.remove();
    }
    expect((await dispatchPendingJobs()).enqueued).toBe(10);
  });

  it("takes the change of a second store in the next pass, not after the first store's backlog", async () => {
    const busy = await createShop("busy");
    const quiet = await createShop("quiet");
    await addJobs(busy, "webhook:products/update", 4 * WEBHOOK_QUEUE_WINDOW);
    await dispatchPendingJobs();

    await addJobs(quiet, "webhook:products/update", 3, 1_000);
    for (const job of await getWebhookQueue().getWaiting(0, 9)) {
      await job.remove();
    }
    await dispatchPendingJobs();

    expect(await enqueued(quiet, "webhook:products/update")).toBe(3);
  });

  it("starts a store's product sync while its changes keep arriving", async () => {
    const shopId = await createShop("busy");
    await addJobs(shopId, "webhook:products/update", 4 * WEBHOOK_QUEUE_WINDOW);
    await addJobs(shopId, "catalog-sync", 1, 1_000);

    await dispatchPendingJobs();
    await dispatchPendingJobs();

    expect(await enqueued(shopId, "catalog-sync")).toBe(1);
    expect(await getWebhookQueue().getWaitingCount()).toBe(
      WEBHOOK_QUEUE_WINDOW,
    );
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
});
