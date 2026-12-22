import { readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { buildCatalogue, MAX_VARIANTS_PER_PRODUCT, VENDOR_NAMES } from "./catalogue";
import { acquireRunLock } from "./run-lock";
import { orderCountFor, planDay, weekdayOf } from "./sales-plan";
import {
  assertTestStore,
  createCliClient,
  TEST_STORE_DOMAIN,
  UncertainWriteError,
  type CommandRunner,
} from "./shopify";
import { allocateOrder, openingStock, restockDeltas } from "./stock";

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

describe("weekday", () => {
  it("reads the day of week of a calendar day", () => {
    expect(weekdayOf("2026-12-22")).toBe(2);
    expect(weekdayOf("2027-01-03")).toBe(0);
  });
});

describe("test store guard", () => {
  type Call = string[];
  const shopAnswer = (domain: string) =>
    JSON.stringify({ data: { shop: { myshopifyDomain: domain, ianaTimezone: "America/New_York", currencyCode: "USD" } } });

  function fakeCli(answers: { code: number; stdout: string }[]) {
    const calls: Call[] = [];
    const run: CommandRunner = async (args) => {
      calls.push(args);
      const answer = answers[Math.min(calls.length - 1, answers.length - 1)];
      return { ...answer, stderr: "" };
    };
    return { calls, run };
  }

  const flag = (args: string[], name: string) => args[args.indexOf(name) + 1];

  it("only ever targets the test store and allows mutations only for mutations", async () => {
    const { calls, run } = fakeCli([{ code: 0, stdout: shopAnswer(TEST_STORE_DOMAIN) }]);
    const client = createCliClient(run);
    await assertTestStore(client);
    await client.graphql("mutation { x }");
    expect(calls.map((args) => flag(args, "--store"))).toEqual([TEST_STORE_DOMAIN, TEST_STORE_DOMAIN]);
    expect(calls[0]).not.toContain("--allow-mutations");
    expect(calls[1]).toContain("--allow-mutations");
  });

  it("refuses to go on when the CLI is signed in to another shop", async () => {
    const { run } = fakeCli([{ code: 0, stdout: shopAnswer("other-shop.myshopify.com") }]);
    await expect(assertTestStore(createCliClient(run))).rejects.toThrow(/Refusing to write/);
  });

  it("accepts output that holds only the data", async () => {
    const { run } = fakeCli([{ code: 0, stdout: JSON.stringify({ shop: { myshopifyDomain: TEST_STORE_DOMAIN, ianaTimezone: "UTC", currencyCode: "USD" } }) }]);
    await expect(assertTestStore(createCliClient(run))).resolves.toEqual({ ianaTimezone: "UTC", currencyCode: "USD" });
  });

  it("treats unreadable output from a write as uncertain, not as a crash", async () => {
    const { calls, run } = fakeCli([{ code: 0, stdout: "Update available!\n{}" }]);
    await expect(createCliClient(run).graphql("mutation { x }", {}, { notIdempotent: true })).rejects.toBeInstanceOf(
      UncertainWriteError,
    );
    expect(calls).toHaveLength(1);
  });

  it("never resends a non-idempotent write after a failed call", async () => {
    const { calls, run } = fakeCli([{ code: 1, stdout: "" }]);
    await expect(createCliClient(run).graphql("mutation { x }", {}, { notIdempotent: true })).rejects.toBeInstanceOf(
      UncertainWriteError,
    );
    expect(calls).toHaveLength(1);
  });

  it("keeps every product within one page of variants", () => {
    for (const product of catalogue) expect(product.variants.length).toBeLessThanOrEqual(MAX_VARIANTS_PER_PRODUCT);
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
