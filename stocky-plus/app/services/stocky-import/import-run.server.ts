/**
 * What became of a shop's import from Stocky, for the page that started it
 * and for one opened later.
 *
 * A proxy in front of the app gives up on a request without an answer after
 * about two minutes, and a large export takes longer. So an import that is
 * not done HOLD_ANSWER_MS after it began is answered "running" while its work
 * goes on, and the page asks for the outcome.
 *
 * Whether an import is running is known only to the process that runs it: it
 * ends with that process, so a restart can never leave one "running". What an
 * import began and how far it came is in the purchasing history, which
 * outlives a restart.
 */
import type { PurchasingActor } from "../purchasing/actor.server";
import { listPurchasingEvents, recordPurchasingEvent } from "../purchasing/events.server";
import type { TenantDb } from "../../tenant/tenant-db.server";
import type { StockyPurchaseOrderCounts } from "./stocky-purchase-orders.server";

/** The upload may take 90 s before this, so both together stay under two minutes. */
export const HOLD_ANSWER_MS = 20_000;

/** How long an outcome waits for its page; the history says how it ended after that. */
const KEEP_OUTCOME_MS = 60 * 60_000;

type Run = { id: string; outcome: unknown; ended: boolean; waitUntil: number };

/** Shop domain to its latest import on this server. */
const runs = new Map<string, Run>();

/** Marks the shop's import as running; the id tells it from the shop's next one. */
export function beginRun(shop: string): string {
  for (const [other, run] of runs) {
    if (run.ended && run.waitUntil + KEEP_OUTCOME_MS < Date.now()) runs.delete(other);
  }
  const id = crypto.randomUUID();
  runs.set(shop, { id, outcome: null, ended: false, waitUntil: 0 });
  return id;
}

/** Keeps the outcome of the shop's import for the page that asks for it. */
export function endRun<T extends { waitMs: number }>(shop: string, id: string, outcome: T): void {
  if (runs.get(shop)?.id !== id) return;
  runs.set(shop, { id, outcome, ended: true, waitUntil: Date.now() + outcome.waitMs });
}

/** The shop's latest import on this server; `outcome` is null while it runs. */
export function latestRun<T extends { waitMs: number }>(
  shop: string,
): { id: string; outcome: T | null } | null {
  const run = runs.get(shop);
  if (!run) return null;
  if (!run.ended) return { id: run.id, outcome: null };
  const waitMs = Math.max(0, run.waitUntil - Date.now());
  return { id: run.id, outcome: { ...(run.outcome as T), waitMs } };
}

const SUBJECT = { subjectType: "SETTINGS", subjectId: "stocky_import" } as const;
const STARTED = "stocky_import.started";
const PART_ADDED = "stocky_import.part_added";
const FINISHED = "stocky_import.finished";

/** How the shop's last import stands, whichever server ran it. */
export type LastImport = {
  at: Date;
  finished: boolean;
  /** The purchase orders, when all but the last of them are in. */
  orders: { done: number; left: number; next: string | null } | null;
};

export async function recordImportStarted(db: TenantDb, actor: PurchasingActor): Promise<void> {
  await recordPurchasingEvent(db, { ...SUBJECT, action: STARTED, actor });
}

/** Records that a part is in: the whole import, unless purchase orders are left. */
export async function recordPartAdded(
  db: TenantDb,
  actor: PurchasingActor,
  orders: Pick<StockyPurchaseOrderCounts, "added" | "alreadyImported" | "left" | "next">,
): Promise<void> {
  await recordPurchasingEvent(db, {
    ...SUBJECT,
    action: orders.left > 0 ? PART_ADDED : FINISHED,
    actor,
    details: {
      done: orders.alreadyImported + orders.added,
      left: orders.left,
      next: orders.next,
    },
  });
}

/** Null when the shop never imported from Stocky. */
export async function readLastImport(db: TenantDb): Promise<LastImport | null> {
  const [latest] = await listPurchasingEvents(db, SUBJECT, 1);
  if (!latest) return null;
  return {
    at: latest.createdAt,
    finished: latest.action === FINISHED,
    orders: latest.action === PART_ADDED ? (latest.details as LastImport["orders"]) : null,
  };
}
