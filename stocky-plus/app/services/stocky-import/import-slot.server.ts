/**
 * One Stocky export at a time on this server. A 25 MB export is held in
 * memory several times while its request runs (the tenant guard's read and
 * field scan, the page's form, the unpacked files), so uploads running side
 * by side could exhaust a small instance (S307-2). A second upload while one
 * runs is refused at once rather than queued, so it holds no memory either.
 *
 * So that one shop cannot keep the others out (S251-5), the upload must
 * arrive within UPLOAD_DEADLINE_MS of taking the slot, and a shop whose
 * upload ran out of time waits AFTER_TIMEOUT_WAIT_MS before it may take the
 * slot again.
 */
import { readBoundedBytes } from "../../lib/http/bounded-request.server";

export const UPLOAD_DEADLINE_MS = 90_000;
export const AFTER_TIMEOUT_WAIT_MS = 5 * 60_000;

let running = false;
/** Shop domain to the time its wait after a timed-out upload ends. */
const waitUntil = new Map<string, number>();

export type SlotResult<T> = { ok: true; value: T } | { ok: false; reason: "busy" | "wait" };

/**
 * Runs `work` for `shop` unless an import is already running here ("busy")
 * or the shop is waiting after a timed-out upload ("wait").
 */
export async function withStockyImportSlot<T>(
  shop: string,
  work: () => Promise<T>,
  now: () => number = Date.now,
): Promise<SlotResult<T>> {
  for (const [waiting, until] of waitUntil) {
    if (until <= now()) waitUntil.delete(waiting);
  }
  if (waitUntil.has(shop)) return { ok: false, reason: "wait" };
  if (running) return { ok: false, reason: "busy" };
  running = true;
  try {
    return { ok: true, value: await work() };
  } finally {
    running = false;
  }
}

/** Makes `shop` wait before its next upload; call after one ran out of time. */
export function waitAfterTimeout(shop: string, now: () => number = Date.now): void {
  waitUntil.set(shop, now() + AFTER_TIMEOUT_WAIT_MS);
}

/**
 * The request body, `null` when it is larger than `maxBytes`, or "timed_out"
 * when it has not all arrived within UPLOAD_DEADLINE_MS. The rest of a slow
 * body is left unread rather than cancelled (see readBoundedBytes).
 */
export async function readUploadInTime(
  request: Request,
  maxBytes: number,
): Promise<Uint8Array<ArrayBuffer> | null | "timed_out"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<"timed_out">((resolve) => {
    timer = setTimeout(() => resolve("timed_out"), UPLOAD_DEADLINE_MS);
  });
  try {
    return await Promise.race([readBoundedBytes(request, maxBytes), deadline]);
  } finally {
    clearTimeout(timer);
  }
}
