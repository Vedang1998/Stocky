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
/** Orders whose read by id is older than their listing, and for how many reads. */
let lagging = new Map<string, number>();
/** Orders another job is still reading. */
let busy = new Set<string>();
/** Receipts of the orders the applicator wrote: what a later pass of the job finds. */
let written = new Set<string>();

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

vi.mock("./refetch", () => ({
  readGrantedAccessScopes: vi.fn(async () => ["read_orders"]),
  readShopTimezoneCurrencyOrThrow: vi.fn(async () => ({
    ianaTimezone: "America/New_York",
    currencyCode: "USD",
  })),
}));

vi.mock("./apply-composition", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./apply-composition")>()),
  probeReceiptBeforeShopifyIo: vi.fn(
    async (_db: unknown, _shopId: string, receipt: { applicationKey: string }) =>
      written.has(receipt.applicationKey) ? "already_applied" : "proceed",
  ),
}));

vi.mock("./apply-nominated", () => ({
  nominatedReceipt: vi.fn(
    (input: { durableJobId: string; shopifyGid: string; listedUpdatedAt?: string }) => ({
      applicationKey: `${input.durableJobId}:${input.shopifyGid}:${input.listedUpdatedAt}`,
    }),
  ),
  applyNominatedOrderGid: vi.fn(
    async ({ shopifyGid, receipt }: { shopifyGid: string; receipt: { applicationKey: string } }) => {
      if (busy.has(shopifyGid)) {
        const { OrderObservationInFlightError } = await import("./apply-composition");
        throw new OrderObservationInFlightError("another job is reading this order");
      }
      const lagsFor = lagging.get(shopifyGid) ?? 0;
      if (lagsFor > 0) {
        lagging.set(shopifyGid, lagsFor - 1);
        return { status: "incomplete", reason: "order_read_older_than_listed" };
      }
      if (failing.has(shopifyGid)) return { status: "unreadable" };
      written.add(receipt.applicationKey);
      return { status: "applied" };
    },
  ),
}));

import {
  ORDER_FACTS_CURSOR_INCREMENTAL,
  ORDER_FACTS_CURSOR_RECONCILE_RESUME,
  ORDER_FACTS_MAX_WINDOW_PAGES,
  ORDER_FACTS_OBSERVATION_WAIT_REASON,
  ORDER_FACTS_OBSERVATION_WAIT_RECONCILE_RETRY_MS,
  ORDER_FACTS_READ_OLDER_THAN_LISTED_REASON,
  ORDER_FACTS_WINDOW_PAGE_SIZE,
} from "./constants";
import { applyNominatedOrderGid } from "./apply-nominated";
import { runOrderFactsReconcileStep } from "./reconcile";
import { runOrderFactsReconcileJob } from "../../../jobs/workers/order-facts/sync-jobs";
import { readGrantedAccessScopes, readShopTimezoneCurrencyOrThrow } from "./refetch";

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
  lagging = new Map();
  busy = new Set();
  written = new Set();
  vi.mocked(applyNominatedOrderGid).mockClear();
  vi.mocked(readGrantedAccessScopes).mockClear();
  vi.mocked(readShopTimezoneCurrencyOrThrow).mockClear();
});

