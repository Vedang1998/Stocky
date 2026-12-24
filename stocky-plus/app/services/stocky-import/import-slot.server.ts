/**
 * One Stocky export at a time on this server. A 25 MB export is held in
 * memory several times while its request runs (the tenant guard's read and
 * field scan, the page's form, the unpacked files), so uploads running side
 * by side could exhaust a small instance (S307-2). A second upload while one
 * runs is refused at once rather than queued, so it holds no memory either.
 *
 * So that one shop cannot keep the others out (S251-5), the upload must
 * arrive within UPLOAD_DEADLINE_MS of taking the slot, and after every turn
 * the shop waits twice as long as it held the slot (reading, unpacking and
 * saving included) before it may take it again: one shop alone holds the
 * slot at most a third of the time. A shop whose upload ran out of time
 * waits AFTER_TIMEOUT_WAIT_MS instead, if that is longer.
 */
import { readBoundedBytes } from "../../lib/http/bounded-request.server";

export const UPLOAD_DEADLINE_MS = 90_000;
export const AFTER_TIMEOUT_WAIT_MS = 5 * 60_000;
/** How many times the slot's hold time a shop waits before its next turn. */
export const WAIT_PER_HELD = 2;

/** The shop whose upload is being worked on. */
let running: string | null = null;
/** Shop domain to the time its wait before the next turn ends. */
const waitUntil = new Map<string, number>();

export type SlotResult<T> =
  | { ok: true; value: T; waitMs: number }
  | { ok: false; reason: "busy" | "own" }
  | { ok: false; reason: "wait"; waitMs: number };

/** Keeps `shop` waiting until at least `until`; returns when its wait ends. */
function holdBack(shop: string, until: number): number {
  const ends = Math.max(waitUntil.get(shop) ?? 0, until);
  waitUntil.set(shop, ends);
  return ends;
}

/**
 * Runs `work` for `shop` unless another shop's upload is being worked on here
 * ("busy"), an earlier one of its own is ("own"),
 * or the shop is still waiting after its last turn ("wait"). `waitMs` is how
 * long the shop waits before its next turn.
 */
export async function withStockyImportSlot<T>(
  shop: string,
  work: () => Promise<T>,
  now: () => number = Date.now,
): Promise<SlotResult<T>> {
  for (const [waiting, until] of waitUntil) {
    if (until <= now()) waitUntil.delete(waiting);
  }
  const until = waitUntil.get(shop);
  if (until !== undefined) return { ok: false, reason: "wait", waitMs: until - now() };
  if (running !== null) return { ok: false, reason: running === shop ? "own" : "busy" };
  running = shop;
  const started = now();
  let value: T;
  let waitMs: number;
  try {
    value = await work();
  } finally {
    running = null;
    const ended = now();
    waitMs = holdBack(shop, ended + WAIT_PER_HELD * (ended - started)) - ended;
  }
  return { ok: true, value, waitMs };
}

/** Makes `shop` wait at least AFTER_TIMEOUT_WAIT_MS; call after its upload ran out of time. */
export function waitAfterTimeout(shop: string, now: () => number = Date.now): void {
  holdBack(shop, now() + AFTER_TIMEOUT_WAIT_MS);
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
