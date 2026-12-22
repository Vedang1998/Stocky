/**
 * One Stocky export at a time on this server. A 25 MB export is held in
 * memory several times while its request runs (the tenant guard's read and
 * field scan, the page's form, the unpacked files), so uploads running side
 * by side could exhaust a small instance (S307-2). A second upload while one
 * runs is refused at once rather than queued, so it holds no memory either.
 */
let running = false;

/** Runs `work` unless an import is already running here; then returns null. */
export async function withStockyImportSlot<T>(work: () => Promise<T>): Promise<T | null> {
  if (running) return null;
  running = true;
  try {
    return await work();
  } finally {
    running = false;
  }
}