describe("reconcile across attempts", () => {
  it("reads the granted scopes and the shop's currency once per page, not once per order", async () => {
    listing = orders(ORDER_FACTS_WINDOW_PAGE_SIZE + 20);
    expect((await step("job-1")).status).toBe("SUCCEEDED");
    expect(readGrantedAccessScopes).toHaveBeenCalledTimes(2);
    expect(readShopTimezoneCurrencyOrThrow).toHaveBeenCalledTimes(2);
    const applied = vi.mocked(applyNominatedOrderGid).mock.calls.map(([input]) => input.shopReads);
    expect(applied).toHaveLength(ORDER_FACTS_WINDOW_PAGE_SIZE + 20);
    expect(applied).not.toContain(undefined);
  });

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

describe("a worker that lost the job", () => {
  it.each([
    ["while more orders wait", 3],
    ["with the last order", 1],
  ])("applies nothing further and stores no position (%s)", async (_when, listed) => {
    listing = orders(listed);
    const lost = new AbortController();
    vi.mocked(applyNominatedOrderGid).mockImplementationOnce(async () => {
      lost.abort(new Error("lost"));
      return { status: "applied" } as never;
    });

    await expect(
      runOrderFactsReconcileJob({
        authority: {
          shopId: "shop-a",
          myshopifyDomain: "a.myshopify.com",
          source: "verified_job",
          correlationId: "corr",
        },
        admin: {} as never,
        db: {} as never,
        durableJobId: "job-1",
        correlationId: "corr",
        signal: lost.signal,
      }),
    ).rejects.toThrow("lost");

    expect(applyNominatedOrderGid).toHaveBeenCalledTimes(1);
    expect(cursors.size).toBe(0);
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

describe("an order whose read by id is older than its listing (SEC205-N1)", () => {
  const WATERMARK = "2026-11-30T00:00:00.000Z";

  it("is named by the reason the applicator gives for it", () => {
    expect(ORDER_FACTS_READ_OLDER_THAN_LISTED_REASON).toBe("order_read_older_than_listed");
  });

  it("tells the applicator the time the listing gave for each order", async () => {
    listing = orders(2);
    await step("job-1");
    expect(vi.mocked(applyNominatedOrderGid).mock.calls.map(([input]) => input.listedUpdatedAt)).toEqual(
      listing.map((listed) => listed.updatedAt),
    );
  });

  it("is not counted as applied: the sweep comes back for it and the watermark stays until it is read as listed", async () => {
    cursors.set(ORDER_FACTS_CURSOR_INCREMENTAL, WATERMARK);
    listing = orders(3);
    // Stale when the sweep reaches it, and still stale on the try at the end of the pass.
    lagging.set(listing[1].id, 2);

    const waiting = await step("job-1");

    expect(waiting).toMatchObject({
      status: "CONTINUE",
      backoffMs: ORDER_FACTS_OBSERVATION_WAIT_RECONCILE_RETRY_MS,
      reason: ORDER_FACTS_READ_OLDER_THAN_LISTED_REASON,
    });
    expect(waiting.coverage).toMatchObject({ appliedGids: 2, incompleteGids: 1, watermarkPersisted: false });
    expect(cursors.get(ORDER_FACTS_CURSOR_INCREMENTAL)).toBe(WATERMARK);

    vi.mocked(applyNominatedOrderGid).mockClear();
    const finished = await step("job-1");

    expect(finished.status).toBe("SUCCEEDED");
    expect(finished.coverage).toMatchObject({ appliedGids: 3, incompleteGids: 0 });
    expect(cursors.get(ORDER_FACTS_CURSOR_INCREMENTAL)).toBe(listing.at(-1)!.updatedAt);
    // The pass that comes back hands the applicator only the order the job had not written (SEC177-N1).
    expect(vi.mocked(applyNominatedOrderGid).mock.calls.map(([input]) => input.shopifyGid)).toEqual([
      listing[1].id,
    ]);
  });

  it("is applied in the same pass when the read has caught up by the end of it", async () => {
    listing = orders(3);
    lagging.set(listing[0].id, 1);

    const result = await step("job-1");

    expect(result.status).toBe("SUCCEEDED");
    expect(result.coverage).toMatchObject({ appliedGids: 3, incompleteGids: 0 });
    // Read once in its place and once more after the last order.
    expect(vi.mocked(applyNominatedOrderGid).mock.calls.map(([input]) => input.shopifyGid)).toEqual([
      listing[0].id,
      listing[1].id,
      listing[2].id,
      listing[0].id,
    ]);
  });

  it("says it waits for another job's read when one order is under one and another is lagging (SEC234-N2)", async () => {
    listing = orders(3);
    busy = new Set([listing[0].id]);
    lagging.set(listing[1].id, 2);

    const waiting = await step("job-1");

    // The lagging-read reason is given only when nothing else is waited for.
    expect(waiting).toMatchObject({
      status: "CONTINUE",
      backoffMs: ORDER_FACTS_OBSERVATION_WAIT_RECONCILE_RETRY_MS,
      reason: ORDER_FACTS_OBSERVATION_WAIT_REASON,
    });
    expect(ORDER_FACTS_OBSERVATION_WAIT_REASON).toBe("order_observation_in_flight");
    expect(waiting.coverage).toMatchObject({ appliedGids: 1, incompleteGids: 2, watermarkPersisted: false });
  });

  it("leaves the run incomplete, with the watermark behind it, when the job has no attempt left", async () => {
    cursors.set(ORDER_FACTS_CURSOR_INCREMENTAL, WATERMARK);
    listing = orders(2);
    lagging.set(listing[1].id, 2);

    const result = await step("job-1", { finalAttempt: true });

    expect(result).toMatchObject({ status: "PARTIAL_FAILURE", reason: "reconcile_incomplete" });
    expect(result.coverage.incompleteGids).toBe(1);
    expect(cursors.get(ORDER_FACTS_CURSOR_INCREMENTAL)).toBe(WATERMARK);
  });

  it("is still plainly incomplete, not held back, when an order cannot be applied for another reason", async () => {
    listing = orders(2);
    failing = new Set([listing[0].id]);

    const result = await step("job-1");

    expect(result).toMatchObject({ status: "PARTIAL_FAILURE", reason: "reconcile_incomplete" });
    expect(vi.mocked(applyNominatedOrderGid)).toHaveBeenCalledTimes(2);
  });
});
