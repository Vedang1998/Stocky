import { describe, expect, it, vi } from "vitest";
import { streamJsonlBatches } from "./jsonl-stream";
import type { JsonlResumePoint } from "./types";

async function* chunks(...values: Array<string | Uint8Array>) {
  for (const value of values) yield value;
}

const product = (id: number) =>
  JSON.stringify({ id: `gid://shopify/Product/${id}`, title: `P${id}` });
const variant = (id: number, parent = 1) =>
  JSON.stringify({
    id: `gid://shopify/ProductVariant/${id}`,
    __parentId: `gid://shopify/Product/${parent}`,
  });

describe("F3 bounded JSONL completeness", () => {
  it("streams complete JSONL in bounded batches with 1-based ordinals", async () => {
    const seen: Array<[number, number]> = [];
    const result = await streamJsonlBatches({
      domain: "catalog",
      source: chunks(`${product(1)}\n${variant(1)}\n${product(2)}\n`),
      expectedObjectCount: "3",
      expectedRootObjectCount: "2",
      readBatchSize: 2,
      onBatch: async (batch) => {
        seen.push([batch.startLineOrdinal, batch.endLineOrdinal]);
      },
    });
    expect(result).toMatchObject({
      status: "COMPLETE",
      streamedObjectCount: "3",
      streamedRootObjectCount: "2",
      lastAppliedLineOrdinal: 3,
    });
    expect(seen).toEqual([
      [1, 2],
      [3, 3],
    ]);
  });

  it.each([null, "", " 1", "+1", "-1", "1.0", "1e1"])(
    "does not invoke apply for malformed object count %s",
    async (expectedObjectCount) => {
      const onBatch = vi.fn();
      const result = await streamJsonlBatches({
        domain: "catalog",
        source: chunks(`${product(1)}\n`),
        expectedObjectCount,
        expectedRootObjectCount: "1",
        onBatch,
      });
      expect(result).toMatchObject({
        status: "PARTIAL_FAILURE",
        failureCode: "count_token_missing_or_malformed",
      });
      expect(onBatch).not.toHaveBeenCalled();
    },
  );

  it("fails a malformed root count before transfer", async () => {
    const onBatch = vi.fn();
    const result = await streamJsonlBatches({
      domain: "catalog",
      source: chunks(`${product(1)}\n`),
      expectedObjectCount: "1",
      expectedRootObjectCount: "not-a-count",
      onBatch,
    });
    expect(result.status).toBe("PARTIAL_FAILURE");
    expect(onBatch).not.toHaveBeenCalled();
  });

  it("FX-JSONL-010 treats boundary-aligned truncation as partial failure", async () => {
    const result = await streamJsonlBatches({
      domain: "catalog",
      source: chunks(`${product(1)}\n${variant(1)}\n`),
      expectedObjectCount: "3",
      expectedRootObjectCount: "2",
      onBatch: async () => undefined,
    });
    expect(result).toMatchObject({
      status: "PARTIAL_FAILURE",
      failureCode: "object_count_mismatch",
      streamedObjectCount: "2",
    });
  });

  it("fails a root count mismatch even when object count matches", async () => {
    const result = await streamJsonlBatches({
      domain: "catalog",
      source: chunks(`${product(1)}\n${variant(1)}\n`),
      expectedObjectCount: "2",
      expectedRootObjectCount: "2",
      onBatch: async () => undefined,
    });
    expect(result).toMatchObject({
      status: "PARTIAL_FAILURE",
      failureCode: "root_object_count_mismatch",
    });
  });

  it("FX-JSONL-006 retains prior batch acknowledgement on malformed JSON", async () => {
    const result = await streamJsonlBatches({
      domain: "catalog",
      source: chunks(`${product(1)}\n{bad-json}\n`),
      expectedObjectCount: "2",
      expectedRootObjectCount: "1",
      readBatchSize: 1,
      onBatch: async () => undefined,
    });
    expect(result).toMatchObject({
      status: "PARTIAL_FAILURE",
      failureCode: "malformed_jsonl",
      lastAppliedLineOrdinal: 1,
    });
  });

  it("rejects a non-object JSON line", async () => {
    const result = await streamJsonlBatches({
      domain: "catalog",
      source: chunks('"scalar"\n'),
      expectedObjectCount: "1",
      expectedRootObjectCount: "0",
      onBatch: async () => undefined,
    });
    expect(result).toMatchObject({
      status: "PARTIAL_FAILURE",
      failureCode: "malformed_jsonl",
    });
  });

  it("fails closed on an unknown GID prefix", async () => {
    const result = await streamJsonlBatches({
      domain: "catalog",
      source: chunks('{"id":"gid://shopify/Unknown/1"}\n'),
      expectedObjectCount: "1",
      expectedRootObjectCount: "0",
      onBatch: async () => undefined,
    });
    expect(result).toMatchObject({
      status: "PARTIAL_FAILURE",
      failureCode: "unknown_jsonl_identity",
    });
  });

  it("classifies an interrupted async transfer as partial failure", async () => {
    async function* interrupted() {
      yield `${product(1)}\n`;
      throw new Error("socket reset");
    }
    const result = await streamJsonlBatches({
      domain: "catalog",
      source: interrupted(),
      expectedObjectCount: "2",
      expectedRootObjectCount: "2",
      onBatch: async () => undefined,
    });
    expect(result).toMatchObject({
      status: "PARTIAL_FAILURE",
      failureCode: "stream_aborted",
    });
  });

  it("honors an AbortSignal without a completeness claim", async () => {
    const controller = new AbortController();
    controller.abort();
    const result = await streamJsonlBatches({
      domain: "catalog",
      source: chunks(`${product(1)}\n`),
      expectedObjectCount: "1",
      expectedRootObjectCount: "1",
      signal: controller.signal,
      onBatch: async () => undefined,
    });
    expect(result).toMatchObject({
      status: "PARTIAL_FAILURE",
      failureCode: "stream_aborted",
    });
  });

  it("records a failed apply boundary without advancing it", async () => {
    const result = await streamJsonlBatches({
      domain: "catalog",
      source: chunks(`${product(1)}\n${product(2)}\n`),
      expectedObjectCount: "2",
      expectedRootObjectCount: "2",
      readBatchSize: 1,
      onBatch: async (batch) => {
        if (batch.startLineOrdinal === 2) throw new Error("commit failed");
      },
    });
    expect(result).toMatchObject({
      status: "PARTIAL_FAILURE",
      failureCode: "batch_apply_failed",
      lastAppliedLineOrdinal: 1,
    });
  });

  it("handles records split across transport chunks", async () => {
    const line = `${product(1)}\n`;
    const result = await streamJsonlBatches({
      domain: "catalog",
      source: chunks(line.slice(0, 7), line.slice(7)),
      expectedObjectCount: "1",
      expectedRootObjectCount: "1",
      onBatch: async () => undefined,
    });
    expect(result.status).toBe("COMPLETE");
  });

  it("accepts CRLF without changing counts", async () => {
    const result = await streamJsonlBatches({
      domain: "catalog",
      source: chunks(`${product(1)}\r\n`),
      expectedObjectCount: "1",
      expectedRootObjectCount: "1",
      onBatch: async () => undefined,
    });
    expect(result.status).toBe("COMPLETE");
  });

  it("accepts an empty proven stream", async () => {
    const result = await streamJsonlBatches({
      domain: "catalog",
      source: chunks(""),
      expectedObjectCount: "0",
      expectedRootObjectCount: "0",
      onBatch: async () => undefined,
    });
    expect(result).toMatchObject({
      status: "COMPLETE",
      lastParsedLineOrdinal: 0,
      lastAppliedLineOrdinal: 0,
    });
  });

  it("counts duplicate replay lines rather than deduplicating completeness", async () => {
    const result = await streamJsonlBatches({
      domain: "catalog",
      source: chunks(`${product(1)}\n${product(1)}\n`),
      expectedObjectCount: "2",
      expectedRootObjectCount: "2",
      onBatch: async () => undefined,
    });
    expect(result).toMatchObject({
      status: "COMPLETE",
      streamedObjectCount: "2",
    });
  });

  it("bounds a pathological unterminated line", async () => {
    const result = await streamJsonlBatches({
      domain: "catalog",
      source: chunks("x".repeat(40)),
      expectedObjectCount: "1",
      expectedRootObjectCount: "0",
      maxLineBytes: 8,
      onBatch: async () => undefined,
    });
    expect(result).toMatchObject({
      status: "PARTIAL_FAILURE",
      failureCode: "stream_truncated",
    });
  });

  it("uses InventoryItem roots for the inventory-level domain", async () => {
    const result = await streamJsonlBatches({
      domain: "inventory_levels",
      source: chunks(
        '{"id":"gid://shopify/InventoryItem/1"}\n' +
          '{"id":"gid://shopify/InventoryLevel/1"}\n',
      ),
      expectedObjectCount: "2",
      expectedRootObjectCount: "1",
      onBatch: async () => undefined,
    });
    expect(result.status).toBe("COMPLETE");
  });

  it("FX-JSONL-005 streams 100k lines within the 256MB bounded-memory envelope", async () => {
    async function* largeFixture() {
      for (let start = 1; start <= 100_000; start += 1_000) {
        yield `${Array.from({ length: 1_000 }, (_, offset) =>
          product(start + offset),
        ).join("\n")}\n`;
      }
    }
    const before = process.memoryUsage().heapUsed;
    let maxBatch = 0;
    const result = await streamJsonlBatches({
      domain: "catalog",
      source: largeFixture(),
      expectedObjectCount: "100000",
      expectedRootObjectCount: "100000",
      readBatchSize: 500,
      onBatch: async (batch) => {
        maxBatch = Math.max(maxBatch, batch.lines.length);
      },
    });
    const heapGrowth = Math.max(0, process.memoryUsage().heapUsed - before);
    expect(result.status).toBe("COMPLETE");
    expect(maxBatch).toBeLessThanOrEqual(500);
    expect(heapGrowth).toBeLessThan(256 * 1024 * 1024);
  }, 30_000);

  describe("reading on from a saved point", () => {
    // Multi-byte titles: an offset in characters would land inside a line.
    const item = (id: number) =>
      JSON.stringify({ id: `gid://shopify/InventoryItem/${id}`, note: "Größe ✓" });
    const catalog = [
      product(1),
      variant(1, 1),
      JSON.stringify({ id: "gid://shopify/Product/2", title: "Crème brûlée ✓" }),
      variant(2, 2),
      variant(3, 2),
      product(3),
    ];

    async function readInTwo(input: {
      domain: "catalog" | "inventory_levels";
      lines: string[];
      roots: string;
      readBatchSize: number;
    }) {
      const bytes = Buffer.from(`${input.lines.join("\n")}\n`);
      let point: JsonlResumePoint | undefined;
      const common = {
        domain: input.domain,
        expectedObjectCount: String(input.lines.length),
        expectedRootObjectCount: input.roots,
        readBatchSize: input.readBatchSize,
      };
      const first = await streamJsonlBatches({
        ...common,
        // Cut into odd chunks, so lines and characters are split between them.
        source: chunks(
          ...Array.from({ length: Math.ceil(bytes.length / 7) }, (_, index) =>
            bytes.subarray(index * 7, index * 7 + 7),
          ),
        ),
        shouldPause: () => true,
        onBatch: async (_batch, resumePoint) => {
          point = resumePoint;
        },
      });
      const second: Array<{ ordinal: number; id: unknown }> = [];
      const rest = await streamJsonlBatches({
        ...common,
        source: chunks(bytes.subarray(point!.byteOffset)),
        resumeFrom: point,
        onBatch: async (batch) => {
          for (const line of batch.lines) {
            second.push({ ordinal: line.ordinal, id: line.value.id });
          }
        },
      });
      return { first, point, second, rest };
    }

    it("picks a catalog up again at the product it stopped in", async () => {
      const { first, point, second, rest } = await readInTwo({
        domain: "catalog",
        lines: catalog,
        roots: "3",
        readBatchSize: 4,
      });

      expect(first).toMatchObject({
        status: "PAUSED",
        lastAppliedLineOrdinal: 4,
      });
      // Line 3 is the product whose variants were cut in two.
      expect(point).toMatchObject({ lines: 2, roots: 1 });
      expect(second).toEqual([
        { ordinal: 3, id: "gid://shopify/Product/2" },
        { ordinal: 4, id: "gid://shopify/ProductVariant/2" },
        { ordinal: 5, id: "gid://shopify/ProductVariant/3" },
        { ordinal: 6, id: "gid://shopify/Product/3" },
      ]);
      expect(rest).toMatchObject({
        status: "COMPLETE",
        streamedObjectCount: "6",
        streamedRootObjectCount: "3",
      });
    });

    it("picks stock levels up again at the very next line", async () => {
      const { point, second, rest } = await readInTwo({
        domain: "inventory_levels",
        lines: [item(1), item(2), item(3)],
        roots: "3",
        readBatchSize: 2,
      });

      expect(point).toMatchObject({ lines: 2, roots: 2 });
      expect(second).toEqual([
        { ordinal: 3, id: "gid://shopify/InventoryItem/3" },
      ]);
      expect(rest).toMatchObject({
        status: "COMPLETE",
        streamedObjectCount: "3",
      });
    });

    it("still refuses a file that is short, wherever it was picked up", async () => {
      const result = await streamJsonlBatches({
        domain: "catalog",
        source: chunks(`${product(3)}\n`),
        resumeFrom: { byteOffset: 1_000, lines: 2, roots: 2 },
        expectedObjectCount: "4",
        expectedRootObjectCount: "4",
        onBatch: async () => undefined,
      });
      expect(result).toMatchObject({
        status: "PARTIAL_FAILURE",
        failureCode: "object_count_mismatch",
        streamedObjectCount: "3",
      });
    });

    it("finishes the last lines instead of pausing on them", async () => {
      const result = await streamJsonlBatches({
        domain: "catalog",
        source: chunks(`${product(1)}\n`),
        expectedObjectCount: "1",
        expectedRootObjectCount: "1",
        shouldPause: () => true,
        onBatch: async () => undefined,
      });
      expect(result.status).toBe("COMPLETE");
    });
  });
});
