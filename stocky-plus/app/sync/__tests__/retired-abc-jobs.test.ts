/**
 * What a worker does at start with jobs of the retired weekly ABC type: every
 * open one is cancelled; finished ones and other job types are left alone,
 * and running it twice changes nothing more.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PrismaClient, type DurableJobState } from "@prisma/client";
import {
  getControlPlanePrisma,
  resetControlPlanePrismaForTests,
} from "../control-plane-db.server";
import { cancelRetiredAbcJobs } from "../dispatcher.server";
import { resetTenantJobEnvelopeSecretCache } from "../../tenant/job-envelope.server";
import { forceCancellableStateForTests } from "./test-state-helpers";

const SHOP = "retired-abc-jobs.myshopify.com";
const OPEN_STATES = [
  "PENDING",
  "DISPATCH_LEASED",
  "ENQUEUED",
  "RUNNING",
  "RETRY_WAIT",
] as const;

describe("retire the weekly ABC analysis job", () => {
  let prisma: PrismaClient;
  let shopId: string;

  beforeAll(async () => {
    process.env.STOCKY_ALLOW_CONTROL_PLANE_URL_FALLBACK = "1";
    process.env.TENANT_JOB_ENVELOPE_SECRET =
      process.env.TENANT_JOB_ENVELOPE_SECRET ??
      "test-only-tenant-job-envelope-secret-32b!!";
    resetTenantJobEnvelopeSecretCache();
    await resetControlPlanePrismaForTests();
    prisma = new PrismaClient();
  });

  afterAll(async () => {
    await resetControlPlanePrismaForTests();
    await prisma.$disconnect();
  });

  beforeEach(async () => {
    await prisma.$executeRawUnsafe(`
      TRUNCATE TABLE
        "DataIssue", "JobReplay", "DeadLetter", "JobAttempt", "JobDispatch",
        "WebhookDelivery", "DurableJob", "DispatchReadyShop",
        "SyncApplicationReceipt"
      CASCADE
    `);
    await prisma.shop.deleteMany({ where: { myshopifyDomain: SHOP } });
    shopId = (await prisma.shop.create({ data: { myshopifyDomain: SHOP } })).id;
    await resetControlPlanePrismaForTests();
  });

  async function job(
    key: string,
    jobType: string,
    state: DurableJobState = "PENDING",
  ): Promise<string> {
    const row = await prisma.durableJob.create({
      data: {
        shopId,
        jobType,
        source:
          jobType === "abc-analysis-shop" ? "abc_analysis" : "catalog_sync",
        queueName: "stocky-cron",
        payloadSchemaVersion: `${jobType}-v1`,
        sanitizedPayload: { shopId },
        payloadDigest: key.padEnd(64, "0").slice(0, 64),
        idempotencyKey: key,
        correlationId: `corr-${key}`,
        authorityVersion: "test",
        executionStrategy: "REBUILDABLE_IDEMPOTENT",
        state,
      },
    });
    return row.id;
  }

  // As a superuser the clean-up works whatever the policies say, so the test
  // below proves something only when it runs as the worker's own role.
  it("runs as a role that row security applies to", async () => {
    const [role] = await getControlPlanePrisma().$queryRaw<
      Array<{ name: string; bypasses: boolean }>
    >`
      SELECT rolname AS name, (rolsuper OR rolbypassrls) AS bypasses
      FROM pg_roles WHERE rolname = current_user
    `;
    expect(role).toEqual({ name: "stocky_control_plane", bypasses: false });
  });

  it("cancels open ABC jobs only, and is safe to run again", async () => {
    const open = new Map<string, DurableJobState>();
    for (const state of OPEN_STATES) {
      const id = await job(`abc-${state}`, "abc-analysis-shop");
      await forceCancellableStateForTests(prisma, {
        durableJobId: id,
        shopId,
        target: state,
      });
      open.set(id, state);
    }
    const finished = await job("abc-done", "abc-analysis-shop", "SUCCEEDED");
    const other = await job("catalog", "catalog-sync");

    const states = await prisma.durableJob.findMany({
      where: { id: { in: [...open.keys()] } },
      select: { id: true, state: true },
    });
    expect(new Map(states.map((r) => [r.id, r.state]))).toEqual(open);

    expect(await cancelRetiredAbcJobs()).toBe(open.size);
    expect(await cancelRetiredAbcJobs()).toBe(0);

    const after = await prisma.durableJob.findMany({
      select: {
        id: true,
        state: true,
        failureCode: true,
        cancelledAt: true,
        leaseOwner: true,
        leaseExpiresAt: true,
      },
    });
    const byId = new Map(after.map((r) => [r.id, r]));
    for (const id of open.keys()) {
      expect(byId.get(id)).toMatchObject({
        state: "CANCELLED",
        failureCode: "job_type_retired",
        leaseOwner: null,
        leaseExpiresAt: null,
      });
      expect(byId.get(id)?.cancelledAt).toBeInstanceOf(Date);
    }
    expect(byId.get(finished)).toMatchObject({
      state: "SUCCEEDED",
      failureCode: null,
    });
    expect(byId.get(other)).toMatchObject({
      state: "PENDING",
      failureCode: null,
    });
  });
});
