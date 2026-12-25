/**
 * What the nightly order check puts right when Shopify's own message never
 * came: an order deleted in Shopify, and a change to an order from months ago.
 */
import type { PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { runOrderFactsReconcileJob } from "../../../app/jobs/workers/order-facts/sync-jobs";
import { operationNameOf } from "../../../app/lib/order-facts/admin-read/__tests__/mock-admin";
import { ORDER_FACTS_CURSOR_INCREMENTAL } from "../../../app/lib/order-facts/sync/constants";
import { persistOrderFactsCursor } from "../../../app/lib/order-facts/sync/control-plane";
import { saveOrderHistoryState } from "../../../app/lib/order-facts/sync/history-state";
import type { TenantAuthority } from "../../../app/tenant/authority.server";
import {
  SHOP_A_DOMAIN,
  createOrderFactsAdmin,
  inWindowHeader,
  queryForShop,
  setupPr6DDatabase,
  standardStore,
  withTxnHost,
} from "./pr6-d-pg-harness";

const DAY = 24 * 60 * 60 * 1000;
const INSTALLED = new Date(Date.now() - 300 * DAY);
const daysAgo = (days: number) =>
  new Date(Math.floor((Date.now() - days * DAY) / 1000) * 1000).toISOString();

let prisma: PrismaClient;
let shopId: string;
let run = 0;

beforeAll(async () => {
  ({ prisma, shopAId: shopId } = await setupPr6DDatabase());
}, 120_000);
afterAll(() => prisma?.$disconnect());
afterEach(() => vi.restoreAllMocks());
beforeEach(async () => {
  run += 1;
  await prisma.shop.update({
    where: { id: shopId },
    data: { createdAt: INSTALLED, reinstalledAt: null },
  });
  await prisma.syncCursor.deleteMany({ where: { shopId } });
  // Orders of the test before are out of every stretch that is checked.
  await queryForShop(
    shopId,
    `UPDATE "ShopifyOrderFact" SET "processedAt" = '2001-01-01T00:00:00Z' RETURNING "id"`,
    [],
  );
});

type Order = { id: string; processedAt: string; updatedAt: string };

/** A shop in Shopify: its orders can change and be deleted without a message. */
function shopify(scopes = ["read_orders", "read_all_orders"]) {
  const orders = new Map<string, Order>();
  const counted: string[] = [];
  const listed: string[] = [];
  const read: string[] = [];
  const admin = {
    /** Stands in for an answer of the count, when set. */
    count: undefined as (() => { count: number; precision: string }) | undefined,
    /** Orders Shopify's search leaves out although they exist. */
    unlisted: new Set<string>(),
    graphql: async (query: string, options?: { variables?: Record<string, unknown> }) => {
      const name = operationNameOf(query);
      const filter = String(options?.variables?.query ?? "");
      const matching = () => {
        const from = /processed_at:>='([^']+)'/.exec(filter)?.[1] ?? "";
        const before = /processed_at:<'([^']+)'/.exec(filter)?.[1] ?? "9";
        const changed = /updated_at:>='([^']+)'/.exec(filter)?.[1] ?? "";
        const oldest = scopes.includes("read_all_orders") ? "" : daysAgo(60);
        return [...orders.values()].filter(
          (order) =>
            order.processedAt >= from &&
            order.processedAt < before &&
            order.processedAt >= oldest &&
            order.updatedAt >= changed &&
            !admin.unlisted.has(order.id),
        );
      };
      if (name === "OrderFactsOrdersCount") {
        counted.push(filter);
        const ordersCount = admin.count?.() ?? {
          count: matching().length,
          precision: "EXACT",
        };
        return { json: async () => ({ data: { ordersCount } }) } as Response;
      }
      if (name === "OrderFactsWindowListing") {
        listed.push(filter);
        const edges = matching().map((order) => ({
          cursor: order.id,
          node: { ...order, createdAt: order.processedAt, cancelledAt: null },
        }));
        return {
          json: async () => ({
            data: { orders: { pageInfo: { hasNextPage: false, endCursor: null }, edges } },
          }),
        } as Response;
      }
      if (name === "OrderFactById") {
        const id = String(options?.variables?.id);
        read.push(id);
        if (!orders.has(id)) {
          return { json: async () => ({ data: { order: null } }) } as Response;
        }
      }
      const inner = createOrderFactsAdmin({
        stores: Object.fromEntries(
          [...orders.values()].map((order) => [
            order.id,
            standardStore(order.id, {
              header: inWindowHeader({
                ...order,
                legacyResourceId: order.id.replace(/\D/g, ""),
                createdAt: order.processedAt,
              }),
            }),
          ]),
        ),
        scopes,
      });
      return inner.graphql(query, options);
    },
  };
  return {
    admin,
    orders,
    counted,
    listed,
    read,
    place(name: string, processedDaysAgo: number) {
      const id = `gid://shopify/Order/${run}${name}`;
      const processedAt = daysAgo(processedDaysAgo);
      orders.set(id, { id, processedAt, updatedAt: daysAgo(0) });
      return id;
    },
    forgetCalls() {
      for (const calls of [counted, listed, read]) calls.length = 0;
    },
  };
}

