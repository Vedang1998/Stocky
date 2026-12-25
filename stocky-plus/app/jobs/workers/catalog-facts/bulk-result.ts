import type { JsonlResumePoint } from "../../../lib/catalog-facts/ingest/types";

export type BulkResultRead =
  | {
      ok: true;
      source: AsyncIterable<Uint8Array>;
      /** Where `source` starts, when that is not the first byte. */
      resumeFrom?: JsonlResumePoint;
    }
  | { ok: false; httpStatus: number; transient: boolean };

/**
 * Opens a bulk result, at `resumePoint` when there is one. A file host that
 * ignores the range sends the whole file, whose first bytes are then skipped.
 * Without a url there is no file, because the export found nothing.
 */
export async function fetchBulkResult(
  url: string | null,
  resumePoint: JsonlResumePoint | null,
): Promise<BulkResultRead> {
  if (!url) return { ok: true, source: noBytes() };
  const resumeFrom =
    resumePoint && resumePoint.byteOffset > 0 ? resumePoint : undefined;
  const response = await fetch(url, {
    // Without this a compressing host would count the offset in other bytes.
    headers: {
      "Accept-Encoding": "identity",
      ...(resumeFrom ? { Range: `bytes=${resumeFrom.byteOffset}-` } : {}),
    },
  });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    if (resumeFrom && response.status === 416) {
      // Nothing after the saved point: every byte has been read.
      return { ok: true, source: noBytes(), resumeFrom };
    }
    return {
      ok: false,
      httpStatus: response.status,
      transient: response.status >= 500 || response.status === 429,
    };
  }
  const body = response.body as unknown as AsyncIterable<Uint8Array>;
  return {
    ok: true,
    resumeFrom,
    source:
      resumeFrom && response.status !== 206
        ? skipBytes(body, resumeFrom.byteOffset)
        : body,
  };
}

async function* noBytes(): AsyncGenerator<Uint8Array> {}

async function* skipBytes(
  source: AsyncIterable<Uint8Array>,
  count: number,
): AsyncGenerator<Uint8Array> {
  let left = count;
  for await (const chunk of source) {
    if (left >= chunk.length) {
      left -= chunk.length;
      continue;
    }
    yield left > 0 ? chunk.subarray(left) : chunk;
    left = 0;
  }
}
