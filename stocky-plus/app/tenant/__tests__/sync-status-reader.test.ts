import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { LoaderFunctionArgs } from "react-router";
import type { PrismaClient } from "@prisma/client";
import { resetControlPlanePrismaForTests } from "../../sync/control-plane-db.server";
import {
  readCatalogSyncStatus,
  readFirstCatalogSync,
  readOrderHistoryStatus,
} from "../../sync/sync-status.server";
import { issueTenantAuthority } from "../authority.server";
import { TenantAuthorityError } from "../errors";
import {
  clearCatalogFacts,
  createPrisma,
  resetPublicSchema,
  seedTwoShops,
  wipeSyncControlPlaneTables,
  SHOP_A_DOMAIN,
  SHOP_B_DOMAIN,
} from "./helpers";

const { sessionShop } = vi.hoisted(() => ({ sessionShop: { domain: "" } }));

// Home authenticates through app/shopify.server. Stand in for Shopify's
// session check only; tenant resolution and every query are real.
vi.mock("../../shopify.server", () => ({
  authenticate: {
    admin: async () => ({ admin: {}, session: { shop: sessionShop.domain } }),
  },
}));

const { loader: homeLoader } = await import("../../routes/app._index");

function authority(shopId: string, myshopifyDomain: string) {
  return issueTenantAuthority({
    shopId,
    myshopifyDomain,
    source: "verified_admin_request",
  });
}

