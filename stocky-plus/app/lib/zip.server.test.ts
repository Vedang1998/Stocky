import { describe, expect, it } from "vitest";
import { stockyZip } from "../test-utils/stocky-export";
import { readZipEntries, ZipReadError } from "./zip.server";

const LIMITS = { maxEntries: 10, maxEntryBytes: 1_000_000 };

describe("readZipEntries", () => {
  it("reads deflated and stored entries, with or without ZIP64 size fields", () => {
    for (const options of [{}, { stored: true }, { zip64: false }, { stored: true, zip64: false }]) {
      const zip = stockyZip({ "a.csv": "one,two\n1,2\n", "b.txt": "skip me", "c.json": "{}" }, options);
      const found = readZipEntries(zip, new Set(["a.csv", "c.json", "missing.csv"]), LIMITS, "a.csv");
      expect([...found.keys()].sort()).toEqual(["a.csv", "c.json"]);
      expect(found.get("a.csv")!.toString("utf8")).toBe("one,two\n1,2\n");
      expect(found.get("c.json")!.toString("utf8")).toBe("{}");
    }
  });

  it("refuses an entry larger than the limit, even one that only grows when unpacked", () => {
    const big = stockyZip({ "a.csv": "x".repeat(2_000_000) });
    expect(big.length).toBeLessThan(10_000);
    expect(() => readZipEntries(big, new Set(["a.csv"]), LIMITS, "a.csv")).toThrow(/larger than this app accepts/);

    // A central directory that understates the size is caught while inflating.
    const lying = stockyZip({ "a.csv": "x".repeat(2_000_000) }, { zip64: false });
    const directory = lying.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    lying.writeUInt32LE(10, directory + 24);
    expect(() => readZipEntries(lying, new Set(["a.csv"]), LIMITS, "a.csv")).toThrow(ZipReadError);
  });

  it("refuses too many entries, encrypted entries and files that are not ZIPs", () => {
    const many = stockyZip(Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`${i}.csv`, "x"])));
    expect(() => readZipEntries(many, new Set(["0.csv"]), LIMITS, "a.csv")).toThrow(/more files/);

    const locked = stockyZip({ "a.csv": "x" }, { zip64: false });
    const directory = locked.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    locked.writeUInt16LE(1, directory + 8);
    expect(() => readZipEntries(locked, new Set(["a.csv"]), LIMITS, "a.csv")).toThrow(/password/);

    expect(() => readZipEntries(Buffer.from("a,b\n1,2\n"), new Set(["a.csv"]), LIMITS, "a.csv")).toThrow(
      /not a ZIP archive/,
    );
    const cut = stockyZip({ "a.csv": "hello" });
    expect(() => readZipEntries(cut.subarray(10), new Set(["a.csv"]), LIMITS, "a.csv")).toThrow(ZipReadError);
  });
});
