/**
 * runOrderFactsReconcileStep across attempts, with Shopify, the applicator
 * and the control-plane store mocked: a listing longer than one attempt
 * continues where the last attempt stopped, the incremental watermark is read
 * with an overlap, and the nightly run ends after one pass.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const cursors = new Map<string, string>();
const queries: Array<{ query: string; after: string | null }> = [];
let listing: Array<{ id: string; updatedAt: string }> = [];
let failing = new Set<string>();

vi.mock("./control-plane", () => ({
  assertShopProcessingEnabled: vi.fn(async () => undefined),
  readOrderFactsCursor: vi.fn(async ({ domain }: { domain: string }) => cursors.get(domain) ?? null),
  persistOrderFactsCursor: vi.fn(
    async ({ domain, cursorValue }: { domain: string; cursorValue: string }) => {
      cursors.set(domain, cursorValue);
    },
  ),
  clearOrderFactsCursor: vi.fn(async ({ domain }: { domain: string }) => {
    cursors.delete(domain);
  }),
  persistOrderFactsCoverageHealth: vi.fn(async () => undefined),
  recordOrderFactsDataIssue: vi.fn(async () => undefined),
  resolveOrderFactsDataIssue: vi.fn(async () => undefined),
}));

vi.mock("./window-read", () => ({
  readOrderFactsWindowPage: vi.fn(
    async (_admin: unknown, input: { query: string; first: number; after: string | null }) => {
      queries.push({ query: input.query, after: input.after });
      const start = input.after == null ? 0 : Number(input.after);
      const orders = listing.slice(start, start + input.first);
      const end = start + orders.length;
      return { orders, hasNextPage: end < listing.length, endCursor: String(end) };
    },
  ),
}));

vi.mock("./apply-nominated", () => ({
  nominatedReceipt: vi.fn(() => "receipt"),
  applyNominatedOrderGid: vi.fn(async ({ shopifyGid }: { shopifyGid: string }) => ({
    status: failing.has(shopifyGid) ? "unreadable" : "applied",
  })),
}));

import {
  ORDER_FACTS_CURSOR_INCREMENTAL,
  ORDER_FACTS_CURSOR_RECONCILE_RESUME,
  ORDER_FACTS_MAX_WINDOW_PAGES,
  ORDER_FACTS_WINDOW_PAGE_SIZE,
} from "./constants";
import { runOrderFactsReconcileStep } from "./reconcile";

const NOW = new Date("2026-12-16T09:00:00Z");
const PER_ATTEMPT = ORDER_FACTS_MAX_WINDOW_PAGES * ORDER_FACTS_WINDOW_PAGE_SIZE;

function orders(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    id: `gid://shopify/Order/${index + 1}`,
    updatedAt: new Date(Date.UTC(2026, 11, 1) + index * 1000).toISOString(),
  }));
}

function step(durableJobId: string, extra: Record<string, unknown> = {}) {
  return runOrderFactsReconcileStep({
    db: {} as never,
    admin: {} as never,
    shop: { id: "shop-a", myshopifyDomain: "a.myshopify.com" },
    shopId: "shop-a",
    durableJobId,
    correlationId: "corr",
    mode: "incremental",
    now: NOW,
    ...extra,
  });
}

beforeEach(() => {
  cursors.clear();
  queries.length = 0;
  failing = new Set();
});

describe("reconcile across attempts", () => {
  it("continues a listing longer than one attempt where the last attempt stopped, and finishes", async () => {
    listing = orders(PER_ATTEMPT + 120);
    const first = await step("job-1");
    expect(first).toMatchObject({ status: "PARTIAL_FAILURE", reason: "window_pages_remaining" });
    expect(first.coverage.examinedGids).toBe(PER_ATTEMPT);

    const second = await step("job-1");
    expect(second.status).toBe("SUCCEEDED");
    // The second attempt reads only what was left, on the same listing.
    expect(second.coverage.examinedGids).toBe(120);
    const secondReads = queries.slice(ORDER_FACTS_MAX_WINDOW_PAGES);
    expect(secondReads[0].after).toBe(String(PER_ATTEMPT));
    expect(new Set(queries.map((read) => read.query)).size).toBe(1);
    // The watermark is the newest order read over both attempts.
    expect(cursors.get(ORDER_FACTS_CURSOR_INCREMENTAL)).toBe(listing.at(-1)!.updatedAt);
    expect(cursors.has(ORDER_FACTS_CURSOR_RECONCILE_RESUME)).toBe(false);
  });

  it("keeps an order an earlier attempt could not apply: the run is incomplete and the watermark stays", async () => {
    cursors.set(ORDER_FACTS_CURSOR_INCREMENTAL, "2026-11-30T00:00:00.000Z");
    listing = orders(PER_ATTEMPT + 120);
    failing = new Set([listing[4].id]);
    const first = await step("job-1");
    expect(first).toMatchObject({ status: "PARTIAL_FAILURE", reason: "window_pages_remaining" });
    expect(first.coverage.incompleteGids).toBe(1);

    const second = await step("job-1");
    expect(second).toMatchObject({ status: "PARTIAL_FAILURE", reason: "reconcile_incomplete" });
    expect(second.coverage.incompleteGids).toBe(1);
    expect(second.coverage.watermarkPersisted).toBe(false);
    expect(cursors.get(ORDER_FACTS_CURSOR_INCREMENTAL)).toBe("2026-11-30T00:00:00.000Z");
    expect(cursors.has(ORDER_FACTS_CURSOR_RECONCILE_RESUME)).toBe(false);
  });

  it("ends the nightly run the same way when the unapplied order was in an earlier attempt", async () => {
    cursors.set(ORDER_FACTS_CURSOR_INCREMENTAL, "2026-11-30T00:00:00.000Z");
    listing = orders(PER_ATTEMPT + 120);
    failing = new Set([listing[4].id]);
    await step("job-1", { endAfterOnePass: true });
    const second = await step("job-1", { endAfterOnePass: true });
    expect(second.status).toBe("SUCCEEDED");
    expect(second.coverage.incompleteGids).toBe(1);
    expect(cursors.get(ORDER_FACTS_CURSOR_INCREMENTAL)).toBe("2026-11-30T00:00:00.000Z");
  });

  it("starts from the top for another job, not from a position an earlier job left", async () => {
    listing = orders(PER_ATTEMPT + 10);
    await step("job-1");
    queries.length = 0;
    await step("job-2");
    expect(queries[0].after).toBeNull();
  });

  it("reads orders changed since the watermark less an hour", async () => {
    cursors.set(ORDER_FACTS_CURSOR_INCREMENTAL, "2026-12-15T09:30:00.000Z");
    listing = orders(3);
    await step("job-1");
    expect(queries[0].query).toContain("updated_at:>='2026-12-15T08:30:00.000Z'");
  });
});

describe("nightly run", () => {
  it("ends after one pass when an order cannot be applied, leaving the watermark for the next night", async () => {
    cursors.set(ORDER_FACTS_CURSOR_INCREMENTAL, "2026-11-30T00:00:00.000Z");
    listing = orders(5);
    failing = new Set([listing[2].id]);
    const result = await step("job-1", { endAfterOnePass: true });
    expect(result.status).toBe("SUCCEEDED");
    expect(result.coverage.incompleteGids).toBe(1);
    expect(cursors.get(ORDER_FACTS_CURSOR_INCREMENTAL)).toBe("2026-11-30T00:00:00.000Z");
  });

  it("still continues a listing longer than one attempt", async () => {
    listing = orders(PER_ATTEMPT + 1);
    const result = await step("job-1", { endAfterOnePass: true });
    expect(result).toMatchObject({ status: "PARTIAL_FAILURE", reason: "window_pages_remaining" });
  });

  it("is retried, as before, when it is not the nightly run", async () => {
    listing = orders(2);
    failing = new Set([listing[0].id]);
    const result = await step("job-1");
    expect(result).toMatchObject({ status: "PARTIAL_FAILURE", reason: "reconcile_incomplete" });
  });
});