describe("catalog sync status reader", () => {
  let prisma: PrismaClient;
  let shopAId: string;
  let shopBId: string;

  beforeAll(async () => {
    process.env.STOCKY_ALLOW_CONTROL_PLANE_URL_FALLBACK ??= "1";
    prisma = createPrisma();
    await resetPublicSchema(prisma);
    await resetControlPlanePrismaForTests();
  });

  beforeEach(async () => {
    await wipeSyncControlPlaneTables(prisma);
    // Home creates a settings row per shop domain; the shops are re-created
    // with new IDs for every test.
    await prisma.shopSettings.deleteMany({});
    await clearCatalogFacts(prisma);
    const shops = await seedTwoShops(prisma);
    shopAId = shops.shopA.id;
    shopBId = shops.shopB.id;
  });

  afterAll(async () => {
    await resetControlPlanePrismaForTests();
    await prisma.$disconnect();
  });

  async function seedRun(
    shopId: string,
    syncDomain: string,
    status: "SUCCEEDED" | "FAILED" | "RUNNING",
    at: string,
  ) {
    const when = new Date(at);
    await prisma.syncRun.create({
      data: {
        shopId,
        syncDomain,
        source: "catalog_sync",
        status,
        correlationId: `corr-${shopId}-${syncDomain}-${at}`,
        startedAt: when,
        completedAt: status === "SUCCEEDED" ? when : null,
        createdAt: when,
      },
    });
  }

  async function seedJob(shopId: string, jobType: string, at: string) {
    return prisma.durableJob.create({
      data: {
        shopId,
        jobType,
        source: "catalog_sync",
        queueName: "cron",
        payloadSchemaVersion: "test",
        sanitizedPayload: {},
        payloadDigest: "test-digest",
        idempotencyKey: `${jobType}:${shopId}:${at}`,
        correlationId: `corr-${shopId}-${jobType}-${at}`,
        authorityVersion: "v1",
        state: "PENDING",
        createdAt: new Date(at),
      },
    });
  }

  describe("the first sync of locations and products", () => {
    const first = () => readFirstCatalogSync(authority(shopAId, SHOP_A_DOMAIN));

    beforeEach(async () => {
      await prisma.shop.updateMany({ data: { createdAt: new Date("2026-11-10T08:00:00Z") } });
    });

    it("is under way until both are in, and does not wait for stock levels", async () => {
      expect(await first()).toBe("stopped");
      await seedJob(shopAId, "catalog-sync", "2026-11-10T08:01:00Z");
      expect(await first()).toBe("under_way");
      await seedRun(shopAId, "locations", "SUCCEEDED", "2026-11-10T08:02:00Z");
      await seedRun(shopAId, "catalog", "RUNNING", "2026-11-10T08:02:00Z");
      expect(await first()).toBe("under_way");
      await seedRun(shopBId, "catalog", "SUCCEEDED", "2026-11-10T08:03:00Z");
      expect(await first()).toBe("under_way");
      await seedRun(shopAId, "catalog", "SUCCEEDED", "2026-11-10T08:04:00Z");
      expect(await first()).toBe("done");
    });

    it("has stopped when the sync gave up, until a new one is asked for", async () => {
      await seedGivenUpSync(shopAId, "2026-11-10T08:01:00Z", "2026-11-10T08:30:00Z");
      await seedRun(shopAId, "locations", "SUCCEEDED", "2026-11-10T08:02:00Z");
      expect(await first()).toBe("stopped");
      await seedJob(shopAId, "catalog-sync", "2026-11-10T09:00:00Z");
      expect(await first()).toBe("under_way");
    });

    it("stays done through later syncs, but not through a reinstall", async () => {
      await seedRun(shopAId, "locations", "SUCCEEDED", "2026-11-10T08:02:00Z");
      await seedRun(shopAId, "catalog", "SUCCEEDED", "2026-11-10T08:04:00Z");
      await seedJob(shopAId, "catalog-sync", "2026-11-11T08:00:00Z");
      expect(await first()).toBe("done");
      await prisma.shop.update({
        where: { id: shopAId },
        data: { reinstalledAt: new Date("2026-11-12T08:00:00Z") },
      });
      expect(await first()).toBe("under_way");
    });
  });

  it("reports every catalog domain as not started for a shop with no history", async () => {
    expect(await readCatalogSyncStatus(authority(shopAId, SHOP_A_DOMAIN))).toEqual([
      {
        domain: "locations",
        state: "NEVER_STARTED",
        detailCode: null,
        lastSucceededAt: null,
        syncing: false,
      },
      {
        domain: "catalog",
        state: "NEVER_STARTED",
        detailCode: null,
        lastSucceededAt: null,
        syncing: false,
      },
      {
        domain: "inventory_levels",
        state: "NEVER_STARTED",
        detailCode: null,
        lastSucceededAt: null,
        syncing: false,
      },
    ]);
  });

  it("returns only the authorised shop's health and run times", async () => {
    await prisma.syncHealth.createMany({
      data: [
        {
          shopId: shopAId,
          syncDomain: "catalog",
          state: "FAILED",
          detailCode: "open_dead_letter",
          detailSummary: "Unresolved dead letter dl_shop_a",
        },
        { shopId: shopBId, syncDomain: "catalog", state: "HEALTHY", detailCode: "latest_succeeded" },
        { shopId: shopBId, syncDomain: "locations", state: "RUNNING", detailCode: "active_work" },
      ],
    });
    await seedRun(shopAId, "catalog", "SUCCEEDED", "2026-11-09T10:00:00Z");
    await seedRun(shopBId, "catalog", "SUCCEEDED", "2026-11-11T08:00:00Z");

    const a = await readCatalogSyncStatus(authority(shopAId, SHOP_A_DOMAIN));
    const b = await readCatalogSyncStatus(authority(shopBId, SHOP_B_DOMAIN));

    expect(a.find((row) => row.domain === "catalog")).toEqual({
      domain: "catalog",
      state: "FAILED",
      detailCode: "open_dead_letter",
      lastSucceededAt: new Date("2026-11-09T10:00:00Z"),
      syncing: false,
    });
    expect(a.find((row) => row.domain === "locations")?.state).toBe("NEVER_STARTED");
    expect(b.find((row) => row.domain === "catalog")).toEqual({
      domain: "catalog",
      state: "HEALTHY",
      detailCode: "latest_succeeded",
      lastSucceededAt: new Date("2026-11-11T08:00:00Z"),
      syncing: false,
    });
    expect(b.find((row) => row.domain === "locations")?.state).toBe("RUNNING");
  });

  it("reports the domains a queued or running catalog sync has not finished yet", async () => {
    await seedJob(shopAId, "catalog-sync", "2026-11-11T09:00:00Z");
    await seedRun(shopAId, "locations", "SUCCEEDED", "2026-11-11T09:00:05Z");
    await seedRun(shopAId, "catalog", "SUCCEEDED", "2026-11-10T09:00:00Z");
    await seedRun(shopAId, "catalog", "RUNNING", "2026-11-11T09:00:06Z");

    const rows = await readCatalogSyncStatus(authority(shopAId, SHOP_A_DOMAIN));
    expect(rows.map((row) => [row.domain, row.syncing])).toEqual([
      ["locations", false],
      ["catalog", true],
      ["inventory_levels", true],
    ]);
  });

  it("does not report a sync for another shop's job, a finished job or another kind of job", async () => {
    await seedJob(shopBId, "catalog-sync", "2026-11-11T09:00:00Z");
    await seedJob(shopAId, "inventory-state-reconcile", "2026-11-11T09:00:00Z");
    const finished = await seedJob(shopAId, "catalog-sync", "2026-11-11T08:00:00Z");
    await prisma.$executeRaw`
      UPDATE "DurableJob" SET state = 'CANCELLED', "cancelledAt" = NOW(), "updatedAt" = NOW()
      WHERE id = ${finished.id}
    `;

    const a = await readCatalogSyncStatus(authority(shopAId, SHOP_A_DOMAIN));
    const b = await readCatalogSyncStatus(authority(shopBId, SHOP_B_DOMAIN));
    expect(a.map((row) => row.syncing)).toEqual([false, false, false]);
    expect(b.map((row) => row.syncing)).toEqual([true, true, true]);
  });

  // Created in its end state: a finished job cannot be reached by an update.
  async function seedGivenUpSync(shopId: string, at: string, gaveUpAt: string) {
    await prisma.durableJob.create({
      data: {
        shopId,
        jobType: "catalog-sync",
        source: "catalog_sync",
        queueName: "cron",
        payloadSchemaVersion: "test",
        sanitizedPayload: {},
        payloadDigest: "test-digest",
        idempotencyKey: `catalog-sync:${shopId}:${at}`,
        correlationId: `corr-${shopId}-catalog-sync-${at}`,
        authorityVersion: "v1",
        state: "DEAD_LETTERED",
        createdAt: new Date(at),
        deadLetteredAt: new Date(gaveUpAt),
      },
    });
  }

  const statesOf = (rows: Awaited<ReturnType<typeof readCatalogSyncStatus>>) =>
    rows.map((row) => row.state);

  // Issue #352: the store's sync gave up after its three exports had
  // succeeded, and Home kept saying it was finishing up.
  it("reports what a sync that gave up did not finish as failed", async () => {
    await prisma.syncHealth.createMany({
      data: ["locations", "catalog", "inventory_levels"].map((syncDomain) => ({
        shopId: shopAId,
        syncDomain,
        state: "DEGRADED" as const,
        detailCode: "compatibility_projection_pending",
      })),
    });
    await seedGivenUpSync(shopAId, "2026-11-11T09:00:00Z", "2026-11-11T11:00:00Z");
    await seedRun(shopAId, "locations", "SUCCEEDED", "2026-11-11T09:00:05Z");
    const a = authority(shopAId, SHOP_A_DOMAIN);
    expect(statesOf(await readCatalogSyncStatus(a))).toEqual([
      "DEGRADED",
      "FAILED",
      "FAILED",
    ]);

    await seedRun(shopAId, "catalog", "SUCCEEDED", "2026-11-11T09:30:00Z");
    await seedRun(shopAId, "inventory_levels", "SUCCEEDED", "2026-11-11T10:00:00Z");
    // The stock came in, but copying it was not finished.
    expect(statesOf(await readCatalogSyncStatus(a))).toEqual([
      "DEGRADED",
      "DEGRADED",
      "FAILED",
    ]);
    expect(
      statesOf(await readCatalogSyncStatus(authority(shopBId, SHOP_B_DOMAIN))),
    ).toEqual(["NEVER_STARTED", "NEVER_STARTED", "NEVER_STARTED"]);
  });

  it("shows a sync that gave up on Home with what to do, until the next one starts", async () => {
    await seedGivenUpSync(shopAId, "2026-11-11T09:00:00Z", "2026-11-11T11:00:00Z");

    const failed = await homeAs(SHOP_A_DOMAIN);
    expect(failed.syncStatus.inProgress).toBe(false);
    expect(failed.syncStatus.attention).toMatchObject({
      tone: "critical",
      heading: "The last sync did not finish",
      message: expect.stringContaining("Sync again"),
    });

    await seedJob(shopAId, "catalog-sync", "2026-11-11T12:00:00Z");
    const again = await homeAs(SHOP_A_DOMAIN);
    expect(again.syncStatus.inProgress).toBe(true);
    expect(again.syncStatus.attention).toBeNull();
  });

  it("goes on syncing until the stock that came in is copied", async () => {
    await seedJob(shopAId, "catalog-sync", "2026-11-11T09:00:00Z");
    for (const syncDomain of ["locations", "catalog", "inventory_levels"]) {
      await seedRun(shopAId, syncDomain, "SUCCEEDED", "2026-11-11T09:01:00Z");
    }
    const rows = await readCatalogSyncStatus(authority(shopAId, SHOP_A_DOMAIN));
    expect(rows.map((row) => row.syncing)).toEqual([false, false, true]);
  });

  it("takes the most recent successful run and ignores runs that did not succeed", async () => {
    await seedRun(shopAId, "inventory_levels", "SUCCEEDED", "2026-11-08T10:00:00Z");
    await seedRun(shopAId, "inventory_levels", "SUCCEEDED", "2026-11-10T10:00:00Z");
    await seedRun(shopAId, "inventory_levels", "FAILED", "2026-11-11T07:00:00Z");
    await seedRun(shopAId, "inventory_levels", "RUNNING", "2026-11-11T09:00:00Z");

    const rows = await readCatalogSyncStatus(authority(shopAId, SHOP_A_DOMAIN));
    expect(rows.find((row) => row.domain === "inventory_levels")?.lastSucceededAt).toEqual(
      new Date("2026-11-10T10:00:00Z"),
    );
  });

  it("leaves out domains that are not part of the catalog sync", async () => {
    await prisma.syncHealth.create({
      data: { shopId: shopAId, syncDomain: "dispatch_queue_presence", state: "FAILED" },
    });
    const rows = await readCatalogSyncStatus(authority(shopAId, SHOP_A_DOMAIN));
    expect(rows.map((row) => row.domain)).toEqual(["locations", "catalog", "inventory_levels"]);
    expect(rows.every((row) => row.state === "NEVER_STARTED")).toBe(true);
  });

  it("does not return the control plane's internal failure summary", async () => {
    await prisma.syncHealth.create({
      data: {
        shopId: shopAId,
        syncDomain: "catalog",
        state: "FAILED",
        detailCode: "failed_sync_run",
        detailSummary: "Failed sync run run_internal_123 without successful successor",
      },
    });
    const rows = await readCatalogSyncStatus(authority(shopAId, SHOP_A_DOMAIN));
    expect(JSON.stringify(rows)).not.toContain("run_internal_123");
  });

  it("refuses an authority that was not issued by a resolver", async () => {
    await prisma.syncHealth.create({
      data: { shopId: shopBId, syncDomain: "catalog", state: "HEALTHY" },
    });
    const forged = {
      shopId: shopBId,
      myshopifyDomain: SHOP_B_DOMAIN,
      source: "verified_admin_request",
      correlationId: "forged",
    } as const;
    await expect(readCatalogSyncStatus(forged)).rejects.toBeInstanceOf(TenantAuthorityError);
  });

  async function homeAs(domain: string) {
    sessionShop.domain = domain;
    const request = new Request("https://app.example.com/app");
    return homeLoader({ request, params: {}, context: {} } as LoaderFunctionArgs);
  }

  it("shows each shop its own sync status on Home", async () => {
    await prisma.syncHealth.createMany({
      data: [
        { shopId: shopAId, syncDomain: "catalog", state: "FAILED", detailCode: "open_dead_letter" },
        { shopId: shopBId, syncDomain: "catalog", state: "HEALTHY", detailCode: "latest_succeeded" },
      ],
    });
    // Recent, because Home warns about a sync that is more than 48 hours old.
    const lastSync = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    await seedRun(shopBId, "catalog", "SUCCEEDED", lastSync);

    const a = await homeAs(SHOP_A_DOMAIN);
    expect(a.syncStatus.attention?.tone).toBe("critical");
    expect(a.syncStatus.rows.find((row) => row.domain === "catalog")).toMatchObject({
      label: "Products",
      badge: { text: "Failed" },
      lastSucceededAt: null,
    });

    const b = await homeAs(SHOP_B_DOMAIN);
    expect(b.syncStatus.attention).toBeNull();
    expect(b.syncStatus.rows.find((row) => row.domain === "catalog")).toMatchObject({
      badge: { text: "Up to date" },
      lastSucceededAt: lastSync,
    });
  });

  // Store-test finding on PR #96: the first sync left Home on "Not synced
  // yet" until a reload, then showed "Needs attention" for a sync that had
  // succeeded.
  it("shows the first sync as in progress on Home, then as up to date", async () => {
    await seedJob(shopAId, "catalog-sync", "2026-11-11T09:00:00Z");

    const during = await homeAs(SHOP_A_DOMAIN);
    expect(during.syncStatus.inProgress).toBe(true);
    expect(during.syncStatus.rows.map((row) => row.badge.text)).toEqual([
      "Syncing",
      "Syncing",
      "Syncing",
    ]);
    expect((await homeAs(SHOP_B_DOMAIN)).syncStatus.inProgress).toBe(false);

    await prisma.$executeRaw`
      UPDATE "DurableJob" SET state = 'CANCELLED', "cancelledAt" = NOW(), "updatedAt" = NOW()
      WHERE "shopId" = ${shopAId}
    `;
    const justNow = new Date().toISOString();
    for (const syncDomain of ["locations", "catalog", "inventory_levels"]) {
      await seedRun(shopAId, syncDomain, "SUCCEEDED", justNow);
      // What the engine records after a successful sync while removal of
      // products missing from Shopify is held.
      await prisma.syncHealth.create({
        data: {
          shopId: shopAId,
          syncDomain,
          state: "DEGRADED",
          detailCode: "absence_reconciliation_uncertain",
        },
      });
    }

    const after = await homeAs(SHOP_A_DOMAIN);
    expect(after.syncStatus.inProgress).toBe(false);
    expect(after.syncStatus.attention).toBeNull();
    expect(after.syncStatus.rows.map((row) => row.badge.text)).toEqual([
      "Up to date",
      "Up to date",
      "Up to date",
    ]);
  });

  describe("order history status", () => {
    // Created directly in the target state: the job state machine only allows
    // forward transitions, so a finished job cannot be reached by an update.
    async function seedOrderJob(
      shopId: string,
      state: "PENDING" | "RUNNING" | "SUCCEEDED" | "FAILED",
      at: string,
    ) {
      const when = new Date(at);
      await prisma.durableJob.create({
        data: {
          shopId,
          jobType: "order-facts-sync",
          source: "order_facts_sync",
          queueName: "cron",
          payloadSchemaVersion: "order-facts-sync-v1",
          sanitizedPayload: {},
          payloadDigest: "test-digest",
          idempotencyKey: `order-facts-sync:${shopId}:${at}`,
          correlationId: `corr-${shopId}-${at}`,
          authorityVersion: "v1",
          state,
          createdAt: when,
          startedAt: state === "PENDING" ? null : when,
          completedAt: state === "SUCCEEDED" || state === "FAILED" ? when : null,
        },
      });
    }

    // Both shops were installed before the jobs below were made.
    beforeEach(async () => {
      await prisma.shop.updateMany({
        data: {
          createdAt: new Date("2026-11-01T00:00:00Z"),
          reinstalledAt: null,
        },
      });
    });

    it("is not started for a shop with no order sync", async () => {
      expect(
        await readOrderHistoryStatus(authority(shopAId, SHOP_A_DOMAIN)),
      ).toBe("not_started");
    });

    it("is importing while the first order sync is queued or running", async () => {
      await seedOrderJob(shopAId, "RUNNING", "2026-11-11T09:00:00Z");
      expect(
        await readOrderHistoryStatus(authority(shopAId, SHOP_A_DOMAIN)),
      ).toBe("importing");
    });

    it("is not started when the only sync failed", async () => {
      await seedOrderJob(shopAId, "FAILED", "2026-11-11T09:00:00Z");
      expect(
        await readOrderHistoryStatus(authority(shopAId, SHOP_A_DOMAIN)),
      ).toBe("not_started");
    });

    it("stays ready while a later sync runs", async () => {
      await seedOrderJob(shopAId, "SUCCEEDED", "2026-11-10T09:00:00Z");
      await seedOrderJob(shopAId, "RUNNING", "2026-11-11T09:00:00Z");
      expect(
        await readOrderHistoryStatus(authority(shopAId, SHOP_A_DOMAIN)),
      ).toBe("ready");
    });

    it("does not count a sync that finished before a reinstall", async () => {
      await seedOrderJob(shopAId, "SUCCEEDED", "2026-11-10T09:00:00Z");
      await prisma.shop.update({
        where: { id: shopAId },
        data: { reinstalledAt: new Date("2026-11-12T00:00:00Z") },
      });
      expect(
        await readOrderHistoryStatus(authority(shopAId, SHOP_A_DOMAIN)),
      ).toBe("not_started");

      await seedOrderJob(shopAId, "RUNNING", "2026-11-12T09:00:00Z");
      expect(
        await readOrderHistoryStatus(authority(shopAId, SHOP_A_DOMAIN)),
      ).toBe("importing");

      await seedOrderJob(shopAId, "SUCCEEDED", "2026-11-12T10:00:00Z");
      expect(
        await readOrderHistoryStatus(authority(shopAId, SHOP_A_DOMAIN)),
      ).toBe("ready");
    });

    it("ignores other shops and other job types", async () => {
      await seedOrderJob(shopBId, "SUCCEEDED", "2026-11-10T09:00:00Z");
      await seedJob(shopAId, "catalog-sync", "2026-11-11T09:00:00Z");
      expect(
        await readOrderHistoryStatus(authority(shopAId, SHOP_A_DOMAIN)),
      ).toBe("not_started");
      expect(
        await readOrderHistoryStatus(authority(shopBId, SHOP_B_DOMAIN)),
      ).toBe("ready");
    });
  });
});
