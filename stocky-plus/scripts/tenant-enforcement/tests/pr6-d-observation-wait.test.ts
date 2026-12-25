/**
 * A job that meets another job's still-open observation of the same order
 * waits and comes back. The import leaves that order for a later pass and
 * imports the rest of the file; a webhook job is retried. Neither records
 * the wait as a failure.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { PrismaClient } from "@prisma/client";
import {
  runOrderFactsReconcileJob,
  runOrderFactsSyncJob,
} from "../../../app/jobs/workers/order-facts/sync-jobs";
import {
  ORDER_FACTS_CURSOR_SWEEP,
  ORDER_FACTS_HEALTH_DOMAIN,
  ORDER_FACTS_OBSERVATION_WAIT_EXHAUSTED_CODE,
  ORDER_FACTS_OBSERVATION_WAIT_EXHAUSTED_REASON,
  ORDER_FACTS_OBSERVATION_WAIT_REASON,
  ORDER_FACTS_OBSERVATION_WAIT_RECONCILE_RETRY_MS,
  ORDER_FACTS_OBSERVATION_WAIT_RETRY_MS,
} from "../../../app/lib/order-facts/sync/constants";
import { processOrderFactsWebhookJob } from "../../../app/lib/order-facts/sync";
import { recordOrderFactsDataIssue } from "../../../app/lib/order-facts/sync/control-plane";
import {
  BULK_POLL_INTERVAL_MS,
  BULK_POLL_MAX_ATTEMPTS,
} from "../../../app/lib/catalog-facts/ingest/checkpoint";
import { runOrderFactsImportStep } from "../../../app/lib/order-facts/sync/import";
import { runOrderFactsReconcileStep } from "../../../app/lib/order-facts/sync/reconcile";
import type { DirectOrderObservationHandle } from "../../../app/lib/order-facts/sync/observations";
import {
  getControlPlanePrisma,
  resetControlPlanePrismaForTests,
} from "../../../app/sync/control-plane-db.server";
import {
  AHEAD_UPDATED_ISO,
  D_NOW,
  IN_WINDOW_ISO,
  SHOP_A_DOMAIN,
  bulkARoot,
  countActiveOrderObservations,
  countForShop,
  countSyncApplicationReceipts,
  createOrderFactsAdmin,
  endOrderObservation,
  inWindowHeader,
  jsonlLines,
  openOrderObservation,
  queryForShop,
  setupPr6DDatabase,
  standardStore,
  webhookWork,
  withTxnHost,
} from "./pr6-d-pg-harness";

describe("order jobs that meet another job's open read of the same order", () => {
  let prisma: PrismaClient;
  let shopAId: string;

  beforeAll(async () => {
    ({ prisma, shopAId } = await setupPr6DDatabase());
  }, 600_000);

  afterAll(async () => {
    await resetControlPlanePrismaForTests();
    await prisma?.$disconnect();
  });

  function factCount(gid: string): Promise<number> {
    return countForShop(
      shopAId,
      `SELECT count(*)::int AS n FROM "ShopifyOrderFact" WHERE "shopifyGid" = $1`,
      [gid],
    );
  }

  const activeObservationCount = (gid: string) =>
    countActiveOrderObservations(shopAId, gid);
  const openWebhookObservation = (gid: string) =>
    openOrderObservation(shopAId, gid);
  const endWebhookObservation = (handle: DirectOrderObservationHandle) =>
    endOrderObservation(shopAId, handle);

  function runImport(input: {
    key: string;
    admin: ReturnType<typeof createOrderFactsAdmin>;
    roots: Record<string, unknown>[];
    parentTransportMaxRequests?: number;
    finalAttempt?: boolean;
  }) {
    return withTxnHost(shopAId, (db) =>
      runOrderFactsImportStep({
        db,
        admin: input.admin,
        shop: { id: shopAId, myshopifyDomain: SHOP_A_DOMAIN },
        shopId: shopAId,
        durableJobId: input.key,
        correlationId: input.key,
        jsonlSource: jsonlLines(input.roots),
        pollBulkOperation: false,
        expectedObjectCount: String(input.roots.length),
        expectedRootObjectCount: String(input.roots.length),
        parentTransportMaxRequests: input.parentTransportMaxRequests,
        finalAttempt: input.finalAttempt,
      }),
    );
  }

  /** The import as the worker starts it. */
  function runImportJob(input: {
    key: string;
    admin: ReturnType<typeof createOrderFactsAdmin>;
    gids: string[];
    signal?: AbortSignal;
  }) {
    return withTxnHost(shopAId, (db) =>
      runOrderFactsSyncJob({
        authority: {
          shopId: shopAId,
          myshopifyDomain: SHOP_A_DOMAIN,
          source: "verified_job",
          correlationId: input.key,
        },
        admin: input.admin,
        db,
        durableJobId: input.key,
        correlationId: input.key,
        payload: {
          pollBulkOperation: false,
          expectedObjectCount: String(input.gids.length),
          expectedRootObjectCount: String(input.gids.length),
        },
        jsonlSource: jsonlLines(
          input.gids.map((gid) =>
            bulkARoot(gid, { currentSubtotalLineItemsQuantity: 0 }),
          ),
        ),
        signal: input.signal,
      }),
    );
  }

  function latestIssue() {
    return getControlPlanePrisma().dataIssue.findFirst({
      where: { shopId: shopAId },
      orderBy: { createdAt: "desc" },
    });
  }

  function latestRun(key: string) {
    return getControlPlanePrisma().syncRun.findFirst({
      where: { shopId: shopAId, correlationId: key },
      orderBy: { createdAt: "desc" },
    });
  }

  function issueCount(): Promise<number> {
    return getControlPlanePrisma().dataIssue.count({
      where: { shopId: shopAId },
    });
  }

  function orderHealth() {
    return getControlPlanePrisma().syncHealth.findUnique({
      where: {
        shopId_syncDomain: {
          shopId: shopAId,
          syncDomain: ORDER_FACTS_HEALTH_DOMAIN,
        },
      },
    });
  }

  it("imports the other orders, records no failure, and finishes on the next pass", async () => {
    const key = "import-wait-two-orders";
    const busyGid = "gid://shopify/Order/wait-busy";
    const quietGid = "gid://shopify/Order/wait-quiet";
    const admin = createOrderFactsAdmin({
      stores: {
        [busyGid]: standardStore(busyGid),
        [quietGid]: standardStore(quietGid),
      },
    });
    const roots = [
      bulkARoot(busyGid, { currentSubtotalLineItemsQuantity: 0 }),
      bulkARoot(quietGid, { currentSubtotalLineItemsQuantity: 0 }),
    ];
    const issuesBefore = await issueCount();
    const webhook = await openWebhookObservation(busyGid);

    const waiting = await runImport({ key, admin, roots });

    expect(waiting, JSON.stringify(waiting)).toEqual({
      status: "CONTINUE",
      backoffMs: ORDER_FACTS_OBSERVATION_WAIT_RETRY_MS,
      reason: ORDER_FACTS_OBSERVATION_WAIT_REASON,
    });
    expect(await factCount(busyGid)).toBe(0);
    expect(await factCount(quietGid)).toBe(1);
    expect(await issueCount()).toBe(issuesBefore);
    const runWhileWaiting = await latestRun(key);
    expect(runWhileWaiting?.status).not.toBe("PARTIAL_FAILURE");
    expect(runWhileWaiting?.errorCode).toBeNull();
    expect(runWhileWaiting?.completedAt).toBeNull();
    expect((await orderHealth())?.state).not.toBe("DEGRADED");

    await endWebhookObservation(webhook);
    const finished = await runImport({ key, admin, roots });

    expect(finished.status, JSON.stringify(finished)).toBe("SUCCEEDED");
    if (finished.status !== "SUCCEEDED") return;
    expect(finished.verifiedReplayApplies).toBe(1);
    expect(finished.bulkDirectApplies).toBe(1);
    expect(await factCount(busyGid)).toBe(1);
    expect(await factCount(quietGid)).toBe(1);
    expect(await issueCount()).toBe(issuesBefore);
    const runAfter = await latestRun(key);
    expect(runAfter?.id).toBe(runWhileWaiting?.id);
    expect(runAfter?.status).toBe("SUCCEEDED");
    expect((await orderHealth())?.state).toBe("HEALTHY");
  });

  it("waits the same way when the import re-reads a changed order itself", async () => {
    const key = "import-wait-fallback";
    const gid = "gid://shopify/Order/wait-fallback";
    const admin = createOrderFactsAdmin({
      stores: { [gid]: standardStore(gid) },
    });
    // An export line older than the order in Shopify sends the import to its
    // own direct read of the order.
    const roots = [
      bulkARoot(gid, {
        currentSubtotalLineItemsQuantity: 0,
        updatedAt: "2026-01-01T00:00:00Z",
      }),
    ];
    const issuesBefore = await issueCount();
    const webhook = await openWebhookObservation(gid);

    const waiting = await runImport({ key, admin, roots });

    expect(waiting, JSON.stringify(waiting)).toEqual({
      status: "CONTINUE",
      backoffMs: ORDER_FACTS_OBSERVATION_WAIT_RETRY_MS,
      reason: ORDER_FACTS_OBSERVATION_WAIT_REASON,
    });
    expect(
      admin.calls.some((call) => call.name === "OrderFactById"),
    ).toBe(true);
    expect(await factCount(gid)).toBe(0);
    expect(await issueCount()).toBe(issuesBefore);
    // Only the webhook job's observation is still open; the import closed its own.
    expect(await activeObservationCount(gid)).toBe(1);

    await endWebhookObservation(webhook);
    const finished = await runImport({ key, admin, roots });

    expect(finished.status, JSON.stringify(finished)).toBe("SUCCEEDED");
    if (finished.status !== "SUCCEEDED") return;
    expect(finished.fallbackOrders).toBe(1);
    expect(await factCount(gid)).toBe(1);
    expect(await activeObservationCount(gid)).toBe(0);
    expect(await issueCount()).toBe(issuesBefore);
  });

  it("still reports a partial failure when another order in the pass is really incomplete", async () => {
    const key = "import-wait-with-incomplete";
    const busyGid = "gid://shopify/Order/wait-mixed-busy";
    const changedGid = "gid://shopify/Order/wait-mixed-changed";
    const admin = createOrderFactsAdmin({
      stores: {
        [busyGid]: standardStore(busyGid),
        [changedGid]: standardStore(changedGid),
      },
    });
    const roots = [
      bulkARoot(busyGid, { currentSubtotalLineItemsQuantity: 0 }),
      // Changed since the export, and one Shopify request per order leaves
      // nothing for the re-read: this order is incomplete, not waiting.
      bulkARoot(changedGid, {
        currentSubtotalLineItemsQuantity: 0,
        updatedAt: "2026-01-01T00:00:00Z",
      }),
    ];
    const issuesBefore = await issueCount();
    const webhook = await openWebhookObservation(busyGid);

    const result = await runImport({
      key,
      admin,
      roots,
      parentTransportMaxRequests: 1,
    });

    expect(result, JSON.stringify(result)).toEqual({
      status: "PARTIAL_FAILURE",
      reason: "import_incomplete",
    });
    expect(await factCount(busyGid)).toBe(0);
    expect(await factCount(changedGid)).toBe(0);
    expect(await issueCount()).toBe(issuesBefore + 1);
    expect((await latestIssue())?.reasonCode).toBe("ORDER_FACTS_IMPORT_PARTIAL");
    expect((await latestRun(key))?.status).toBe("PARTIAL_FAILURE");
    await endWebhookObservation(webhook);
  });

  it("still stops the pass and records the failure when an order cannot be applied for another reason", async () => {
    const key = "import-wait-with-error";
    const busyGid = "gid://shopify/Order/wait-error-busy";
    const brokenGid = "gid://shopify/Order/wait-error-broken";
    const admin = createOrderFactsAdmin({
      stores: {
        [busyGid]: standardStore(busyGid),
        [brokenGid]: standardStore(brokenGid),
      },
    });
    const brokenRoot = bulkARoot(brokenGid, {
      currentSubtotalLineItemsQuantity: 0,
    });
    delete brokenRoot.confirmed;
    const roots = [
      bulkARoot(busyGid, { currentSubtotalLineItemsQuantity: 0 }),
      brokenRoot,
    ];
    const issuesBefore = await issueCount();
    const webhook = await openWebhookObservation(busyGid);

    const result = await runImport({ key, admin, roots });

    expect(result, JSON.stringify(result)).toEqual({
      status: "PARTIAL_FAILURE",
      reason: "confirmed omitted from selected Bulk A projection",
    });
    expect(await issueCount()).toBe(issuesBefore + 1);
    expect((await latestRun(key))?.status).toBe("PARTIAL_FAILURE");
    await endWebhookObservation(webhook);
  });

  it.each([
    ["the rest of the file and the run", ["1", "2"]],
    ["the run, with nothing left to import", ["only"]],
  ])("leaves %s to the worker that took the job over", async (_what, names) => {
    const key = `import-lost-job-${names.length}`;
    const gids = names.map((name) => `gid://shopify/Order/lost-${name}`);
    const shopify = createOrderFactsAdmin({
      stores: Object.fromEntries(gids.map((gid) => [gid, standardStore(gid)])),
    });
    // The job is lost while the first order is being read.
    const lost = new AbortController();
    const admin: typeof shopify = {
      ...shopify,
      graphql: async (query, options) => {
        const answer = await shopify.graphql(query, options);
        if (JSON.stringify(options?.variables ?? {}).includes(gids[0])) {
          lost.abort(new Error("lost"));
        }
        return answer;
      },
    };
    const issuesBefore = await issueCount();

    await expect(
      runImportJob({ key, admin, gids, signal: lost.signal }),
    ).rejects.toThrow("lost");

    expect(await factCount(gids[0])).toBe(1);
    for (const gid of gids.slice(1)) expect(await factCount(gid)).toBe(0);
    expect(await issueCount()).toBe(issuesBefore);
    const run = await latestRun(key);
    expect(run?.status).not.toBe("PARTIAL_FAILURE");
    expect(run?.errorCode).toBeNull();
    expect(run?.completedAt).toBeNull();
  });

  it.each([
    ["for the shop's time zone", "ShopTimezoneCurrency", 0],
    ["how far the export is", "CatalogFactBulkOperation(", 1],
  ])(
    "asks for no export and fails no run once it lost the job while it asked %s",
    async (_what, operation, exports) => {
      const key = `import-lost-${exports}`;
      const shopify = createOrderFactsAdmin({
        stores: {},
        bulk: { id: `gid://shopify/BulkOperation/${key}`, status: "FAILED" },
      });
      const lost = new AbortController();

      await expect(
        withTxnHost(shopAId, (db) =>
          runOrderFactsImportStep({
            db,
            admin: {
              graphql: async (query, options) => {
                const answer = await shopify.graphql(query, options);
                if (query.includes(operation)) lost.abort(new Error("lost"));
                return answer;
              },
            },
            shop: { id: shopAId, myshopifyDomain: SHOP_A_DOMAIN },
            shopId: shopAId,
            durableJobId: key,
            correlationId: key,
            signal: lost.signal,
          }),
        ),
      ).rejects.toThrow("lost");

      expect(
        shopify.calls.filter(
          (call) => call.name === "CatalogFactBulkOperationRunQuery",
        ),
      ).toHaveLength(exports);
      expect(await latestRun(key)).toMatchObject({
        status: "RUNNING",
        errorCode: null,
      });
    },
  );

  it("hands the wait to the worker as a continuation, not a partial failure", async () => {
    const key = "import-wait-worker";
    const gid = "gid://shopify/Order/wait-worker";
    const admin = createOrderFactsAdmin({
      stores: { [gid]: standardStore(gid) },
    });
    const runJob = () => runImportJob({ key, admin, gids: [gid] });
    const webhook = await openWebhookObservation(gid);

    expect(await runJob()).toEqual({
      status: "CONTINUE",
      backoffMs: ORDER_FACTS_OBSERVATION_WAIT_RETRY_MS,
      reason: ORDER_FACTS_OBSERVATION_WAIT_REASON,
    });

    await endWebhookObservation(webhook);
    expect(await runJob()).toEqual({ status: "SUCCEEDED" });
    expect(await factCount(gid)).toBe(1);
  });

  it("asks for a retry of a webhook job that meets another job's open read, and closes its own", async () => {
    const gid = "gid://shopify/Order/wait-webhook-held";
    const now = new Date().toISOString();
    const admin = createOrderFactsAdmin({
      stores: {
        [gid]: standardStore(gid, {
          header: inWindowHeader({
            id: gid,
            createdAt: now,
            updatedAt: now,
            processedAt: now,
          }),
        }),
      },
    });
    const work = webhookWork({
      shopId: shopAId,
      topic: "orders/edited",
      projection: { order_edit: { id: 1, order_id: "wait-webhook-held" } },
      receivedAt: new Date(),
    });
    const runWebhook = () =>
      withTxnHost(shopAId, (db) =>
        processOrderFactsWebhookJob({
          db,
          admin,
          shop: { id: shopAId, myshopifyDomain: SHOP_A_DOMAIN },
          work,
        }),
      );
    const earlier = await openWebhookObservation(gid);

    const held = await runWebhook();

    expect(held).toEqual({
      status: "incomplete",
      reason: ORDER_FACTS_OBSERVATION_WAIT_REASON,
      orderGid: gid,
      refundGid: null,
    });
    expect(await factCount(gid)).toBe(0);
    expect(await activeObservationCount(gid)).toBe(1);

    await endWebhookObservation(earlier);
    const retried = await runWebhook();

    expect(retried.status, JSON.stringify(retried)).toBe("applied");
    expect(await factCount(gid)).toBe(1);
    expect(await activeObservationCount(gid)).toBe(0);
  });

  it("stores an order exactly once when a webhook job writes it before the import returns to it", async () => {
    const key = "import-wait-webhook-wins";
    const gid = "gid://shopify/Order/wait-webhook-wins";
    const now = new Date().toISOString();
    const admin = createOrderFactsAdmin({
      stores: {
        [gid]: standardStore(gid, {
          header: inWindowHeader({
            id: gid,
            createdAt: now,
            updatedAt: now,
            processedAt: now,
          }),
        }),
      },
    });
    const roots = [
      bulkARoot(gid, {
        currentSubtotalLineItemsQuantity: 0,
        createdAt: now,
        updatedAt: now,
        processedAt: now,
      }),
    ];
    const webhook = await openWebhookObservation(gid);
    const waiting = await runImport({ key, admin, roots });
    expect(waiting.status, JSON.stringify(waiting)).toBe("CONTINUE");
    expect(await factCount(gid)).toBe(0);
    await endWebhookObservation(webhook);

    const edited = await withTxnHost(shopAId, (db) =>
      processOrderFactsWebhookJob({
        db,
        admin,
        shop: { id: shopAId, myshopifyDomain: SHOP_A_DOMAIN },
        work: webhookWork({
          shopId: shopAId,
          topic: "orders/edited",
          projection: {
            order_edit: { id: 1, order_id: "wait-webhook-wins" },
          },
          receivedAt: new Date(),
        }),
      }),
    );
    expect(edited.status, JSON.stringify(edited)).toBe("applied");
    expect(await factCount(gid)).toBe(1);

    const finished = await runImport({ key, admin, roots });

    expect(finished.status, JSON.stringify(finished)).toBe("SUCCEEDED");
    expect(await factCount(gid)).toBe(1);
  });

  describe("later passes after Shopify's export has finished", () => {
    const ELEVEN_MINUTES_MS = 11 * 60_000;

    function runPolledImport(input: {
      key: string;
      admin: ReturnType<typeof createOrderFactsAdmin>;
      roots: Record<string, unknown>[];
    }) {
      return withTxnHost(shopAId, (db) =>
        runOrderFactsImportStep({
          db,
          admin: input.admin,
          shop: { id: shopAId, myshopifyDomain: SHOP_A_DOMAIN },
          shopId: shopAId,
          durableJobId: input.key,
          correlationId: input.key,
          pollBulkOperation: true,
          fetchJsonl: async () => jsonlLines(input.roots),
        }),
      );
    }

    /** Puts the run where a long import is: export wait allowance used up. */
    function useUpExportWaitAllowance(key: string) {
      return getControlPlanePrisma().syncRun.updateMany({
        where: { shopId: shopAId, correlationId: key },
        data: { examinedCount: BULK_POLL_MAX_ATTEMPTS },
      });
    }

    it("finishes the import on a pass that runs after the export wait allowance is used up", async () => {
      const key = "import-wait-late-pass";
      const gid = "gid://shopify/Order/wait-late-pass";
      const admin = createOrderFactsAdmin({
        stores: { [gid]: standardStore(gid) },
        bulk: {
          id: "gid://shopify/BulkOperation/wait-late-pass",
          status: "COMPLETED",
          objectCount: "1",
          rootObjectCount: "1",
          url: "https://example.invalid/wait-late-pass.jsonl",
        },
      });
      const roots = [bulkARoot(gid, { currentSubtotalLineItemsQuantity: 0 })];
      const issuesBefore = await issueCount();
      const webhook = await openWebhookObservation(gid);

      const waiting = await runPolledImport({ key, admin, roots });
      expect(waiting.status, JSON.stringify(waiting)).toBe("CONTINUE");

      await useUpExportWaitAllowance(key);
      await endWebhookObservation(webhook);
      const finished = await runPolledImport({ key, admin, roots });

      expect(finished.status, JSON.stringify(finished)).toBe("SUCCEEDED");
      expect(await factCount(gid)).toBe(1);
      expect(await issueCount()).toBe(issuesBefore);
    });

    it("imports the orders when Shopify first answers long after the import began (R365-1)", async () => {
      const key = "import-wait-late-submit";
      const gid = "gid://shopify/Order/wait-late-submit";
      const down = {
        graphql: async () => {
          throw new Error("shopify_down");
        },
      };
      await expect(
        runPolledImport({ key, admin: down as never, roots: [] }),
      ).rejects.toThrow("Shop timezone/currency read failure");
      await getControlPlanePrisma().syncRun.updateMany({
        where: { shopId: shopAId, correlationId: key },
        data: { bulkSubmitIntentAt: new Date(Date.now() - ELEVEN_MINUTES_MS) },
      });

      const admin = createOrderFactsAdmin({
        stores: { [gid]: standardStore(gid) },
        bulk: {
          id: "gid://shopify/BulkOperation/wait-late-submit",
          status: "COMPLETED",
          objectCount: "1",
          rootObjectCount: "1",
          url: "https://example.invalid/wait-late-submit.jsonl",
        },
      });
      const roots = [bulkARoot(gid, { currentSubtotalLineItemsQuantity: 0 })];
      const finished = await runPolledImport({ key, admin, roots });

      expect(finished.status, JSON.stringify(finished)).toBe("SUCCEEDED");
      expect(await factCount(gid)).toBe(1);
    });

    it("waits for an export as long as it keeps growing", async () => {
      const key = "import-wait-export-grows";
      const bulk = {
        id: "gid://shopify/BulkOperation/wait-grows",
        status: "RUNNING",
        pollStatus: "RUNNING",
        objectCount: "1000",
        rootObjectCount: "500",
      };
      const admin = createOrderFactsAdmin({ stores: {}, bulk });
      await runPolledImport({ key, admin, roots: [] });
      await useUpExportWaitAllowance(key);

      bulk.objectCount = "2000";
      expect(await runPolledImport({ key, admin, roots: [] })).toEqual({
        status: "CONTINUE",
        backoffMs: BULK_POLL_INTERVAL_MS,
        reason: "bulk_status_RUNNING",
        waitsForExport: true,
      });
    });

    it("still gives up on an export that has stopped growing", async () => {
      const key = "import-wait-export-never-finishes";
      const admin = createOrderFactsAdmin({
        stores: {},
        bulk: {
          id: "gid://shopify/BulkOperation/wait-never-finishes",
          status: "RUNNING",
          pollStatus: "RUNNING",
          objectCount: "1",
          rootObjectCount: "1",
        },
      });

      const polling = await runPolledImport({ key, admin, roots: [] });
      expect(polling.status, JSON.stringify(polling)).toBe("CONTINUE");

      await useUpExportWaitAllowance(key);
      const givenUp = await runPolledImport({ key, admin, roots: [] });

      expect(givenUp, JSON.stringify(givenUp)).toEqual({
        status: "PARTIAL_FAILURE",
        reason: "bulk_poll_budget_exhausted",
      });
    });
  });

  describe("an import that is still waiting when its job has no attempt left", () => {
    it("records why it stopped, and a later import closes that record", async () => {
      const key = "import-wait-last-attempt";
      const busyGid = "gid://shopify/Order/wait-last-busy";
      const quietGid = "gid://shopify/Order/wait-last-quiet";
      const admin = createOrderFactsAdmin({
        stores: {
          [busyGid]: standardStore(busyGid),
          [quietGid]: standardStore(quietGid),
        },
      });
      const roots = [
        bulkARoot(busyGid, { currentSubtotalLineItemsQuantity: 0 }),
        bulkARoot(quietGid, { currentSubtotalLineItemsQuantity: 0 }),
      ];
      const issuesBefore = await issueCount();
      const webhook = await openWebhookObservation(busyGid);

      const stopped = await runImport({
        key,
        admin,
        roots,
        finalAttempt: true,
      });

      expect(stopped, JSON.stringify(stopped)).toEqual({
        status: "PARTIAL_FAILURE",
        reason: ORDER_FACTS_OBSERVATION_WAIT_EXHAUSTED_REASON,
      });
      // The orders that were free are imported all the same.
      expect(await factCount(busyGid)).toBe(0);
      expect(await factCount(quietGid)).toBe(1);
      const run = await latestRun(key);
      expect(run?.status).toBe("PARTIAL_FAILURE");
      expect(run?.errorCode).toBe(ORDER_FACTS_OBSERVATION_WAIT_EXHAUSTED_CODE);
      expect(await issueCount()).toBe(issuesBefore + 1);
      const issue = await latestIssue();
      expect(issue?.reasonCode).toBe(
        ORDER_FACTS_OBSERVATION_WAIT_EXHAUSTED_CODE,
      );
      expect(issue?.status).toBe("OPEN");
      expect(issue?.syncRunId).toBe(run?.id);
      expect((await orderHealth())?.state).toBe("DEGRADED");

      // A replayed job picks the same run up again once the order is free.
      await endWebhookObservation(webhook);
      const finished = await runImport({ key, admin, roots });

      expect(finished.status, JSON.stringify(finished)).toBe("SUCCEEDED");
      expect(await factCount(busyGid)).toBe(1);
      const settled = await getControlPlanePrisma().dataIssue.findUniqueOrThrow(
        {
          where: { id: issue!.id },
        },
      );
      expect(settled.status).toBe("RESOLVED");
      expect(settled.resolvedAt).not.toBeNull();
      const runAfter = await latestRun(key);
      expect(runAfter?.id).toBe(run?.id);
      expect(runAfter?.status).toBe("SUCCEEDED");
      expect(runAfter?.errorCode).toBeNull();
    });

    it("keeps waiting, with nothing recorded, while the job has attempts left", async () => {
      const key = "import-wait-attempts-left";
      const gid = "gid://shopify/Order/wait-attempts-left";
      const admin = createOrderFactsAdmin({
        stores: { [gid]: standardStore(gid) },
      });
      const roots = [bulkARoot(gid, { currentSubtotalLineItemsQuantity: 0 })];
      const issuesBefore = await issueCount();
      const webhook = await openWebhookObservation(gid);

      const waiting = await runImport({
        key,
        admin,
        roots,
        finalAttempt: false,
      });

      expect(waiting.status, JSON.stringify(waiting)).toBe("CONTINUE");
      expect(await issueCount()).toBe(issuesBefore);
      await endWebhookObservation(webhook);
    });

    it("tells the worker the import failed, so the job ends with a reason", async () => {
      const key = "import-wait-last-attempt-job";
      const gid = "gid://shopify/Order/wait-last-attempt-job";
      const admin = createOrderFactsAdmin({
        stores: { [gid]: standardStore(gid) },
      });
      const webhook = await openWebhookObservation(gid);

      const result = await withTxnHost(shopAId, (db) =>
        runOrderFactsSyncJob({
          authority: {
            shopId: shopAId,
            myshopifyDomain: SHOP_A_DOMAIN,
            source: "verified_job",
            correlationId: key,
          },
          admin,
          db,
          durableJobId: key,
          correlationId: key,
          payload: {
            pollBulkOperation: false,
            expectedObjectCount: "1",
            expectedRootObjectCount: "1",
          },
          jsonlSource: jsonlLines([
            bulkARoot(gid, { currentSubtotalLineItemsQuantity: 0 }),
          ]),
          finalAttempt: true,
        }),
      );

      expect(result).toEqual({
        status: "PARTIAL_FAILURE",
        reason: ORDER_FACTS_OBSERVATION_WAIT_EXHAUSTED_REASON,
      });
      await endWebhookObservation(webhook);
    });
  });

  describe("error records an import leaves behind", () => {
    it("closes its own records when a later pass succeeds, and leaves other records open", async () => {
      const key = "import-issue-settled";
      const gid = "gid://shopify/Order/issue-settled";
      const admin = createOrderFactsAdmin({
        stores: { [gid]: standardStore(gid) },
      });
      // Changed since the export, so the import re-reads the order itself.
      const roots = [
        bulkARoot(gid, {
          currentSubtotalLineItemsQuantity: 0,
          updatedAt: "2026-01-01T00:00:00Z",
        }),
      ];
      const unrelated = await recordOrderFactsDataIssue({
        shopId: shopAId,
        reasonCode: "order_facts_scope_continuity",
        redactedEvidence: { shopifyGid: gid },
      });

      // One Shopify request leaves nothing for the re-read: really incomplete.
      const failed = await runImport({
        key,
        admin,
        roots,
        parentTransportMaxRequests: 1,
      });

      expect(failed, JSON.stringify(failed)).toEqual({
        status: "PARTIAL_FAILURE",
        reason: "import_incomplete",
      });
      const run = await latestRun(key);
      const own = await latestIssue();
      expect(own?.reasonCode).toBe("ORDER_FACTS_IMPORT_PARTIAL");
      expect(own?.status).toBe("OPEN");
      expect(own?.syncRunId).toBe(run?.id);

      const finished = await runImport({ key, admin, roots });

      expect(finished.status, JSON.stringify(finished)).toBe("SUCCEEDED");
      const issues = getControlPlanePrisma().dataIssue;
      const ownAfter = await issues.findUniqueOrThrow({
        where: { id: own!.id },
      });
      expect(ownAfter.status).toBe("RESOLVED");
      expect(ownAfter.resolvedAt).not.toBeNull();
      const unrelatedAfter = await issues.findUniqueOrThrow({
        where: { id: unrelated.id },
      });
      expect(unrelatedAfter.status).toBe("OPEN");
      expect(unrelatedAfter.resolvedAt).toBeNull();
    });

    it("keeps its records open when the run cannot be completed, and closes them once it is", async () => {
      const key = "import-issue-run-not-completed";
      const gid = "gid://shopify/Order/issue-run-not-completed";
      const admin = createOrderFactsAdmin({
        stores: { [gid]: standardStore(gid) },
      });
      const roots = [
        bulkARoot(gid, {
          currentSubtotalLineItemsQuantity: 0,
          updatedAt: "2026-01-01T00:00:00Z",
        }),
      ];
      await runImport({ key, admin, roots, parentTransportMaxRequests: 1 });
      const run = await latestRun(key);
      const own = await latestIssue();
      expect(own?.syncRunId).toBe(run?.id);
      const issueStatus = async () =>
        (
          await getControlPlanePrisma().dataIssue.findUniqueOrThrow({
            where: { id: own!.id },
          })
        ).status;

      // The database refuses the cursor write, the last step of completing a run.
      await prisma.$executeRawUnsafe(
        `CREATE FUNCTION pr6d_refuse_cursor() RETURNS trigger AS $$
           BEGIN RAISE EXCEPTION 'cursor write refused for the test'; END
         $$ LANGUAGE plpgsql`,
      );
      await prisma.$executeRawUnsafe(
        `CREATE TRIGGER pr6d_refuse_cursor BEFORE INSERT OR UPDATE ON "SyncCursor"
           FOR EACH ROW EXECUTE FUNCTION pr6d_refuse_cursor()`,
      );
      try {
        await expect(runImport({ key, admin, roots })).rejects.toThrow(
          /cursor write refused for the test/,
        );
      } finally {
        await prisma.$executeRawUnsafe(
          `DROP TRIGGER pr6d_refuse_cursor ON "SyncCursor"`,
        );
        await prisma.$executeRawUnsafe(`DROP FUNCTION pr6d_refuse_cursor()`);
      }

      // The run did not finish, so what it recorded as failed is still open.
      expect((await latestRun(key))?.status).not.toBe("SUCCEEDED");
      expect(await issueStatus()).toBe("OPEN");

      const finished = await runImport({ key, admin, roots });

      expect(finished.status, JSON.stringify(finished)).toBe("SUCCEEDED");
      expect(await issueStatus()).toBe("RESOLVED");
    });

    it("is not marked done while its own records cannot be closed, and the next attempt finishes both", async () => {
      const key = "import-issue-close-refused";
      const gid = "gid://shopify/Order/issue-close-refused";
      const admin = createOrderFactsAdmin({
        stores: { [gid]: standardStore(gid) },
      });
      const roots = [
        bulkARoot(gid, {
          currentSubtotalLineItemsQuantity: 0,
          updatedAt: "2026-01-01T00:00:00Z",
        }),
      ];
      await runImport({ key, admin, roots, parentTransportMaxRequests: 1 });
      const run = await latestRun(key);
      const own = await latestIssue();
      expect(own?.syncRunId).toBe(run?.id);
      const control = getControlPlanePrisma();
      const issueStatus = async () =>
        (await control.dataIssue.findUniqueOrThrow({ where: { id: own!.id } }))
          .status;
      const issueCount = () =>
        control.dataIssue.count({ where: { shopId: shopAId } });
      const recordsBefore = await issueCount();

      // The database refuses the write that closes the run's records.
      await prisma.$executeRawUnsafe(
        `CREATE FUNCTION pr6d_refuse_issue_close() RETURNS trigger AS $$
           BEGIN RAISE EXCEPTION 'record close refused for the test'; END
         $$ LANGUAGE plpgsql`,
      );
      await prisma.$executeRawUnsafe(
        `CREATE TRIGGER pr6d_refuse_issue_close BEFORE UPDATE ON "DataIssue"
           FOR EACH ROW EXECUTE FUNCTION pr6d_refuse_issue_close()`,
      );
      try {
        await expect(runImport({ key, admin, roots })).rejects.toThrow(
          /record close refused for the test/,
        );
      } finally {
        await prisma.$executeRawUnsafe(
          `DROP TRIGGER pr6d_refuse_issue_close ON "DataIssue"`,
        );
        await prisma.$executeRawUnsafe(
          `DROP FUNCTION pr6d_refuse_issue_close()`,
        );
      }

      // Done and "its failure is still open" never stand together.
      expect((await latestRun(key))?.status).not.toBe("SUCCEEDED");
      expect(await issueStatus()).toBe("OPEN");

      const finished = await runImport({ key, admin, roots });

      expect(finished.status, JSON.stringify(finished)).toBe("SUCCEEDED");
      expect((await latestRun(key))?.id).toBe(run?.id);
      expect(await issueStatus()).toBe("RESOLVED");
      // The same run finished: no second run, no new record about it.
      expect(await issueCount()).toBe(recordsBefore);
    });
  });

  describe("a reconcile sweep that meets another job's open read", () => {
    const listedOrder = (id: string, iso?: string) => ({
      id,
      updatedAt: iso ?? AHEAD_UPDATED_ISO,
      processedAt: iso ?? IN_WINDOW_ISO,
      createdAt: iso ?? IN_WINDOW_ISO,
      cancelledAt: null,
    });

    function runSweep(input: {
      key: string;
      admin: ReturnType<typeof createOrderFactsAdmin>;
      finalAttempt?: boolean;
    }) {
      return withTxnHost(shopAId, (db) =>
        runOrderFactsReconcileStep({
          db,
          admin: input.admin,
          shop: { id: shopAId, myshopifyDomain: SHOP_A_DOMAIN },
          shopId: shopAId,
          durableJobId: input.key,
          correlationId: input.key,
          mode: "window_sweep",
          now: D_NOW,
          finalAttempt: input.finalAttempt,
        }),
      );
    }

    /** Writes of one order by one sweep job, over all of its passes. */
    const receiptCount = (key: string, gid: string) =>
      countSyncApplicationReceipts(shopAId, `${key}:${gid}`);

    function sweepCursor() {
      return getControlPlanePrisma().syncCursor.findUnique({
        where: {
          shopId_syncDomain: {
            shopId: shopAId,
            syncDomain: ORDER_FACTS_CURSOR_SWEEP,
          },
        },
      });
    }

    /** `iso` dates the orders for a sweep that runs on the real clock. */
    function sweepAdmin(gids: string[], iso?: string) {
      const dated = (gid: string) =>
        iso
          ? {
              header: inWindowHeader({
                id: gid,
                createdAt: iso,
                updatedAt: iso,
                processedAt: iso,
              }),
            }
          : undefined;
      return createOrderFactsAdmin({
        stores: Object.fromEntries(
          gids.map((gid) => [gid, standardStore(gid, dated(gid))]),
        ),
        listed: gids.map((gid) => listedOrder(gid, iso)),
      });
    }

    it("applies the other orders, waits without recording a failure, and finishes on the next pass", async () => {
      const key = "reconcile-wait-two-orders";
      const busyGid = "gid://shopify/Order/reconcile-wait-busy";
      const quietGid = "gid://shopify/Order/reconcile-wait-quiet";
      const admin = sweepAdmin([busyGid, quietGid]);
      const issuesBefore = await issueCount();
      const healthBefore = await orderHealth();
      const cursorBefore = await sweepCursor();
      const webhook = await openWebhookObservation(busyGid);

      const waiting = await runSweep({ key, admin });

      expect(waiting, JSON.stringify(waiting)).toMatchObject({
        status: "CONTINUE",
        backoffMs: ORDER_FACTS_OBSERVATION_WAIT_RECONCILE_RETRY_MS,
        reason: ORDER_FACTS_OBSERVATION_WAIT_REASON,
      });
      expect(await factCount(busyGid)).toBe(0);
      expect(await factCount(quietGid)).toBe(1);
      expect(await issueCount()).toBe(issuesBefore);
      expect((await orderHealth())?.updatedAt).toEqual(healthBefore?.updatedAt);
      expect((await sweepCursor())?.updatedAt).toEqual(cursorBefore?.updatedAt);
      // Only the other job's read is open; the sweep closed its own.
      expect(await activeObservationCount(busyGid)).toBe(1);

      await endWebhookObservation(webhook);
      const finished = await runSweep({ key, admin });

      expect(finished.status, JSON.stringify(finished)).toBe("SUCCEEDED");
      expect(finished.coverage.watermarkPersisted).toBe(true);
      expect(await factCount(busyGid)).toBe(1);
      expect(await factCount(quietGid)).toBe(1);
      // The quiet order did not change between the passes: written once.
      expect(await receiptCount(key, quietGid)).toBe(1);
    });

    it("does not read an order from Shopify again that it wrote on an earlier pass (SEC177-N1)", async () => {
      const key = "reconcile-wait-no-second-read";
      const busyGid = "gid://shopify/Order/reconcile-no-reread-busy";
      const quietGid = "gid://shopify/Order/reconcile-no-reread-quiet";
      const admin = sweepAdmin([busyGid, quietGid]);
      /** Requests to Shopify that name the order; the listing names none. */
      const readsOf = (gid: string) =>
        admin.calls.filter((call) =>
          JSON.stringify(call.variables ?? {}).includes(gid),
        ).length;
      const webhook = await openWebhookObservation(busyGid);

      const waiting = await runSweep({ key, admin });

      expect(waiting.status, JSON.stringify(waiting)).toBe("CONTINUE");
      const quietReads = readsOf(quietGid);
      const busyReads = readsOf(busyGid);
      expect(quietReads).toBeGreaterThan(0);

      await endWebhookObservation(webhook);
      const finished = await runSweep({ key, admin });

      expect(finished.status, JSON.stringify(finished)).toBe("SUCCEEDED");
      // The pass lists the window again and counts both orders as applied,
      // but only the order it had not written yet is read.
      expect(finished.coverage).toMatchObject({
        examinedGids: 2,
        appliedGids: 2,
        incompleteGids: 0,
      });
      expect(readsOf(quietGid)).toBe(quietReads);
      expect(readsOf(busyGid)).toBeGreaterThan(busyReads);
      expect(await factCount(busyGid)).toBe(1);
      expect(await receiptCount(key, quietGid)).toBe(1);

      // Another job's sweep is a different reading and reads the order.
      const other = await runSweep({
        key: "reconcile-wait-no-second-read-other",
        admin,
      });
      expect(other.status, JSON.stringify(other)).toBe("SUCCEEDED");
      expect(readsOf(quietGid)).toBeGreaterThan(quietReads);
    });

    it("writes an order that changed between two passes of the same sweep", async () => {
      const key = "reconcile-wait-changed-order";
      const busyGid = "gid://shopify/Order/reconcile-changed-busy";
      const quietGid = "gid://shopify/Order/reconcile-changed-quiet";
      const changedIso = "2026-01-19T00:00:00Z";
      const quietFact = async () =>
        (
          await queryForShop<{
            displayFulfillmentStatus: string | null;
            shopifyUpdatedAt: Date | null;
          }>(
            shopAId,
            `SELECT "displayFulfillmentStatus", "shopifyUpdatedAt"
               FROM "ShopifyOrderFact" WHERE "shopifyGid" = $1`,
            [quietGid],
          )
        )[0];
      const webhook = await openWebhookObservation(busyGid);

      const waiting = await runSweep({
        key,
        admin: sweepAdmin([busyGid, quietGid]),
      });

      expect(waiting.status, JSON.stringify(waiting)).toBe("CONTINUE");
      expect(await quietFact()).toMatchObject({
        displayFulfillmentStatus: "UNFULFILLED",
        shopifyUpdatedAt: new Date(AHEAD_UPDATED_ISO),
      });

      // The quiet order is fulfilled in Shopify while the sweep waits for the
      // busy one. The sweep is then the only reader that sees the change.
      const quietStore = standardStore(quietGid);
      const changed = createOrderFactsAdmin({
        stores: {
          [busyGid]: standardStore(busyGid),
          [quietGid]: {
            ...quietStore,
            header: {
              ...quietStore.header,
              updatedAt: changedIso,
              displayFulfillmentStatus: "FULFILLED",
            },
          },
        },
        listed: [
          listedOrder(busyGid),
          { ...listedOrder(quietGid), updatedAt: changedIso },
        ],
      });
      await endWebhookObservation(webhook);
      const finished = await runSweep({ key, admin: changed });

      expect(finished.status, JSON.stringify(finished)).toBe("SUCCEEDED");
      // The sweep's bookmark moves past the change, so no later sweep in
      // "changed since" mode reads this order again.
      expect((await sweepCursor())?.cursorValue).toBe(changedIso);
      expect(await quietFact()).toMatchObject({
        displayFulfillmentStatus: "FULFILLED",
        shopifyUpdatedAt: new Date(changedIso),
      });
      expect(await factCount(quietGid)).toBe(1);
      expect(await factCount(busyGid)).toBe(1);
      // One write for each state of the quiet order, one for the busy order.
      expect(await receiptCount(key, quietGid)).toBe(2);
      expect(await receiptCount(key, busyGid)).toBe(1);
    });

    it("does not store a read that is older than its listing, comes back, and writes the listed state once the read has caught up (SEC205-N1)", async () => {
      const key = "reconcile-lagging-read";
      const gid = "gid://shopify/Order/reconcile-lagging";
      const quietGid = "gid://shopify/Order/reconcile-current-quiet";
      const listedIso = "2026-01-19T00:00:00Z";
      const fact = async () =>
        (
          await queryForShop<{
            displayFulfillmentStatus: string | null;
            shopifyUpdatedAt: Date | null;
          }>(
            shopAId,
            `SELECT "displayFulfillmentStatus", "shopifyUpdatedAt"
               FROM "ShopifyOrderFact" WHERE "shopifyGid" = $1`,
            [gid],
          )
        )[0];
      const listed = [
        { ...listedOrder(gid), updatedAt: listedIso },
        listedOrder(quietGid),
      ];
      const store = standardStore(gid);
      const issuesBefore = await issueCount();
      const cursorBefore = await sweepCursor();

      // The listing already names the order's new time; the read by id still
      // returns the state before it (unfulfilled, a day older).
      const lagging = createOrderFactsAdmin({
        stores: { [gid]: store, [quietGid]: standardStore(quietGid) },
        listed,
      });
      const waiting = await runSweep({ key, admin: lagging });

      expect(waiting, JSON.stringify(waiting)).toMatchObject({
        status: "CONTINUE",
        backoffMs: ORDER_FACTS_OBSERVATION_WAIT_RECONCILE_RETRY_MS,
        reason: "order_read_older_than_listed",
      });
      expect(waiting.coverage).toMatchObject({
        appliedGids: 1,
        incompleteGids: 1,
        watermarkPersisted: false,
      });
      // Nothing of the older state is stored, under any receipt, and the
      // sweep's own read is closed. The other order is written as usual.
      expect(await factCount(gid)).toBe(0);
      expect(await receiptCount(key, gid)).toBe(0);
      expect(await activeObservationCount(gid)).toBe(0);
      expect(await factCount(quietGid)).toBe(1);
      expect(await issueCount()).toBe(issuesBefore);
      expect((await sweepCursor())?.updatedAt).toEqual(cursorBefore?.updatedAt);

      const caughtUp = createOrderFactsAdmin({
        stores: {
          [gid]: {
            ...store,
            header: {
              ...store.header,
              updatedAt: listedIso,
              displayFulfillmentStatus: "FULFILLED",
            },
          },
          [quietGid]: standardStore(quietGid),
        },
        listed,
      });
      const finished = await runSweep({ key, admin: caughtUp });

      expect(finished.status, JSON.stringify(finished)).toBe("SUCCEEDED");
      expect(await fact()).toMatchObject({
        displayFulfillmentStatus: "FULFILLED",
        shopifyUpdatedAt: new Date(listedIso),
      });
      expect(await receiptCount(key, gid)).toBe(1);
      expect(await receiptCount(key, quietGid)).toBe(1);
      expect((await sweepCursor())?.cursorValue).toBe(listedIso);
    });

    it("writes a read that is newer than its listing, as before", async () => {
      const key = "reconcile-read-ahead";
      const gid = "gid://shopify/Order/reconcile-read-ahead";
      const store = standardStore(gid);
      const newerIso = "2026-01-19T00:00:00Z";
      const admin = createOrderFactsAdmin({
        stores: {
          [gid]: { ...store, header: { ...store.header, updatedAt: newerIso } },
        },
        listed: [listedOrder(gid)],
      });

      const finished = await runSweep({ key, admin });

      expect(finished.status, JSON.stringify(finished)).toBe("SUCCEEDED");
      expect(await factCount(gid)).toBe(1);
      expect(await receiptCount(key, gid)).toBe(1);
    });

    it("writes a read at the same instant as its listing, though the two times are spelled with different offsets (SEC234-N1)", async () => {
      const key = "reconcile-same-instant";
      const gid = "gid://shopify/Order/reconcile-same-instant";
      const store = standardStore(gid);
      const admin = createOrderFactsAdmin({
        stores: {
          [gid]: {
            ...store,
            header: { ...store.header, updatedAt: "2026-01-19T00:00:00Z" },
          },
        },
        // The same instant; compared as text it would sort after the read.
        listed: [
          { ...listedOrder(gid), updatedAt: "2026-01-19T05:00:00+05:00" },
        ],
      });

      const finished = await runSweep({ key, admin });

      expect(finished.status, JSON.stringify(finished)).toBe("SUCCEEDED");
      expect(await factCount(gid)).toBe(1);
      expect(await receiptCount(key, gid)).toBe(1);
    });

    it("holds back a read that is older than its listing, though as text its time sorts after the listing's (SEC234-N1)", async () => {
      const key = "reconcile-older-other-offset";
      const gid = "gid://shopify/Order/reconcile-older-other-offset";
      const store = standardStore(gid);
      const admin = createOrderFactsAdmin({
        stores: {
          [gid]: {
            ...store,
            header: { ...store.header, updatedAt: "2026-01-18T10:00:00Z" },
          },
        },
        // 20:00 UTC, ten hours after the read.
        listed: [
          { ...listedOrder(gid), updatedAt: "2026-01-18T08:00:00-12:00" },
        ],
      });

      const waiting = await runSweep({ key, admin });

      expect(waiting, JSON.stringify(waiting)).toMatchObject({
        status: "CONTINUE",
        reason: "order_read_older_than_listed",
      });
      expect(await factCount(gid)).toBe(0);
      expect(await receiptCount(key, gid)).toBe(0);
      expect(await activeObservationCount(gid)).toBe(0);
    });

    it("finishes in the same pass when the other read ends before the sweep does", async () => {
      const key = "reconcile-wait-same-pass";
      const busyGid = "gid://shopify/Order/reconcile-same-pass-busy";
      const quietGid = "gid://shopify/Order/reconcile-same-pass-quiet";
      const base = sweepAdmin([busyGid, quietGid]);
      const webhook = await openWebhookObservation(busyGid);
      let ended = false;
      // The other job finishes its read while the sweep is on the next order.
      const admin = {
        ...base,
        graphql: async (
          ...args: Parameters<typeof base.graphql>
        ): ReturnType<typeof base.graphql> => {
          const [, options] = args;
          if (
            !ended &&
            JSON.stringify(options?.variables ?? {}).includes(quietGid)
          ) {
            ended = true;
            await endWebhookObservation(webhook);
          }
          return base.graphql(...args);
        },
      };

      const finished = await runSweep({ key, admin });

      expect(ended).toBe(true);
      expect(finished.status, JSON.stringify(finished)).toBe("SUCCEEDED");
      expect(finished.coverage.appliedGids).toBe(2);
      expect(await factCount(busyGid)).toBe(1);
      expect(await factCount(quietGid)).toBe(1);
    });

    it("records the order as incomplete when the job has no attempt left", async () => {
      const key = "reconcile-wait-last-attempt";
      const gid = "gid://shopify/Order/reconcile-wait-last";
      const admin = sweepAdmin([gid]);
      const webhook = await openWebhookObservation(gid);

      const stopped = await runSweep({ key, admin, finalAttempt: true });

      expect(stopped, JSON.stringify(stopped)).toMatchObject({
        status: "PARTIAL_FAILURE",
        reason: "reconcile_incomplete",
      });
      expect(stopped.coverage.incompleteGids).toBe(1);
      expect((await orderHealth())?.state).not.toBe("HEALTHY");
      await endWebhookObservation(webhook);
    });

    it("hands the wait to the worker as a continuation", async () => {
      const key = "reconcile-wait-job";
      const gid = "gid://shopify/Order/reconcile-wait-job";
      const admin = sweepAdmin([gid], new Date().toISOString());
      const runJob = (finalAttempt: boolean) =>
        withTxnHost(shopAId, (db) =>
          runOrderFactsReconcileJob({
            authority: {
              shopId: shopAId,
              myshopifyDomain: SHOP_A_DOMAIN,
              source: "verified_job",
              correlationId: key,
            },
            admin,
            db,
            durableJobId: key,
            correlationId: key,
            finalAttempt,
          }),
        );
      const webhook = await openWebhookObservation(gid);

      expect(await runJob(false)).toEqual({
        status: "CONTINUE",
        backoffMs: ORDER_FACTS_OBSERVATION_WAIT_RECONCILE_RETRY_MS,
        reason: ORDER_FACTS_OBSERVATION_WAIT_REASON,
      });
      expect(await runJob(true)).toEqual({
        status: "PARTIAL_FAILURE",
        reason: "reconcile_incomplete",
      });
      await endWebhookObservation(webhook);
    });
  });
});
