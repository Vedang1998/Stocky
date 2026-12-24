import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  UnfinishedStockChange,
  UnfinishedStockChangesResult,
} from "../../services/unfinished-stock-changes.server";
import {
  DEFAULT_UNFINISHED_STOCK_CHECK_INTERVAL_MS,
  REPEAT_AFTER_MS,
  createUnfinishedStockReporter,
  resolveUnfinishedStockCheckIntervalMs,
  startUnfinishedStockCheckLoop,
} from "./unfinished-stock-changes";

const change = (documentId: string): UnfinishedStockChange => ({
  document: "count",
  documentId,
  state: "RETRY_PENDING",
  lastActivityAt: new Date("2026-12-24T10:00:00Z"),
});

const shop = (shopId: string, ...documentIds: string[]) => ({
  shopId,
  myshopifyDomain: `${shopId}.myshopify.com`,
  changes: documentIds.map(change),
});

const NOTHING: UnfinishedStockChangesResult = { shops: [], failed: 0 };

describe("unfinished stock change log", () => {
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("names the document, its state and when it was last touched", () => {
    createUnfinishedStockReporter()([shop("a", "count-1")], 0);
    expect(warn.mock.calls).toEqual([
      [
        "Unfinished stock changes at a.myshopify.com: 1 left for over 15 minutes: count count-1 RETRY_PENDING since 2026-12-24T10:00:00.000Z",
      ],
    ]);
  });

  it("logs the same change once, and again after a day", () => {
    const report = createUnfinishedStockReporter();
    report([shop("a", "count-1")], 0);
    report([shop("a", "count-1")], REPEAT_AFTER_MS - 1);
    expect(warn).toHaveBeenCalledTimes(1);
    report([shop("a", "count-1")], REPEAT_AFTER_MS);
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it("logs a shop again when another change is left there", () => {
    const report = createUnfinishedStockReporter();
    report([shop("a", "count-1"), shop("b", "count-2")], 0);
    warn.mockClear();
    report([shop("a", "count-1", "count-3"), shop("b", "count-2")], 1);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain("a.myshopify.com: 2 left");
  });

  it("stays quiet when one of several changes is finished", () => {
    const report = createUnfinishedStockReporter();
    report([shop("a", "count-1", "count-2")], 0);
    report([shop("a", "count-2")], 1);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("logs a change that was finished and left again", () => {
    const report = createUnfinishedStockReporter();
    report([shop("a", "count-1")], 0);
    report([], 1);
    report([shop("a", "count-1")], 2);
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it("names ten changes and counts the rest", () => {
    const ids = Array.from({ length: 13 }, (_, i) => `count-${i + 1}`);
    createUnfinishedStockReporter()([shop("a", ...ids)], 0);
    const line = String(warn.mock.calls[0][0]);
    expect(line).toContain("13 left");
    expect(line).toContain("count-10 ");
    expect(line).not.toContain("count-11 ");
    expect(line).toMatch(/; and 3 more$/);
  });
});

describe("unfinished stock change loop", () => {
  let timer: NodeJS.Timeout | null = null;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  afterEach(() => {
    if (timer) clearInterval(timer);
    timer = null;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("checks every ten minutes by default", async () => {
    const check = vi.fn(async () => NOTHING);
    timer = startUnfinishedStockCheckLoop({}, check);
    await vi.advanceTimersByTimeAsync(
      DEFAULT_UNFINISHED_STOCK_CHECK_INTERVAL_MS - 1,
    );
    expect(check).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(check).toHaveBeenCalledTimes(1);
  });

  it("does not start a check while the last one is still going", async () => {
    let finish: (result: UnfinishedStockChangesResult) => void = () => {};
    const check = vi.fn(
      () =>
        new Promise<UnfinishedStockChangesResult>((resolve) => {
          finish = resolve;
        }),
    );
    timer = startUnfinishedStockCheckLoop(
      { STOCKY_UNFINISHED_STOCK_CHECK_INTERVAL_MS: "1000" },
      check,
    );
    await vi.advanceTimersByTimeAsync(3_000);
    expect(check).toHaveBeenCalledTimes(1);
    finish(NOTHING);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(check).toHaveBeenCalledTimes(2);
  });

  it("keeps going after a check throws", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const check = vi
      .fn<() => Promise<UnfinishedStockChangesResult>>()
      .mockRejectedValueOnce(new Error("database is down"))
      .mockResolvedValue(NOTHING);
    timer = startUnfinishedStockCheckLoop(
      { STOCKY_UNFINISHED_STOCK_CHECK_INTERVAL_MS: "1000" },
      check,
    );
    await vi.advanceTimersByTimeAsync(2_000);
    expect(check).toHaveBeenCalledTimes(2);
    expect(error).toHaveBeenCalledWith(
      "Unfinished stock change check failed:",
      "database is down",
    );
  });

  it("can be turned off, and refuses an interval that is not a whole number", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(
      startUnfinishedStockCheckLoop({
        STOCKY_UNFINISHED_STOCK_CHECK_INTERVAL_MS: "0",
      }),
    ).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(() =>
      resolveUnfinishedStockCheckIntervalMs({
        STOCKY_UNFINISHED_STOCK_CHECK_INTERVAL_MS: "10m",
      }),
    ).toThrow("whole number of milliseconds");
  });
});
