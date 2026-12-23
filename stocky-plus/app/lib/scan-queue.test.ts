import { describe, expect, it } from "vitest";
import {
  addScanResult,
  readUnfinished,
  scanStoreKey,
  writeUnfinished,
  type UnfinishedScan,
  createScanQueue,
  MAX_SHOWN_REFUSALS,
  type ScanResult,
} from "./scan-queue";

describe("scan queue", () => {
  it("hands codes out in the order they were scanned, each once", () => {
    const queue = createScanQueue<string>();
    queue.push("A");
    queue.push("B");
    expect(queue.take()).toBe("A");
    queue.push("C"); // scanned while A is being saved
    expect([queue.take(), queue.take(), queue.take()]).toEqual([
      "B",
      "C",
      undefined,
    ]);
  });

  it("counts what is waiting", () => {
    const queue = createScanQueue<number>();
    expect(queue.size).toBe(0);
    queue.push(1);
    queue.push(2);
    expect(queue.size).toBe(2);
    queue.take();
    expect(queue.size).toBe(1);
  });

  it("loses and repeats nothing when six codes arrive faster than they are saved", () => {
    const queue = createScanQueue<string>();
    const sent: string[] = [];
    const codes = ["1", "2", "3", "4", "5", "6"];
    // The first goes out at once; the rest arrive during its save.
    queue.push(codes[0]);
    sent.push(queue.take() as string);
    codes.slice(1).forEach((code) => queue.push(code));
    for (let next = queue.take(); next !== undefined; next = queue.take())
      sent.push(next);
    expect(sent).toEqual(codes);
  });
});

describe("addScanResult", () => {
  const ok = (code: string): ScanResult => ({
    code,
    ok: true,
    text: "counted",
  });
  const refused = (code: string): ScanResult => ({
    code,
    ok: false,
    text: "not found",
  });
  const empty: { refused: ScanResult[]; last: ScanResult | null } = {
    refused: [],
    last: null,
  };

  it("keeps a refusal on screen while later scans succeed", () => {
    let shown = addScanResult(empty, refused("BAD"));
    shown = addScanResult(shown, ok("111"));
    shown = addScanResult(shown, ok("222"));
    expect(shown.refused.map((r) => r.code)).toEqual(["BAD"]);
    expect(shown.last?.code).toBe("222");
  });

  it("does not let a refusal replace the last success", () => {
    const shown = addScanResult(
      addScanResult(empty, ok("111")),
      refused("BAD"),
    );
    expect(shown.last?.code).toBe("111");
  });

  it("shows the most recent refusals when there are many", () => {
    let shown = empty;
    for (let i = 1; i <= MAX_SHOWN_REFUSALS + 2; i += 1) {
      shown = addScanResult(shown, refused(`C${i}`));
    }
    expect(shown.refused).toHaveLength(MAX_SHOWN_REFUSALS);
    expect(shown.refused[0].code).toBe("C3");
  });
});

describe("unfinished scans kept across a reload", () => {
  const memory = () => {
    const data = new Map<string, string>();
    return {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => void data.set(key, value),
      removeItem: (key: string) => void data.delete(key),
      has: (key: string) => data.has(key),
    };
  };
  const scan = (id: number, sent: boolean): UnfinishedScan => ({
    id,
    code: `C${id}`,
    quantity: "1",
    sent,
  });

  it("gives back what was saved, and nothing for another page or shop", () => {
    const storage = memory();
    const mine = scanStoreKey("/app/stocktakes/1", "a.myshopify.com");
    writeUnfinished(storage, mine, [scan(1, true), scan(2, false)]);
    expect(readUnfinished(storage, mine)).toEqual([
      scan(1, true),
      scan(2, false),
    ]);
    expect(
      readUnfinished(
        storage,
        scanStoreKey("/app/stocktakes/2", "a.myshopify.com"),
      ),
    ).toEqual([]);
    expect(
      readUnfinished(
        storage,
        scanStoreKey("/app/stocktakes/1", "b.myshopify.com"),
      ),
    ).toEqual([]);
  });

  it("removes the entry once nothing is left", () => {
    const storage = memory();
    const key = scanStoreKey("/app/transfers/1", null);
    writeUnfinished(storage, key, [scan(1, false)]);
    writeUnfinished(storage, key, []);
    expect(storage.has(key)).toBe(false);
  });

  it("ignores damaged or foreign data", () => {
    const storage = memory();
    storage.setItem("k", "not json");
    expect(readUnfinished(storage, "k")).toEqual([]);
    storage.setItem("k", JSON.stringify([{ code: 5 }, scan(3, false)]));
    expect(readUnfinished(storage, "k")).toEqual([scan(3, false)]);
  });
});
