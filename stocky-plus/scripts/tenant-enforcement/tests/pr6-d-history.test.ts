/**
 * The history import: older orders fill in newest day first, a stopped import
 * carries on without storing an order twice, and only days read through count
 * as covered.
 */
import type { PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ORDER_HISTORY_PAGE_TRIES,
  ORDER_HISTORY_PASS_MS,
  runOrderHistoryStep,
} from "../../../app/lib/order-facts/sync/history";
import {
  readOrderHistoryState,
  saveOrderHistoryState,
  type OrderHistoryState,
} from "../../../app/lib/order-facts/sync/history-state";
import {
  ORDER_FACTS_HISTORY_JOB_TYPE,
  ORDER_FACTS_SYNC_DOMAIN,
  ORDER_FACTS_SYNC_JOB_TYPE,
} from "../../../app/lib/order-facts/sync/constants";
import { enqueueOrderFactsHistory } from "../../../app/jobs/queue.server";
import type { TenantAuthority } from "../../../app/tenant/authority.server";
import {
  hasSkippedOrders,
  readSkippedOrders,
  recordSkippedOrders,
} from "../../../app/lib/order-facts/sync/skipped-orders";
import { operationNameOf } from "../../../app/lib/order-facts/admin-read/__tests__/mock-admin";
import {
  D_NOW,
  SHOP_A_DOMAIN,
  countForShop,
  createOrderFactsAdmin,
  endOrderObservation,
  inWindowHeader,
  openOrderObservation,
  setupPr6DDatabase,
  standardStore,
  withTxnHost,
  type ListedOrder,
} from "./pr6-d-pg-harness";

vi.mock("../../../app/sync/dispatcher.server", () => ({
  dispatchPendingJobs: async () => undefined,
}));
vi.mock("../../../app/tenant/authority.server", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  isTenantAuthority: () => true,
}));

const INSTALLED = new Date("2026-01-19T10:00:00Z");
const PAGE_SIZE = 2;

let prisma: PrismaClient;
let shopId: string;
let otherShopId: string;

beforeAll(async () => {
  ({ prisma, shopAId: shopId, shopBId: otherShopId } = await setupPr6DDatabase());
}, 120_000);
afterAll(() => prisma?.$disconnect());
afterEach(() => vi.restoreAllMocks());
beforeEach(async () => {
  unstorable.clear();
  failNextTransaction = false;
  await prisma.syncCursor.deleteMany({ where: { shopId } });
  await prisma.dataIssue.deleteMany({ where: { shopId: { in: [shopId, otherShopId] } } });
  await prisma.shop.update({
    where: { id: shopId },
    data: { createdAt: INSTALLED, reinstalledAt: null },
  });
});

async function malformedAnswer(response: { json: () => Promise<unknown> }) {
  const body = (await response.json()) as { data: { order: { processedAt: string } } };
  body.data.order.processedAt = "not a date";
  return { json: async () => body };
}

type Placed = { id: string; processedAt: string };

/** Shopify with these orders, listed `PAGE_SIZE` at a time. */
function shopify(orders: Placed[], scopes = ["read_orders", "read_all_orders"]) {
  const listed: ListedOrder[] = orders.map((order) => ({
    id: order.id,
    updatedAt: order.processedAt,
    processedAt: order.processedAt,
    createdAt: order.processedAt,
    cancelledAt: null,
  }));
  const inner = createOrderFactsAdmin({
    stores: Object.fromEntries(
      orders.map(({ id, processedAt }) => [
        id,
        standardStore(id, {
          header: inWindowHeader({
            id,
            legacyResourceId: id.replace(/\D/g, ""),
            createdAt: processedAt,
            updatedAt: processedAt,
            processedAt,
          }),
        }),
      ]),
    ),
    scopes,
    shopTimezone: "America/New_York",
  });
  const queries: string[] = [];
  const read: string[] = [];
  /** Orders Shopify answers with a date that is none. */
  const malformed = new Set<string>();
  const admin: typeof inner = {
    ...inner,
    graphql: async (query, options) => {
      const name = operationNameOf(query);
      if (name === "OrderFactById") {
        const id = String(options?.variables?.id);
        read.push(id);
        failNextTransaction = unstorable.has(id);
        if (malformed.has(id)) return malformedAnswer(await inner.graphql(query, options));
      }
      if (name !== "OrderFactsWindowListing") return inner.graphql(query, options);
      const filter = String(options?.variables?.query);
      queries.push(filter);
      const [, start, end] = /processed_at:>='([^']+)' AND processed_at:<'([^']+)'/.exec(filter)!;
      const day = listed.filter(
        (order) =>
          Date.parse(order.processedAt!) >= Date.parse(start) &&
          Date.parse(order.processedAt!) < Date.parse(end),
      );
      const at = Number(options?.variables?.after ?? 0);
      const page = day.slice(at, at + PAGE_SIZE);
      return {
        json: async () => ({
          data: {
            orders: {
              pageInfo: {
                hasNextPage: at + PAGE_SIZE < day.length,
                endCursor: String(at + page.length),
              },
              edges: page.map((node) => ({ cursor: node.id, node })),
            },
          },
        }),
      } as Response;
    },
  };
  return { admin, queries, read, malformed };
}

