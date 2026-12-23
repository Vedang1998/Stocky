import {
  compareUnsignedCountToken,
  validateUnsignedCountToken,
} from "./counts";
import { classifyJsonlGid, UnknownJsonlIdentityError } from "./gid-classifier";
import type {
  JsonlBulkDomain,
  JsonlResumePoint,
  JsonlStreamResult,
  ParsedJsonlBatch,
  ParsedJsonlLine,
} from "./types";

export type JsonlByteSource =
  AsyncIterable<Uint8Array | string> | ReadableStream<Uint8Array>;

type StreamOptions = {
  domain: JsonlBulkDomain;
  source: JsonlByteSource;
  expectedObjectCount: string | null;
  expectedRootObjectCount: string | null;
  readBatchSize?: number;
  maxLineBytes?: number;
  signal?: AbortSignal;
  /** `source` starts at this point of the export instead of its first byte. */
  resumeFrom?: JsonlResumePoint;
  /** Asked after every full batch; the last lines are always finished. */
  shouldPause?: () => boolean;
  onBatch: (
    batch: ParsedJsonlBatch,
    /** Reading from here covers everything after this batch. */
    resumePoint: JsonlResumePoint,
  ) => Promise<void>;
};

const NEWLINE = 0x0a;

async function* chunksOf(
  source: JsonlByteSource,
): AsyncGenerator<Uint8Array | string> {
  if (Symbol.asyncIterator in Object(source)) {
    yield* source as AsyncIterable<Uint8Array | string>;
    return;
  }
  const reader = (source as ReadableStream<Uint8Array>).getReader();
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) return;
      yield next.value;
    }
  } finally {
    reader.releaseLock();
  }
}

function partial(
  failureCode: Exclude<
    JsonlStreamResult,
    { status: "COMPLETE" | "PAUSED" }
  >["failureCode"],
  failureSummary: string,
  counts: {
    objects: bigint;
    roots: bigint;
    parsed: number;
    applied: number;
  },
): JsonlStreamResult {
  return {
    status: "PARTIAL_FAILURE",
    failureCode,
    failureSummary,
    streamedObjectCount: counts.objects.toString(),
    streamedRootObjectCount: counts.roots.toString(),
    lastParsedLineOrdinal: counts.parsed,
    lastAppliedLineOrdinal: counts.applied,
  };
}

