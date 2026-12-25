/**
 * Keeps the figures of a slow report for a few minutes, so that the next page,
 * another sort order, a search or the CSV of a very large shop's report does
 * not work everything out again. Quick reports are never kept: a shop of
 * normal size always sees its figures as they are now.
 *
 * Results live in this process only and never leave their shop: the shop is
 * part of every key, and callers take it from the authenticated tenant. While
 * a report is being worked out, the same request waits for that run instead of
 * starting a second one next to it.
 */
import type { ReportData } from "./types";

export const KEEP_MINUTES = 5;
/** A report that took less than this is worked out again every time. */
const SLOW_MS = 1_000;
/**
 * Held for all reports and shops together, to bound the memory. At the Pro
 * plan's limits a kept report takes 100 MB or so, the largest about 200 MB.
 */
const MAX_KEPT_ROWS = 800_000;
const MAX_KEPT_RESULTS = 6;

export type ComputedReport<Row> = {
  data: ReportData<Row>;
  computedAt: Date;
};

type Kept = { rows: number; drop: () => void };

/** What every report keeps, oldest first. */
const allKept = new Set<Kept>();

/** Makes room for `rows` more by dropping the oldest results; false if they never fit. */
function makeRoom(rows: number): boolean {
  if (rows > MAX_KEPT_ROWS) return false;
  let total = rows;
  for (const entry of allKept) total += entry.rows;
  for (const entry of allKept) {
    if (total <= MAX_KEPT_ROWS && allKept.size < MAX_KEPT_RESULTS) break;
    total -= entry.rows;
    entry.drop();
  }
  return true;
}

/** The kept results of one report. */
export class KeptResults<Row> {
  private readonly results = new Map<string, ComputedReport<Row>>();
  private readonly running = new Map<string, Promise<ComputedReport<Row>>>();

  /**
   * The figures for `basis`, which is everything they depend on: the range and
   * options, the shop's settings and its day. Kept ones when there are any,
   * otherwise `compute`'s; `reused` says they are from an earlier request.
   */
  async computeOrReuse(
    shopId: string,
    basis: unknown,
    compute: () => Promise<ReportData<Row>>,
  ): Promise<ComputedReport<Row> & { reused: boolean }> {
    const key = JSON.stringify([shopId, basis]);
    const earlier = this.results.get(key);
    if (earlier) return { ...earlier, reused: true };

    let run = this.running.get(key);
    if (!run) {
      run = this.compute(key, compute).finally(() => this.running.delete(key));
      this.running.set(key, run);
    }
    return { ...(await run), reused: false };
  }

  private async compute(
    key: string,
    compute: () => Promise<ReportData<Row>>,
  ): Promise<ComputedReport<Row>> {
    const started = performance.now();
    const result = { data: await compute(), computedAt: new Date() };
    if (performance.now() - started >= SLOW_MS) this.keep(key, result);
    return result;
  }

  private keep(key: string, result: ComputedReport<Row>): void {
    const rows = result.data.rows.length;
    if (!makeRoom(rows)) return;
    const entry: Kept = {
      rows,
      drop: () => {
        clearTimeout(expiry);
        this.results.delete(key);
        allKept.delete(entry);
      },
    };
    const expiry = setTimeout(entry.drop, KEEP_MINUTES * 60_000);
    // A result waiting to expire must not hold up a server that is stopping.
    expiry.unref();
    this.results.set(key, result);
    allKept.add(entry);
  }
}
