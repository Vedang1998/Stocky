import { describe, expect, it, vi } from "vitest";
import {
  addScanResult,
  focusScanField,
  groupUnfinished,
  heldMoveAfterSaving,
  leftOverKey,
  readUnfinished,
  scanStoreKey,
  writeUnfinished,
  type UnfinishedScan,
  createScanQueue,
  MAX_KEPT_REFUSALS,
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

  it("keeps a very long run of refusals only up to a limit", () => {
    let shown = empty;
    for (let i = 1; i <= MAX_KEPT_REFUSALS + 2; i += 1) {
      shown = addScanResult(shown, refused(`C${i}`));
    }
    expect(shown.refused).toHaveLength(MAX_KEPT_REFUSALS);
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

  it("gives back what was saved for one page, and nothing for another page", () => {
    const storage = memory();
    const mine = scanStoreKey("/app/stocktakes/1");
    writeUnfinished(() => storage, mine, [scan(1, true), scan(2, false)]);
    expect(readUnfinished(() => storage, mine)).toEqual([
      scan(1, true),
      scan(2, false),
    ]);
    expect(
      readUnfinished(() => storage, scanStoreKey("/app/stocktakes/2")),
    ).toEqual([]);
  });

  it("files a visit's list under one name whatever the address query is", () => {
    expect(scanStoreKey("/app/stocktakes/1")).not.toContain("shop");
    expect(leftOverKey("/app/stocktakes/1")).not.toBe(
      scanStoreKey("/app/stocktakes/1"),
    );
  });

  it("removes the entry once nothing is left", () => {
    const storage = memory();
    const key = scanStoreKey("/app/transfers/1");
    writeUnfinished(() => storage, key, [scan(1, false)]);
    writeUnfinished(() => storage, key, []);
    expect(storage.has(key)).toBe(false);
  });

  it("ignores damaged or foreign data", () => {
    const storage = memory();
    storage.setItem("k", "not json");
    expect(readUnfinished(() => storage, "k")).toEqual([]);
    storage.setItem("k", JSON.stringify([{ code: 5 }, scan(3, false)]));
    expect(readUnfinished(() => storage, "k")).toEqual([scan(3, false)]);
  });

  it("goes on without storage when the browser refuses to open it", () => {
    const refused = () => {
      throw new DOMException("Access is denied", "SecurityError");
    };
    expect(readUnfinished(refused, "k")).toEqual([]);
    expect(() => writeUnfinished(refused, "k", [scan(1, true)])).not.toThrow();
    expect(() => writeUnfinished(refused, "k", [])).not.toThrow();
  });
});

describe("groupUnfinished", () => {
  it("adds up scans of one code and keeps sent and waiting apart", () => {
    const scans: UnfinishedScan[] = [
      { id: 1, code: "A", quantity: "1", sent: true },
      { id: 2, code: "A", quantity: "2", sent: false },
      { id: 3, code: "A", quantity: "3", sent: false },
      { id: 4, code: "B", quantity: "", sent: false },
    ];
    expect(groupUnfinished(scans)).toEqual([
      { code: "A", units: 1, sent: true },
      { code: "A", units: 5, sent: false },
      { code: "B", units: 1, sent: false },
    ]);
  });
});

describe("heldMoveAfterSaving", () => {
  it("goes on to the clicked page when every code was counted", () => {
    expect(heldMoveAfterSaving(0)).toBe("go");
  });

  it("stays on the page when any code was refused, so the refusal is seen", () => {
    expect(heldMoveAfterSaving(1)).toBe("stay");
    expect(heldMoveAfterSaving(7)).toBe("stay");
  });
});

describe("focusScanField", () => {
  it("puts the cursor in the code field and scrolls the form, not the field, into view", () => {
    const field = { focus: vi.fn(), scrollIntoView: vi.fn() };
    const querySelector = vi.fn(() => field);
    const scrollIntoView = vi.fn();

    expect(
      focusScanField({ isConnected: true, querySelector, scrollIntoView }),
    ).toBe(true);

    expect(querySelector).toHaveBeenCalledWith('[name="code"]');
    expect(scrollIntoView).toHaveBeenCalledWith({ block: "center" });
    expect(field.scrollIntoView).not.toHaveBeenCalled();
    expect(field.focus).toHaveBeenCalledWith({ preventScroll: true });
  });

  it("does nothing when the form is gone or has no code field", () => {
    expect(focusScanField(null)).toBe(false);
    expect(
      focusScanField({ isConnected: false, querySelector: () => ({}) }),
    ).toBe(false);
    expect(
      focusScanField({ isConnected: true, querySelector: () => null }),
    ).toBe(false);
  });
});