/** Orders of the last night are read again, older changes are not. */
const lastNight = () =>
  persistOrderFactsCursor({
    shopId,
    domain: ORDER_FACTS_CURSOR_INCREMENTAL,
    cursorValue: daysAgo(1),
  });

let nights = 0;
function night(store: ReturnType<typeof shopify>) {
  nights += 1;
  return withTxnHost(shopId, (db) =>
    runOrderFactsReconcileJob({
      authority: { shopId, myshopifyDomain: SHOP_A_DOMAIN } as TenantAuthority,
      admin: store.admin,
      db,
      durableJobId: `night-${nights}`,
      correlationId: `night-${nights}`,
      payload: { reason: "nightly", mode: "incremental" },
    }),
  );
}

const existence = async (id: string) =>
  (
    await queryForShop<{ existenceState: string }>(
      shopId,
      `SELECT "existenceState" FROM "ShopifyOrderFact" WHERE "shopifyGid" = $1`,
      [id],
    )
  )[0]?.existenceState;

const historyBackTo = (days: number) =>
  saveOrderHistoryState(shopId, {
    installedAt: INSTALLED.toISOString(),
    timeZone: "America/New_York",
    progress: "filling",
    from: daysAgo(days).slice(0, 10) as never,
    target: daysAgo(730).slice(0, 10) as never,
    after: null,
    tries: 0,
  });

describe("nightly order check", () => {
  it("reads a change to an order from months ago", async () => {
    const store = shopify();
    await lastNight();
    const old = store.place("100", 200);
    expect(await night(store)).toEqual({ status: "SUCCEEDED" });
    expect(await existence(old)).toBe("LIVE");
  });

  it("takes an order that was deleted in Shopify without a message out of the sales", async () => {
    const store = shopify();
    await lastNight();
    const kept = store.place("200", 5);
    const deleted = store.place("201", 5);
    await night(store);
    store.orders.delete(deleted);
    store.forgetCalls();

    expect(await night(store)).toEqual({ status: "SUCCEEDED" });

    expect(await existence(deleted)).toBe("ABSENT");
    expect(await existence(kept)).toBe("LIVE");
    store.forgetCalls();
    await night(store);
    expect(store.read).not.toContain(deleted);
  });

  it("finds a deleted order as far back as the order history is complete", async () => {
    const store = shopify();
    await lastNight();
    const covered = store.place("300", 150);
    const beyond = store.place("301", 290);
    await night(store);
    await historyBackTo(200);
    store.orders.clear();

    await night(store);

    expect(await existence(covered)).toBe("ABSENT");
    expect(await existence(beyond)).toBe("LIVE");
  });

  it("leaves older orders alone once the store takes back the permission for them", async () => {
    const before = shopify();
    await lastNight();
    const old = before.place("400", 150);
    const recent = before.place("401", 5);
    await night(before);
    await historyBackTo(200);

    const after = shopify(["read_orders"]);
    after.orders.set(recent, before.orders.get(recent)!);
    await night(after);

    expect(after.read).not.toContain(old);
    expect(await existence(old)).toBe("LIVE");
    expect(await existence(recent)).toBe("LIVE");
  });

  it("keeps an order that Shopify's list leaves out but still has", async () => {
    const store = shopify();
    await lastNight();
    const order = store.place("500", 5);
    await night(store);
    store.admin.unlisted.add(order);
    store.forgetCalls();

    await night(store);

    expect(store.read).toEqual([order]);
    expect(await existence(order)).toBe("LIVE");
  });

  it("lists nothing more on a night when the numbers are equal", async () => {
    const store = shopify();
    await lastNight();
    store.place("600", 5);
    await night(store);
    store.forgetCalls();
    await night(store);
    expect(store.counted.length).toBeGreaterThan(0);
    expect(store.listed).toHaveLength(1);
  });

  it.each([
    ["is not exact", () => ({ count: 0, precision: "AT_LEAST" })],
    [
      "fails",
      () => {
        throw new Error("Timeout");
      },
    ],
  ])("changes nothing and ends well when Shopify's number %s", async (_name, count) => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const store = shopify();
    await lastNight();
    const order = store.place("700", 5);
    await night(store);
    store.orders.clear();
    store.admin.count = count;

    expect(await night(store)).toEqual({ status: "SUCCEEDED" });

    expect(await existence(order)).toBe("LIVE");
    expect(logged.mock.calls.length).toBeLessThanOrEqual(1);
  });

  it("finds one deleted order among many", async () => {
    const store = shopify();
    await lastNight();
    const ids = Array.from({ length: 230 }, (_, i) => store.place(`8${1000 + i}`, 2 + (i % 25)));
    await night(store);
    store.orders.delete(ids[117]);
    store.forgetCalls();

    await night(store);

    expect(await existence(ids[117])).toBe("ABSENT");
    expect(store.read).toContain(ids[117]);
    const left = await queryForShop<{ n: number }>(
      shopId,
      `SELECT count(*)::int AS n FROM "ShopifyOrderFact"
       WHERE "existenceState" = 'LIVE' AND "shopifyGid" = ANY($1)`,
      [ids],
    );
    expect(left[0].n).toBe(229);
  });
});
