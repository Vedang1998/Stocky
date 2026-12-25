import {
  checkUnfinishedStockChanges,
  type ShopUnfinishedStockChanges,
  type UnfinishedStockChangesResult,
} from "../../services/unfinished-stock-changes.server";

export const DEFAULT_UNFINISHED_STOCK_CHECK_INTERVAL_MS = 10 * 60_000;

/** A change that is still there is logged again after this long. */
export const REPEAT_AFTER_MS = 24 * 60 * 60_000;

/** Changes named in one log line; the rest are counted. */
const MAX_NAMED_CHANGES = 10;

export function resolveUnfinishedStockCheckIntervalMs(
  env: NodeJS.ProcessEnv = process.env,
): number {
  const raw = env.STOCKY_UNFINISHED_STOCK_CHECK_INTERVAL_MS?.trim();
  if (!raw) return DEFAULT_UNFINISHED_STOCK_CHECK_INTERVAL_MS;
  const value = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(value)) {
    throw new Error(
      "STOCKY_UNFINISHED_STOCK_CHECK_INTERVAL_MS must be a whole number of milliseconds",
    );
  }
  return value;
}

function describe({
  myshopifyDomain,
  changes,
}: ShopUnfinishedStockChanges): string {
  const named = changes
    .slice(0, MAX_NAMED_CHANGES)
    .map(
      (change) =>
        `${change.document} ${change.documentId} ${change.state} since ${change.lastActivityAt.toISOString()}`,
    );
  const more = changes.length - named.length;
  if (more > 0) named.push(`and ${more} more`);
  return `Unfinished stock changes at ${myshopifyDomain}: ${changes.length} left for over 15 minutes: ${named.join("; ")}`;
}

/**
 * Logs one line per shop when a change is found that was not logged before,
 * and again a day later while anything is left, so the log shows what is new
 * without repeating it on every pass.
 */
export function createUnfinishedStockReporter(): (
  shops: readonly ShopUnfinishedStockChanges[],
  now: number,
) => void {
  let logged = new Map<string, { documentIds: Set<string>; at: number }>();
  return (shops, now) => {
    const next: typeof logged = new Map();
    for (const shop of shops) {
      const last = logged.get(shop.shopId);
      const due =
        !last ||
        now - last.at >= REPEAT_AFTER_MS ||
        shop.changes.some((change) => !last.documentIds.has(change.documentId));
      if (due) console.warn(describe(shop));
      next.set(shop.shopId, {
        documentIds: new Set(shop.changes.map((change) => change.documentId)),
        at: due ? now : last.at,
      });
    }
    logged = next;
  };
}

/**
 * A stock change that stops half-way waits for a person: it is finished on the
 * page of its receipt, count, transfer or adjustment, and nothing resends it
 * by itself. This loop tells support that one was left. It changes nothing.
 */
export function startUnfinishedStockCheckLoop(
  env: NodeJS.ProcessEnv = process.env,
  check: () => Promise<UnfinishedStockChangesResult> = () =>
    checkUnfinishedStockChanges(),
): NodeJS.Timeout | null {
  const intervalMs = resolveUnfinishedStockCheckIntervalMs(env);
  if (intervalMs === 0) {
    console.warn(
      "Unfinished stock change check is off (STOCKY_UNFINISHED_STOCK_CHECK_INTERVAL_MS=0): stock changes left half-way are not reported",
    );
    return null;
  }

  const report = createUnfinishedStockReporter();
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    void check()
      .then((result) => report(result.shops, Date.now()))
      .catch((error) => {
        console.error(
          "Unfinished stock change check failed:",
          error instanceof Error ? error.message : error,
        );
      })
      .finally(() => {
        running = false;
      });
  }, intervalMs);
  console.log(`Unfinished stock changes checked every ${intervalMs}ms`);
  return timer;
}