/** Orders whose first database transaction after the read fails. */
const unstorable = new Set<string>();
let failNextTransaction = false;

function runPass(
  admin: ReturnType<typeof shopify>["admin"],
  job: string,
  clock: () => Date = () => D_NOW,
) {
  return withTxnHost(shopId, (db) =>
    runOrderHistoryStep({
      db: {
        $transaction: async (work) => {
          if (failNextTransaction) {
            failNextTransaction = false;
            throw new Error("order_store_failed");
          }
          return db.$transaction(work);
        },
      },
      admin,
      shop: { id: shopId, myshopifyDomain: SHOP_A_DOMAIN },
      shopId,
      durableJobId: job,
      correlationId: job,
      clock,
    }),
  );
}

/** A clock that is at the end of a pass's time after the first order. */
function oneOrderPerPass(): () => Date {
  let reads = 0;
  return () => new Date(D_NOW.getTime() + (reads++ < 2 ? 0 : ORDER_HISTORY_PASS_MS));
}

const stored = (ids: string[]) =>
  countForShop(
    shopId,
    `SELECT count(*)::int AS n FROM "ShopifyOrderFact" WHERE "shopifyGid" = ANY($1)`,
    [ids],
  );
const state = async () => (await readOrderHistoryState(shopId)).state;
const NEAR_TARGET: OrderHistoryState = {
  installedAt: INSTALLED.toISOString(),
  timeZone: "America/New_York",
  progress: "filling",
  from: "2025-11-20",
  target: "2025-11-17",
  after: null,
  tries: 0,
};
const nearTarget = () => saveOrderHistoryState(shopId, NEAR_TARGET);
const skippedIssues = () =>
  prisma.dataIssue.findMany({
    where: { shopId, reasonCode: "order_facts_history_orders_skipped" },
  });
const order = (name: string, processedAt: string): Placed => ({
  id: `gid://shopify/Order/${name}`,
  processedAt,
});

