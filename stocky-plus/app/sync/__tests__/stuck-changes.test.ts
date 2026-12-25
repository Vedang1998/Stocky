import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PrismaClient } from "@prisma/client";
import { getWebhookQueue } from "../../jobs/queue.server";
import { resetControlPlanePrismaForTests } from "../control-plane-db.server";
import { ingestAuthenticatedWebhook } from "../intake.server";
import {
  claimAttempt,
  completeAttemptRetry,
  completeAttemptSuccess,
} from "../lifecycle.server";
import { STUCK_AFTER_MS, changesAreStuck } from "../stuck-changes.server";
import { transitionToEnqueuedForTests } from "./test-state-helpers";

const SHOP = "stuck-changes.myshopify.com";
const WORKER = "stuck-changes";
const MINUTE = 60_000;

describe("changes from Shopify that are stuck", () => {
  let prisma: PrismaClient;
  let shopId: string;

  beforeAll(async () => {
    process.env.STOCKY_ALLOW_CONTROL_PLANE_URL_FALLBACK = "1";
    await resetControlPlanePrismaForTests();
    prisma = new PrismaClient();
  });

  afterAll(async () => {
    await getWebhookQueue().close();
    await resetControlPlanePrismaForTests();
    await prisma.$disconnect();
  });

  beforeEach(async () => {
    await prisma.$executeRawUnsafe(`
      TRUNCATE TABLE
        "DataIssue", "SyncHealth", "CatalogObservationInFlight",
        "JobReplay", "DeadLetter", "JobAttempt", "JobDispatch",
        "WebhookDelivery", "DurableJob", "DispatchReadyShop",
        "SyncApplicationReceipt"
      CASCADE
    `);
    await prisma.shop.deleteMany({ where: { myshopifyDomain: SHOP } });
    const shop = await prisma.shop.create({
      data: { myshopifyDomain: SHOP, processingEnabled: true },
    });
    shopId = shop.id;
  });

  async function receiveChange(id = 1) {
    const { job } = await ingestAuthenticatedWebhook({
      verifiedShop: SHOP,
      topic: "inventory_items/update",
      webhookId: `stuck-changes-${id}`,
      apiVersion: "2026-07",
      payload: { id, admin_graphql_api_id: `gid://shopify/InventoryItem/${id}` },
    });
    return job!;
  }

  async function start(jobId: string) {
    await transitionToEnqueuedForTests(prisma, jobId);
    const { attempt } = await claimAttempt({
      shopId,
      durableJobId: jobId,
      workerId: WORKER,
      leaseMs: MINUTE,
    });
    return { shopId, durableJobId: jobId, attemptId: attempt.id, workerId: WORKER };
  }

  /** The answer some time after the change came in. */
  const answerAfter = (ms: number) => changesAreStuck(new Date(Date.now() + ms));

  it("are reported once one has waited 15 minutes, not before", async () => {
    expect(await answerAfter(STUCK_AFTER_MS + MINUTE)).toBe(false);
    await receiveChange();
    expect(await answerAfter(STUCK_AFTER_MS - MINUTE)).toBe(false);
    expect(await answerAfter(STUCK_AFTER_MS + MINUTE)).toBe(true);
  });

  it("are reported when Redis has the change and no worker takes it", async () => {
    await transitionToEnqueuedForTests(prisma, (await receiveChange()).id);
    expect(await answerAfter(STUCK_AFTER_MS + MINUTE)).toBe(true);
  });

  it("are not reported while the worker is busy with a flood of others", async () => {
    const waiting = await receiveChange(1);
    await prisma.durableJob.update({
      where: { id: waiting.id },
      data: { createdAt: new Date(Date.now() - 60 * MINUTE) },
    });
    expect(await answerAfter(0)).toBe(true);

    await completeAttemptSuccess(await start((await receiveChange(2)).id));
    expect(await answerAfter(STUCK_AFTER_MS - MINUTE)).toBe(false);
    expect(await answerAfter(STUCK_AFTER_MS + MINUTE)).toBe(true);
  });

  it("are not reported for a change that is tried again because Shopify refuses it", async () => {
    await completeAttemptRetry({
      ...(await start((await receiveChange()).id)),
      backoffMs: MINUTE,
      errorCode: "shopify_unavailable",
      failureSummary: "Shopify answered 503",
      retryClassification: "transient",
    });
    expect(await answerAfter(STUCK_AFTER_MS + MINUTE)).toBe(false);
  });

  it("are not reported for a shop that has uninstalled ProPo", async () => {
    await receiveChange();
    await prisma.shop.update({
      where: { id: shopId },
      data: { processingEnabled: false },
    });
    expect(await answerAfter(STUCK_AFTER_MS + MINUTE)).toBe(false);
  });
});
