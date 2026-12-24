import { readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { buildCatalogue, MAX_VARIANTS_PER_PRODUCT, VENDOR_NAMES } from "./catalogue";
import { assertAllCreated, placeOrder } from "./orders";
import { acquireRunLock } from "./run-lock";
import { orderCountFor, planDay, weekdayOf } from "./sales-plan";
import {
  assertTestStore,
  createAdminClient,
  fetchAccessToken,
  RateLimitError,
  readAppKey,
  TEST_STORE_DOMAIN,
  UncertainWriteError,
  type AdminClient,
} from "./shopify";
import { allocateOrder, deliveryDue, openingStock, restockDeltas } from "./stock";

const catalogue = buildCatalogue();

describe("synthetic catalogue", () => {
  it("has a few hundred products from twelve suppliers", () => {
    expect(catalogue).toHaveLength(300);
    expect(VENDOR_NAMES).toHaveLength(12);
    expect(new Set(catalogue.map((p) => p.vendor)).size).toBe(12);
  });

  it("gives every product a unique handle and every variant a unique SKU", () => {
    const skus = catalogue.flatMap((p) => p.variants.map((v) => v.sku));
    expect(new Set(catalogue.map((p) => p.handle)).size).toBe(catalogue.length);
    expect(new Set(skus).size).toBe(skus.length);
  });

  it("is identical on every build, so reruns match Shopify by SKU", () => {
    expect(buildCatalogue()).toEqual(catalogue);
  });

  it("prices every variant above its cost with sales mixes that add to one", () => {
    for (const product of catalogue) {
      const mix = product.variants.reduce((s, v) => s + v.mix, 0);
      expect(mix).toBeCloseTo(1, 6);
      for (const v of product.variants) expect(Number(v.cost)).toBeLessThan(Number(v.price));
    }
  });

  it("includes products that never sell, for dead-stock reports", () => {
    expect(catalogue.some((p) => p.pattern === "dead" && p.baseDemand === 0)).toBe(true);
  });
});

describe("daily sales plan", () => {
  it("replays the same orders for the same day", () => {
    expect(planDay(catalogue, "2026-12-15", 300)).toEqual(planDay(catalogue, "2026-12-15", 300));
  });

  it("plans a few hundred orders, more on Saturdays than on Sundays", () => {
    const saturday = orderCountFor("2027-01-16", 300);
    const sunday = orderCountFor("2027-01-17", 300);
    expect(saturday).toBeGreaterThan(sunday);
    expect(orderCountFor("2027-01-14", 300)).toBeGreaterThan(200);
    expect(orderCountFor("2027-01-14", 300)).toBeLessThan(400);
  });

  it("never sells a product with no demand and keeps times inside the day", () => {
    const dead = new Set(catalogue.filter((p) => p.baseDemand === 0).flatMap((p) => p.variants.map((v) => v.sku)));
    for (const order of planDay(catalogue, "2026-12-20", 300)) {
      expect(order.minuteOfDay).toBeGreaterThanOrEqual(0);
      expect(order.minuteOfDay).toBeLessThan(24 * 60);
      expect(order.lines.length).toBeGreaterThan(0);
      for (const line of order.lines) expect(dead.has(line.sku)).toBe(false);
    }
  });

  it("refuses a malformed or impossible day", () => {
    expect(() => planDay(catalogue, "2026-13-01", 300)).toThrow();
    expect(() => planDay(catalogue, "22/12/2026", 300)).toThrow();
  });
});

describe("stock", () => {
  it("opens every variant with stock split 70/30 across two locations", () => {
    const stock = openingStock(catalogue, "2026-12-22", 300, 2);
    for (const product of catalogue) {
      for (const v of product.variants) {
        const [main, second] = stock.get(v.sku)!;
        expect(main + second).toBeGreaterThan(0);
        expect(main).toBeGreaterThanOrEqual(second);
      }
    }
  });

  it("ships an order from one location and drops lines it cannot fill", () => {
    const stock = new Map([
      ["A", [5, 0]],
      ["B", [0, 4]],
    ]);
    const allocation = allocateOrder(
      [
        { sku: "A", quantity: 2 },
        { sku: "B", quantity: 1 },
      ],
      stock,
      0,
      2,
    );
    expect(allocation).toEqual({ locationIndex: 0, lines: [{ sku: "A", quantity: 2 }] });
    expect(stock.get("A")).toEqual([3, 0]);
    expect(stock.get("B")).toEqual([0, 4]);
  });

  it("records a lost sale when no location has the stock", () => {
    const stock = new Map([["A", [1, 0]]]);
    expect(allocateOrder([{ sku: "A", quantity: 2 }], stock, 0, 2)).toBeNull();
    expect(stock.get("A")).toEqual([1, 0]);
  });

  it("restocks only self-restocked suppliers that are running low", () => {
    const empty = new Map(catalogue.flatMap((p) => p.variants.map((v) => [v.sku, [0, 0]] as [string, number[]])));
    const deltas = restockDeltas(catalogue, empty, "2026-12-28", 300);
    const selfRestocked = new Set(
      catalogue.filter((p) => p.selfRestocked).flatMap((p) => p.variants.map((v) => v.sku)),
    );
    expect(deltas.length).toBeGreaterThan(0);
    for (const d of deltas) {
      expect(selfRestocked.has(d.sku)).toBe(true);
      expect(d.delta).toBeGreaterThan(0);
    }
  });
});

describe("supplier deliveries", () => {
  it("arrive on a Monday that has no sales yet, and only once", () => {
    expect(deliveryDue("2026-12-28", 0)).toBe(true);
    expect(deliveryDue("2026-12-28", 263)).toBe(false);
    expect(deliveryDue("2026-12-29", 0)).toBe(false);
  });
});

describe("weekday", () => {
  it("reads the day of week of a calendar day", () => {
    expect(weekdayOf("2026-12-22")).toBe(2);
    expect(weekdayOf("2027-01-03")).toBe(0);
  });
});

describe("test store guard", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

  it("only ever calls the test store host", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      return url.endsWith("/admin/oauth/access_token")
        ? json({ access_token: "token" })
        : json({ data: { shop: { myshopifyDomain: TEST_STORE_DOMAIN, ianaTimezone: "America/New_York", currencyCode: "USD" } } });
    });
    vi.stubGlobal("fetch", fetchMock);
    const client = createAdminClient(await fetchAccessToken({ clientId: "id", clientSecret: "secret" }));
    await assertTestStore(client);
    const calls = fetchMock.mock.calls as unknown as [string, RequestInit][];
    expect(calls).toHaveLength(2);
    for (const [input, init] of calls) {
      expect(new URL(input).host).toBe(TEST_STORE_DOMAIN);
      expect(init.redirect).toBe("error");
    }
  });

  it("refuses to go on when the token belongs to another shop", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => json({ data: { shop: { myshopifyDomain: "other-shop.myshopify.com", ianaTimezone: "UTC", currencyCode: "USD" } } })),
    );
    await expect(assertTestStore(createAdminClient("token"))).rejects.toThrow(/Refusing to write/);
  });

  it("never resends a non-idempotent write after a server error", async () => {
    const fetchMock = vi.fn(async () => json({}, 502));
    vi.stubGlobal("fetch", fetchMock);
    await expect(
      createAdminClient("token").graphql("mutation { x }", {}, { notIdempotent: true }),
    ).rejects.toBeInstanceOf(UncertainWriteError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("treats a connection lost during a write as uncertain and does not resend it", async () => {
    const fetchMock = vi.fn(async () => Promise.reject(new Error("socket hang up")));
    vi.stubGlobal("fetch", fetchMock);
    await expect(
      createAdminClient("token").graphql("mutation { x }", {}, { notIdempotent: true }),
    ).rejects.toBeInstanceOf(UncertainWriteError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("treats an answer cut off during a write as uncertain", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response('{"data":', { status: 200 })));
    await expect(
      createAdminClient("token").graphql("mutation { x }", {}, { notIdempotent: true }),
    ).rejects.toBeInstanceOf(UncertainWriteError);
  });

  it("retries the sign-in while the network is down, then says which step failed", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn().mockRejectedValueOnce(new Error("fetch failed")).mockResolvedValueOnce(json({ access_token: "token" }));
    vi.stubGlobal("fetch", fetchMock);
    const key = { clientId: "id", clientSecret: "secret" };
    const signedIn = fetchAccessToken(key);
    await vi.runAllTimersAsync();
    await expect(signedIn).resolves.toBe("token");

    fetchMock.mockRejectedValue(new Error("fetch failed"));
    const refused = expect(fetchAccessToken(key)).rejects.toThrow("Could not reach Shopify to sign in");
    await vi.runAllTimersAsync();
    await refused;
  });

  it.each([
    ["HTTP 429", () => json({}, 429)],
    ["THROTTLED", () => json({ errors: [{ message: "Throttled", extensions: { code: "THROTTLED" } }] })],
  ])("reports a lasting %s on a write as a rate limit, not as maybe applied", async (_name, answer) => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", vi.fn(async () => answer()));
    const refused = expect(
      createAdminClient("token").graphql("mutation { x }", {}, { notIdempotent: true }),
    ).rejects.toBeInstanceOf(RateLimitError);
    await vi.runAllTimersAsync();
    await refused;
  });

  it("repeats a read after a dropped connection", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn().mockRejectedValueOnce(new Error("socket hang up")).mockResolvedValue(json({ data: { ok: true } }));
    vi.stubGlobal("fetch", fetchMock);
    const answer = createAdminClient("token").graphql("{ ok }");
    await vi.runAllTimersAsync();
    await expect(answer).resolves.toEqual({ ok: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("treats an error answer to a write as uncertain, with Shopify's message", async () => {
    const fetchMock = vi.fn(async () => json({ errors: [{ message: "Access denied for orderCreate field." }] }));
    vi.stubGlobal("fetch", fetchMock);
    const attempt = createAdminClient("token").graphql("mutation { x }", {}, { notIdempotent: true });
    await expect(attempt).rejects.toMatchObject({ message: "GraphQL error: Access denied for orderCreate field.", answered: true });
    await expect(attempt).rejects.toBeInstanceOf(UncertainWriteError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("names a missing Keychain item without showing the other one", async () => {
    const read = async (_service: string, account: string) => {
      if (account === "client-secret") throw new Error("not found");
      return "the-client-id";
    };
    await expect(readAppKey(read)).rejects.toThrow(/^Keychain has no readable "client-secret" item for propo-test-store-data$/);
  });

  it("keeps every product within one page of variants", () => {
    for (const product of catalogue) expect(product.variants.length).toBeLessThanOrEqual(MAX_VARIANTS_PER_PRODUCT);
  });
});

describe("placing an order", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const order = { sourceIdentifier: "propo-sim-2026-12-08-0" };
  const created = { orderCreate: { order: { id: "gid://shopify/Order/1" }, userErrors: [] } };
  const limited = { orderCreate: { order: null, userErrors: [{ message: "Too many attempts" }] } };

  /** Answers each orderCreate from `answers` (last one repeats); lookups find `onStore`, or throw `lookupError`. */
  function fakeStore(answers: (object | Error)[], onStore: string[] = [], lookupError?: Error) {
    let sent = 0;
    const client: AdminClient = {
      async graphql<T>(query: string) {
        if (query.includes("orderCreate")) {
          const answer = answers[Math.min(sent++, answers.length - 1)];
          if (answer instanceof Error) throw answer;
          return answer as T;
        }
        if (lookupError) throw lookupError;
        return {
          orders: { nodes: onStore.map((sourceIdentifier) => ({ sourceIdentifier })), pageInfo: { hasNextPage: false, endCursor: null } },
        } as T;
      },
    };
    return { client, sent: () => sent };
  }

  async function place(client: AdminClient) {
    const outcome = placeOrder(client, order, "2026-12-08").then((value) => ({ value }), (error: Error) => ({ error: error.message }));
    await vi.runAllTimersAsync();
    return outcome;
  }

  it("counts an order Shopify created but would not show, and does not send it again", async () => {
    const store = fakeStore([new UncertainWriteError("not approved to access the Order object", true)], [order.sourceIdentifier]);
    expect(await place(store.client)).toEqual({ value: true });
    expect(store.sent()).toBe(1);
  });

  it("stops with Shopify's message when it refused the order", async () => {
    const store = fakeStore([new UncertainWriteError("Access denied for orderCreate field.", true)]);
    expect(await place(store.client)).toEqual({ error: "Access denied for orderCreate field." });
    expect(store.sent()).toBe(1);
  });

  it("stops without sending again when it cannot look the order up", async () => {
    const store = fakeStore([new UncertainWriteError("HTTP 502")], [], new Error("not approved to access the Order object"));
    expect(await place(store.client)).toEqual({ error: "not approved to access the Order object" });
    expect(store.sent()).toBe(1);
  });

  it("sends again after a lost connection only once the order is known to be missing", async () => {
    const store = fakeStore([new UncertainWriteError("no response"), created]);
    expect(await place(store.client)).toEqual({ value: true });
    expect(store.sent()).toBe(2);
  });

  it("waits out a rate limit that outlasts the client's own retries", async () => {
    const store = fakeStore([new RateLimitError("HTTP 429"), new RateLimitError("HTTP 429"), created]);
    expect(await place(store.client)).toEqual({ value: true });
    expect(store.sent()).toBe(3);
  });

  it("fails the run when any order was left uncreated", () => {
    expect(() => assertAllCreated(0)).not.toThrow();
    expect(() => assertAllCreated(1)).toThrow(/could not be created/);
  });

  it("waits out the dev-store order limit, and gives up in the end", async () => {
    expect(await place(fakeStore([limited, created]).client)).toEqual({ value: true });
    expect(await place(fakeStore([limited]).client)).toEqual({ value: false });
  });
});

describe("run lock", () => {
  const lockPath = join(tmpdir(), `propo-test-lock-${process.pid}-${Date.now()}`);

  it("refuses a second run while the first holds the lock, then allows one after release", () => {
    const release = acquireRunLock(lockPath);
    expect(() => acquireRunLock(lockPath)).toThrow(/in progress/);
    release();
    acquireRunLock(lockPath)();
  });

  it("takes over a lock left by a run that died", () => {
    writeFileSync(lockPath, "999999999");
    const release = acquireRunLock(lockPath);
    expect(readFileSync(lockPath, "utf8")).toBe(String(process.pid));
    release();
  });
});
