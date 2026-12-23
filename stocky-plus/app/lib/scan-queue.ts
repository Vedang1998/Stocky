/**
 * Codes a scanner has sent that the page has not yet handed to the server.
 * First in, first out; each one is taken exactly once, so nothing typed while
 * an earlier code is being saved is lost or sent twice.
 */
export function createScanQueue<T>() {
  const waiting: T[] = [];
  return {
    push(item: T) {
      waiting.push(item);
    },
    take(): T | undefined {
      return waiting.shift();
    },
    get size() {
      return waiting.length;
    },
  };
}

export type ScanResult = {
  /** The code as scanned or typed. */
  code: string;
  ok: boolean;
  /** What the server said: what was counted, or why it was refused. */
  text: string;
};

/** Refusals shown at once; older ones are dropped, the count line is kept. */
export const MAX_SHOWN_REFUSALS = 5;

/**
 * Fold one scan's answer into what the page shows: refusals stay until the
 * merchant clears them, so a refusal is never covered by the scans after it,
 * and the latest success replaces the previous one.
 */
export function addScanResult(
  shown: { refused: ScanResult[]; last: ScanResult | null },
  result: ScanResult,
): { refused: ScanResult[]; last: ScanResult | null } {
  if (result.ok) return { refused: shown.refused, last: result };
  return {
    refused: [...shown.refused, result].slice(-MAX_SHOWN_REFUSALS),
    last: shown.last,
  };
}

/** A scanned code that has not been answered yet, kept across a page reload. */
export type UnfinishedScan = {
  id: number;
  code: string;
  quantity: string;
  /** True once it was posted: whether it was counted is then unknown. */
  sent: boolean;
};

type ScanStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

/** One list per shop and per page, so two counts or two shops never mix. */
export const scanStoreKey = (pathname: string, shop: string | null) =>
  `propo-scan-queue:${shop ?? ""}:${pathname}`;

export function readUnfinished(
  storage: ScanStorage,
  key: string,
): UnfinishedScan[] {
  try {
    const parsed: unknown = JSON.parse(storage.getItem(key) ?? "[]");
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (entry): entry is UnfinishedScan =>
        typeof entry?.code === "string" &&
        typeof entry?.quantity === "string" &&
        typeof entry?.sent === "boolean",
    );
  } catch {
    return [];
  }
}

export function writeUnfinished(
  storage: ScanStorage,
  key: string,
  scans: UnfinishedScan[],
): void {
  try {
    if (scans.length === 0) storage.removeItem(key);
    else storage.setItem(key, JSON.stringify(scans));
  } catch {
    // Storage can be full or blocked; the queue still works without it.
  }
}
