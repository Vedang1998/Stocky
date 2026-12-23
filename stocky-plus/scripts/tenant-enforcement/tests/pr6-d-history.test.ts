/**
 * The history import: older orders fill in newest day first, a stopped import
 * carries on without storing an order twice, and only days read through count
 * as covered.
 */
import type { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  ORDER_HISTORY_PAGE_TRIES,
  ORDER_HISTORY_PASS_MS,
  runOrderHistoryStep,
} from "../../../app/lib/order-facts/sync/history";
import {
  readOrderHistoryState,
  saveOrderHistoryState,
} from "../../../app/lib/order-facts/sync/history-state";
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

const INSTALLED = new Date("2026-01-19T10:00:00Z");
const PAGE_SIZE = 2;

let prisma: PrismaClient;
let shopId: string;

beforeAll(async () => {
  ({ prisma, shopAId: shopId } = await setupPr6DDatabase());
}, 120_000);
afterAll(() => prisma?.$disconnect());
beforeEach(async () => {
  await prisma.syncCursor.deleteMany({ where: { shopId } });
  await prisma.shop.update({
    where: { id: shopId },
    data: { createdAt: INSTALLED, reinstalledAt: null },
  });
});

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
  const admin: typeof inner = {
    ...inner,
    graphql: async (query, options) => {
      const name = operationNameOf(query);
      if (name === "OrderFactById") read.push(String(options?.variables?.id));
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
  return { admin, queries, read };
}

function runPass(
  admin: ReturnType<typeof shopify>["admin"],
  job: string,
  clock: () => Date = () => D_NOW,
) {
  return withTxnHost(shopId, (db) =>
    runOrderHistoryStep({
      db,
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
const nearTarget = () =>
  saveOrderHistoryState(shopId, {
    installedAt: INSTALLED.toISOString(),
    timeZone: "America/New_York",
    progress: "filling",
    from: "2025-11-20",
    target: "2025-11-17",
    after: null,
    tries: 0,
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
    expect(
      await prisma.dataIssue.findFirst({
        where: { shopId, reasonCode: "order_facts_history_orders_skipped" },
      }),
    ).toMatchObject({
      severity: "WARNING",
      redactedEvidence: { day: "2025-11-19", orders: [busy.id] },
    });
  });

  it("starts over after a reinstall", async () => {
    await nearTarget();
    await prisma.shop.update({ where: { id: shopId }, data: { reinstalledAt: D_NOW } });
    expect(await state()).toBeNull();
  });
});