describe("order history import", () => {
  it("reads back from the recent orders to two years, newest day first", async () => {
    const recent = order("7100", "2025-11-19T15:00:00Z");
    const lastYear = order("7101", "2025-01-19T15:00:00Z");
    const tooOld = order("7102", "2024-01-10T15:00:00Z");
    const shop = shopify([tooOld, lastYear, recent]);
    expect(await runPass(shop.admin, "h-full")).toEqual({ status: "SUCCEEDED" });
    // Installed 19 Jan 2026: the import at install covers 60 days before it.
    expect(shop.queries[0]).toBe(
      "processed_at:>='2025-11-19T05:00:00.000Z' AND processed_at:<'2025-11-20T05:00:00.000Z'",
    );
    expect(shop.read).toEqual([recent.id, lastYear.id]);
    expect(await stored([recent.id, lastYear.id])).toBe(2);
    expect(await stored([tooOld.id])).toBe(0);
    expect(await state()).toMatchObject({
      progress: "complete",
      from: "2024-01-21",
      target: "2024-01-21",
    });
  }, 60_000);

  it("carries on after a stop, and stores each order once", async () => {
    await nearTarget();
    const orders = ["7200", "7201", "7202"].map((name, hour) =>
      order(name, `2025-11-19T1${hour}:00:00Z`),
    );
    const shop = shopify(orders);

    expect(await runPass(shop.admin, "h-stop", oneOrderPerPass())).toMatchObject({
      status: "CONTINUE",
      reason: "order_history_days_remaining",
    });
    expect(shop.read).toEqual([orders[0].id]);
    // The day has only some of its orders, so it is not covered yet.
    expect(await state()).toMatchObject({ from: "2025-11-20", progress: "filling" });

    let passes = 1;
    while ((await runPass(shop.admin, "h-stop", oneOrderPerPass())).status === "CONTINUE") {
      passes += 1;
      expect(passes).toBeLessThan(12);
    }
    expect(shop.read).toEqual(orders.map(({ id }) => id));
    expect(await stored(orders.map(({ id }) => id))).toBe(3);
    expect(await state()).toMatchObject({ from: "2025-11-17", progress: "complete" });

    // Another job over the same days changes nothing it stored.
    await nearTarget();
    await runPass(shop.admin, "h-again");
    expect(await stored(orders.map(({ id }) => id))).toBe(3);
    expect(
      await countForShop(
        shopId,
        `SELECT count(*)::int AS n FROM "ShopifyOrderLineFact" WHERE "shopifyOrderGid" = ANY($1)`,
        [orders.map(({ id }) => id)],
      ),
    ).toBe(3);
  });

  it("reads nothing older when Shopify gives the app recent orders only", async () => {
    const shop = shopify([order("7300", "2025-11-19T15:00:00Z")], ["read_orders"]);
    expect(await runPass(shop.admin, "h-limited")).toEqual({ status: "SUCCEEDED" });
    expect(shop.queries).toEqual([]);
    expect(await state()).toMatchObject({ progress: "limited", from: "2025-11-20" });
  });

  it("waits for an order another job is reading, then goes on without it", async () => {
    await nearTarget();
    const busy = order("7400", "2025-11-19T10:00:00Z");
    const free = order("7401", "2025-11-19T11:00:00Z");
    const shop = shopify([busy, free]);
    const reader = await openOrderObservation(shopId, busy.id, { leaseDurationMs: 600_000 });
    try {
      for (let pass = 1; pass < ORDER_HISTORY_PAGE_TRIES; pass += 1) {
        expect(await runPass(shop.admin, "h-busy")).toMatchObject({
          status: "CONTINUE",
          reason: "order_history_orders_held_back",
        });
        expect(await state()).toMatchObject({ from: "2025-11-20", tries: pass });
      }
      expect(await runPass(shop.admin, "h-busy")).toEqual({ status: "SUCCEEDED" });
    } finally {
      await endOrderObservation(shopId, reader);
    }
    expect(await stored([free.id])).toBe(1);
    expect(await skippedIssues()).toMatchObject([
      {
        status: "OPEN",
        severity: "WARNING",
        redactedEvidence: { day: "2025-11-19", orders: [busy.id] },
      },
    ]);

    // The same job does not try it again; the next day's job stores it (R353-1).
    expect(await runPass(shop.admin, "h-busy")).toEqual({ status: "SUCCEEDED" });
    expect(await stored([busy.id])).toBe(0);
    expect(await runPass(shop.admin, "h-next-day")).toEqual({ status: "SUCCEEDED" });
    expect(await stored([busy.id])).toBe(1);
    expect(await skippedIssues()).toMatchObject([{ status: "RESOLVED" }]);
    expect(await state()).toMatchObject({ progress: "complete" });
  });

  it("keeps trying an order that cannot be stored, a day at a time, until it is (R353-1, R353-5)", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await nearTarget();
    const failing = order("7500", "2025-11-19T10:00:00Z");
    const fine = order("7501", "2025-11-19T11:00:00Z");
    const shop = shopify([failing, fine]);
    unstorable.add(failing.id);

    // Each error ends the pass and costs the job an attempt, but is counted.
    for (let pass = 1; pass < ORDER_HISTORY_PAGE_TRIES; pass += 1) {
      await expect(runPass(shop.admin, "h-error")).rejects.toThrow("order_store_failed");
      expect(await state()).toMatchObject({ from: "2025-11-20", tries: pass });
    }
    expect(await runPass(shop.admin, "h-error")).toEqual({ status: "SUCCEEDED" });
    expect(await stored([fine.id])).toBe(1);

    expect(await runPass(shop.admin, "h-error-2")).toEqual({ status: "SUCCEEDED" });
    expect(await skippedIssues()).toMatchObject([
      { status: "OPEN", redactedEvidence: { orders: [failing.id], triedBy: "h-error-2" } },
    ]);
    unstorable.clear();
    expect(await runPass(shop.admin, "h-error-3")).toEqual({ status: "SUCCEEDED" });
    expect(await stored([failing.id])).toBe(1);
    expect(await skippedIssues()).toMatchObject([{ status: "RESOLVED" }]);
  });

  it("reads many left-out orders over several passes, each once", async () => {
    await saveOrderHistoryState(shopId, { ...NEAR_TARGET, progress: "complete", from: "2025-11-17" });
    const orders = ["7600", "7601", "7602"].map((name, hour) =>
      order(name, `2025-11-19T1${hour}:00:00Z`),
    );
    const shop = shopify(orders);
    const [first, second, third] = orders.map(({ id }) => id);
    for (const left of [[first, second], [third]]) {
      await recordSkippedOrders({ shopId, durableJobId: "h-earlier", day: "2025-11-19", orders: left });
    }
    let passes = 1;
    while ((await runPass(shop.admin, "h-many", oneOrderPerPass())).status === "CONTINUE") {
      expect(await state()).toMatchObject({ progress: "complete" });
      passes += 1;
      expect(passes).toBeLessThan(12);
    }
    // One order each, also when the list of one day holds two (R400-4).
    expect(passes).toBe(3);
    expect(shop.read).toEqual([first, second, third]);
    expect(await stored([first, second, third])).toBe(3);
    expect(await skippedIssues()).toMatchObject([{ status: "RESOLVED" }, { status: "RESOLVED" }]);
  });

  it("does not wait for an order whose answer cannot be stored (R353-6)", async () => {
    await nearTarget();
    const broken = order("7700", "2025-11-19T10:00:00Z");
    const shop = shopify([broken]);
    shop.malformed.add(broken.id);
    expect(await runPass(shop.admin, "h-malformed")).toEqual({ status: "SUCCEEDED" });
    expect(await skippedIssues()).toMatchObject([
      { status: "OPEN", redactedEvidence: { orders: [broken.id] } },
    ]);
  });

  it("keeps only the orders that still cannot be stored on the list", async () => {
    await saveOrderHistoryState(shopId, { ...NEAR_TARGET, progress: "complete", from: "2025-11-17" });
    const [fine, broken] = ["7800", "7801"].map((name) => order(name, "2025-11-19T10:00:00Z"));
    const shop = shopify([fine, broken]);
    shop.malformed.add(broken.id);
    await recordSkippedOrders({
      shopId,
      durableJobId: "h-earlier",
      day: "2025-11-19",
      orders: [fine.id, broken.id],
    });
    expect(await runPass(shop.admin, "h-partial")).toEqual({ status: "SUCCEEDED" });
    expect(await stored([fine.id])).toBe(1);
    expect(await skippedIssues()).toMatchObject([
      { status: "OPEN", redactedEvidence: { orders: [broken.id], triedBy: "h-partial" } },
    ]);
    expect(await hasSkippedOrders(shopId)).toBe(true);

    shop.malformed.clear();
    expect(await runPass(shop.admin, "h-partial-2")).toEqual({ status: "SUCCEEDED" });
    expect(await hasSkippedOrders(shopId)).toBe(false);
  });

  it("gives up on an order that still cannot be stored after 30 days (R400-1)", async () => {
    await saveOrderHistoryState(shopId, { ...NEAR_TARGET, progress: "complete", from: "2025-11-17" });
    const broken = order("7850", "2025-11-19T10:00:00Z");
    const shop = shopify([broken]);
    await recordSkippedOrders({
      shopId,
      durableJobId: "h-earlier",
      day: "2025-11-19",
      orders: [broken.id],
    });
    const foundDaysAgo = (days: number) =>
      prisma.dataIssue.updateMany({
        where: { shopId },
        data: { detectedAt: new Date(Date.now() - days * 24 * 60 * 60_000) },
      });
    await foundDaysAgo(29);
    expect(await hasSkippedOrders(shopId)).toBe(true);
    await foundDaysAgo(31);
    expect(await hasSkippedOrders(shopId)).toBe(false);
    expect(await runPass(shop.admin, "h-given-up")).toEqual({ status: "SUCCEEDED" });
    expect(shop.read).toEqual([]);
    expect(await skippedIssues()).toMatchObject([{ status: "OPEN" }]);
  });

  it("keeps a complete history complete when the store takes the access back (R400-3)", async () => {
    await saveOrderHistoryState(shopId, { ...NEAR_TARGET, progress: "complete", from: "2025-11-17" });
    await recordSkippedOrders({
      shopId,
      durableJobId: "h-earlier",
      day: "2025-11-19",
      orders: ["gid://shopify/Order/7860"],
    });
    const shop = shopify([], ["read_orders"]);
    expect(await runPass(shop.admin, "h-access-lost")).toEqual({ status: "SUCCEEDED" });
    expect(shop.read).toEqual([]);
    expect(await state()).toMatchObject({ progress: "complete" });
  });

  it("goes on as soon as a store gives the access back (S400-3)", async () => {
    await saveOrderHistoryState(shopId, { ...NEAR_TARGET, progress: "limited" });
    const shop = shopify(
      ["7870", "7871"].map((name, hour) => order(name, `2025-11-19T1${hour}:00:00Z`)),
    );
    // Stopped inside the first day, before any day is covered.
    expect(await runPass(shop.admin, "h-access-back", oneOrderPerPass())).toMatchObject({
      status: "CONTINUE",
    });
    expect(await state()).toMatchObject({ progress: "filling", from: "2025-11-20" });
  });

  it("leaves another store's left-out orders alone", async () => {
    await saveOrderHistoryState(shopId, { ...NEAR_TARGET, progress: "complete", from: "2025-11-17" });
    const theirs = order("7900", "2025-11-19T10:00:00Z");
    await recordSkippedOrders({
      shopId: otherShopId,
      durableJobId: "h-earlier",
      day: "2025-11-19",
      orders: [theirs.id],
    });
    expect(await hasSkippedOrders(shopId)).toBe(false);
    expect(await readSkippedOrders(shopId, "h-stores")).toEqual([]);

    const shop = shopify([theirs]);
    expect(await runPass(shop.admin, "h-stores")).toEqual({ status: "SUCCEEDED" });
    expect(shop.read).toEqual([]);
    expect(await hasSkippedOrders(otherShopId)).toBe(true);
  });

  it("reads nothing for a store whose processing is off", async () => {
    await nearTarget();
    const shop = shopify([order("7950", "2025-11-19T10:00:00Z")]);
    await prisma.shop.update({ where: { id: shopId }, data: { processingEnabled: false } });
    try {
      await expect(runPass(shop.admin, "h-off")).rejects.toThrow("shop_processing_disabled");
      expect(shop.queries).toEqual([]);
      expect(shop.read).toEqual([]);
    } finally {
      await prisma.shop.update({ where: { id: shopId }, data: { processingEnabled: true } });
    }
  });

  it("counts back from the start of the first import, not from when it was queued (R353-4)", async () => {
    const run = (status: "SUCCEEDED" | "FAILED", createdAt: string) => ({
      shopId,
      syncDomain: ORDER_FACTS_SYNC_DOMAIN,
      source: ORDER_FACTS_SYNC_JOB_TYPE,
      status,
      correlationId: "h-late-import",
      createdAt: new Date(createdAt),
    });
    await prisma.syncRun.createMany({
      data: [
        run("SUCCEEDED", "2026-01-10T10:00:00Z"), // before the install
        run("FAILED", "2026-01-20T10:00:00Z"),
        run("SUCCEEDED", "2026-01-24T10:00:00Z"),
        run("SUCCEEDED", "2026-01-26T10:00:00Z"),
      ],
    });
    try {
      const shop = shopify([], ["read_orders"]);
      await runPass(shop.admin, "h-late-import");
      expect(await state()).toMatchObject({ from: "2025-11-25" });
    } finally {
      await prisma.syncRun.deleteMany({ where: { correlationId: "h-late-import" } });
    }
  });

  it("queues no second job while one is queued or running, on a new day either (R353-7)", async () => {
    const tenant = {
      shopId,
      myshopifyDomain: SHOP_A_DOMAIN,
      source: "verified_scheduler",
      correlationId: "h-queue",
    } as TenantAuthority;
    const enqueue = (day: string) =>
      enqueueOrderFactsHistory(tenant, { idempotencyKey: `h-queue:${day}` });
    const jobs = { shopId, jobType: ORDER_FACTS_HISTORY_JOB_TYPE };
    try {
      expect(await enqueue("2026-01-20")).toEqual({ enqueued: true });
      for (const jobState of ["DISPATCH_LEASED", "ENQUEUED", "RUNNING"] as const) {
        await prisma.durableJob.updateMany({ where: jobs, data: { state: jobState } });
        expect(await enqueue("2026-01-21")).toEqual({ enqueued: false });
      }
      await prisma.durableJob.updateMany({ where: jobs, data: { state: "SUCCEEDED" } });
      expect(await enqueue("2026-01-20")).toEqual({ enqueued: false });
      expect(await enqueue("2026-01-21")).toEqual({ enqueued: true });
    } finally {
      await prisma.durableJob.deleteMany({ where: jobs });
    }
  });

  it("starts over after a reinstall", async () => {
    await nearTarget();
    await prisma.shop.update({ where: { id: shopId }, data: { reinstalledAt: D_NOW } });
    expect(await state()).toBeNull();
  });
});