export async function streamJsonlBatches(
  options: StreamOptions,
): Promise<JsonlStreamResult> {
  const objectToken = validateUnsignedCountToken(options.expectedObjectCount);
  const rootToken = validateUnsignedCountToken(options.expectedRootObjectCount);
  const start = options.resumeFrom ?? { byteOffset: 0, lines: 0, roots: 0 };
  const counts = {
    objects: BigInt(start.lines),
    roots: BigInt(start.roots),
    parsed: start.lines,
    applied: start.lines,
  };
  if (!objectToken.ok || !rootToken.ok) {
    return partial(
      "count_token_missing_or_malformed",
      "Bulk objectCount/rootObjectCount must both match ^[0-9]+$",
      counts,
    );
  }

  const readBatchSize = options.readBatchSize ?? 500;
  const maxLineBytes = options.maxLineBytes ?? 4 * 1024 * 1024;
  if (!Number.isSafeInteger(readBatchSize) || readBatchSize < 1) {
    throw new Error("jsonl_read_batch_size_invalid");
  }
  if (!Number.isSafeInteger(maxLineBytes) || maxLineBytes < 1) {
    throw new Error("jsonl_max_line_bytes_invalid");
  }

  const decoder = new TextDecoder();
  let buffered: Buffer = Buffer.alloc(0);
  let batch: ParsedJsonlLine[] = [];
  /** First byte of the line now being read. */
  let lineStart = start.byteOffset;
  // A product's lines belong together, so a catalog can only be picked up again
  // at a product. Levels stand on their own.
  let resumePoint = start;

  const flush = async (): Promise<JsonlStreamResult | null> => {
    if (batch.length === 0) return null;
    const current = batch;
    batch = [];
    const parsedBatch: ParsedJsonlBatch = {
      startLineOrdinal: current[0]!.ordinal,
      endLineOrdinal: current[current.length - 1]!.ordinal,
      lines: current,
    };
    try {
      await options.onBatch(parsedBatch, resumePoint);
      counts.applied = parsedBatch.endLineOrdinal;
    } catch (error) {
      return partial(
        "batch_apply_failed",
        error instanceof Error ? error.message : String(error),
        counts,
      );
    }
    return null;
  };

  const acceptLine = async (
    rawLine: Buffer,
    nextLineStart: number,
  ): Promise<JsonlStreamResult | null> => {
    const thisLineStart = lineStart;
    lineStart = nextLineStart;
    const text = decoder.decode(rawLine);
    const line = text.endsWith("\r") ? text.slice(0, -1) : text;
    if (line.length === 0) return null;
    if (rawLine.length > maxLineBytes) {
      return partial(
        "stream_truncated",
        `JSONL line exceeded ${maxLineBytes} bytes`,
        counts,
      );
    }

    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch (error) {
      return partial(
        "malformed_jsonl",
        error instanceof Error ? error.message : String(error),
        counts,
      );
    }
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      return partial(
        "malformed_jsonl",
        "Every JSONL line must be a JSON object",
        counts,
      );
    }

    try {
      const classified = classifyJsonlGid(
        (value as Record<string, unknown>).id,
        options.domain,
      );
      if (classified.root && options.domain === "catalog") {
        resumePoint = {
          byteOffset: thisLineStart,
          lines: counts.parsed,
          roots: Number(counts.roots),
        };
      }
      counts.objects += 1n;
      if (classified.root) counts.roots += 1n;
      counts.parsed += 1;
      if (options.domain === "inventory_levels") {
        resumePoint = {
          byteOffset: nextLineStart,
          lines: counts.parsed,
          roots: Number(counts.roots),
        };
      }
      batch.push({
        ordinal: counts.parsed,
        resourceKind: classified.resourceKind,
        root: classified.root,
        value: value as Record<string, unknown>,
      });
    } catch (error) {
      if (error instanceof UnknownJsonlIdentityError) {
        return partial("unknown_jsonl_identity", error.message, counts);
      }
      throw error;
    }

    if (batch.length < readBatchSize) return null;
    const failed = await flush();
    if (failed || !options.shouldPause?.()) return failed;
    return {
      status: "PAUSED",
      streamedObjectCount: counts.objects.toString(),
      streamedRootObjectCount: counts.roots.toString(),
      lastParsedLineOrdinal: counts.parsed,
      lastAppliedLineOrdinal: counts.applied,
    };
  };

  try {
    for await (const chunk of chunksOf(options.source)) {
      if (options.signal?.aborted) {
        return partial("stream_aborted", "JSONL transfer was aborted", counts);
      }
      const bytes = Buffer.from(chunk);
      let searchFrom = buffered.length;
      buffered =
        buffered.length === 0 ? bytes : Buffer.concat([buffered, bytes]);
      if (buffered.length > maxLineBytes * 2) {
        return partial(
          "stream_truncated",
          "JSONL parser buffer exceeded the bounded line envelope",
          counts,
        );
      }
      let lineFrom = 0;
      for (;;) {
        const newline = buffered.indexOf(NEWLINE, searchFrom);
        if (newline < 0) break;
        const accepted = await acceptLine(
          buffered.subarray(lineFrom, newline),
          lineStart + (newline + 1 - lineFrom),
        );
        if (accepted) return accepted;
        lineFrom = newline + 1;
        searchFrom = lineFrom;
      }
      buffered = buffered.subarray(lineFrom);
    }
  } catch (error) {
    return partial(
      "stream_aborted",
      error instanceof Error ? error.message : String(error),
      counts,
    );
  }

  if (options.signal?.aborted) {
    return partial("stream_aborted", "JSONL transfer was aborted", counts);
  }
  if (buffered.length > 0) {
    const accepted = await acceptLine(buffered, lineStart + buffered.length);
    if (accepted) return accepted;
  }
  const flushed = await flush();
  if (flushed) return flushed;

  const objectComparison = compareUnsignedCountToken(
    objectToken.token,
    counts.objects,
  );
  if (!objectComparison.ok) {
    return partial(
      "object_count_mismatch",
      `Streamed ${objectComparison.observed} objects; BulkOperation reported ${objectComparison.expected}`,
      counts,
    );
  }
  const rootComparison = compareUnsignedCountToken(
    rootToken.token,
    counts.roots,
  );
  if (!rootComparison.ok) {
    return partial(
      "root_object_count_mismatch",
      `Streamed ${rootComparison.observed} roots; BulkOperation reported ${rootComparison.expected}`,
      counts,
    );
  }

  return {
    status: "COMPLETE",
    streamedObjectCount: counts.objects.toString(),
    streamedRootObjectCount: counts.roots.toString(),
    lastParsedLineOrdinal: counts.parsed,
    lastAppliedLineOrdinal: counts.applied,
  };
}
