import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KEEP_MINUTES, KeptResults } from "./kept-results.server";
import type { ReportData } from "./types";

const RANGE = { range: "last_30_days" };

function report(rows: number): ReportData<number> {
  return {
    columns: [],
    rows: Array.from({ length: rows }, (_, i) => i),
    rowKey: String,
    defaultSort: { key: "none", direction: "asc" },
    facets: [],
    searchKeys: [],
    summarize: () => [],
    notices: [],
    methodNotes: [],
    dataAsOf: null,
  };
}

/** Works a report of `rows` rows out in `ms`. */
function taking(ms: number, rows = 10) {
  return vi.fn(async () => {
    await vi.advanceTimersByTimeAsync(ms);
    return report(rows);
  });
}

beforeEach(() => {
  vi.useFakeTimers({ now: new Date("2026-12-23T20:00:00Z") });
});

afterEach(async () => {
  // Everything kept expires, so no test sees another's results.
  await vi.runAllTimersAsync();
  vi.useRealTimers();
});

describe("KeptResults", () => {
  it("uses a slow result again and says when it was worked out", async () => {
    const results = new KeptResults<number>();
    const slow = taking(3_000);

    const first = await results.computeOrReuse("shop-a", RANGE, slow);
    expect(first.reused).toBe(false);
    await vi.advanceTimersByTimeAsync(60_000);
    const second = await results.computeOrReuse("shop-a", { ...RANGE }, slow);

    expect(slow).toHaveBeenCalledTimes(1);
    expect(second.reused).toBe(true);
    expect(second.data).toBe(first.data);
    expect(second.computedAt).toEqual(new Date("2026-12-23T20:00:03Z"));
  });

  it("works a quick report out every time", async () => {
    const results = new KeptResults<number>();
    const quick = taking(200);
    await results.computeOrReuse("shop-a", RANGE, quick);
    const again = await results.computeOrReuse("shop-a", RANGE, quick);
    expect(quick).toHaveBeenCalledTimes(2);
    expect(again.reused).toBe(false);
  });

  it("never gives one shop another shop's figures", async () => {
    const results = new KeptResults<number>();
    const shopA = await results.computeOrReuse("shop-a", RANGE, taking(3_000, 1));
    const shopB = await results.computeOrReuse("shop-b", RANGE, taking(3_000, 2));
    expect(shopB.reused).toBe(false);
    expect(shopB.data.rows).toHaveLength(2);
    const again = await results.computeOrReuse("shop-a", RANGE, taking(3_000, 9));
    expect(again.data).toBe(shopA.data);
  });

  it("keeps a different range, option or day apart", async () => {
    const results = new KeptResults<number>();
    const slow = taking(3_000);
    await results.computeOrReuse("shop-a", { ...RANGE, today: "2026-12-23" }, slow);
    await results.computeOrReuse("shop-a", { ...RANGE, today: "2026-12-24" }, slow);
    await results.computeOrReuse("shop-a", { range: "last_7_days" }, slow);
    expect(slow).toHaveBeenCalledTimes(3);
  });

  it("forgets a result when its minutes are over", async () => {
    const results = new KeptResults<number>();
    const slow = taking(3_000);
    await results.computeOrReuse("shop-a", RANGE, slow);
    await vi.advanceTimersByTimeAsync(KEEP_MINUTES * 60_000);
    expect(vi.getTimerCount()).toBe(0);
    await results.computeOrReuse("shop-a", RANGE, slow);
    expect(slow).toHaveBeenCalledTimes(2);
  });

  it("lets a second request wait for the run that is already going", async () => {
    const results = new KeptResults<number>();
    let finish!: (data: ReportData<number>) => void;
    const compute = vi.fn(
      () => new Promise<ReportData<number>>((resolve) => (finish = resolve)),
    );
    const both = Promise.all([
      results.computeOrReuse("shop-a", RANGE, compute),
      results.computeOrReuse("shop-a", RANGE, compute),
    ]);
    finish(report(3));
    const [first, second] = await both;
    expect(compute).toHaveBeenCalledTimes(1);
    expect(second.data).toBe(first.data);
  });

  it("does not keep a failure, however it fails", async () => {
    const results = new KeptResults<number>();
    const rejects = vi.fn(async () => Promise.reject(new Error("no database")));
    const throws = vi.fn(() => {
      throw new Error("no database");
    });
    for (const fails of [rejects, throws]) {
      await expect(
        results.computeOrReuse("shop-a", RANGE, fails),
      ).rejects.toThrow("no database");
    }
    const works = await results.computeOrReuse("shop-a", RANGE, taking(10, 4));
    expect(works.data.rows).toHaveLength(4);
  });

  it("drops the oldest results of any report to stay within its rows", async () => {
    const stock = new KeptResults<number>();
    const sales = new KeptResults<number>();
    await stock.computeOrReuse("shop-a", RANGE, taking(3_000, 500_000));
    await sales.computeOrReuse("shop-b", RANGE, taking(3_000, 200_000));
    await sales.computeOrReuse("shop-c", RANGE, taking(3_000, 200_000));

    const reused = async (results: KeptResults<number>, shop: string) =>
      (await results.computeOrReuse(shop, RANGE, taking(1, 1))).reused;
    expect(await reused(stock, "shop-a")).toBe(false);
    expect(await reused(sales, "shop-b")).toBe(true);
    expect(await reused(sales, "shop-c")).toBe(true);
  });

  it("holds six results at most, however small", async () => {
    const results = new KeptResults<number>();
    const shops = ["a", "b", "c", "d", "e", "f", "g"];
    for (const shop of shops) {
      await results.computeOrReuse(shop, RANGE, taking(3_000));
    }
    const reused = [];
    for (const shop of shops) {
      const again = await results.computeOrReuse(shop, RANGE, taking(1));
      if (again.reused) reused.push(shop);
    }
    expect(reused).toEqual(["b", "c", "d", "e", "f", "g"]);
  });

  it("does not empty itself for a result that would never fit", async () => {
    const results = new KeptResults<number>();
    await results.computeOrReuse("shop-a", RANGE, taking(3_000));
    await results.computeOrReuse("shop-b", RANGE, taking(3_000, 800_001));
    const quick = taking(1);
    expect((await results.computeOrReuse("shop-a", RANGE, quick)).reused).toBe(true);
    expect((await results.computeOrReuse("shop-b", RANGE, quick)).reused).toBe(false);
  });
});
