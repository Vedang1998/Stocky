import {
  dispatchPendingJobs,
  type DispatchPendingJobsResult,
} from "../../sync/dispatcher.server";

export const DEFAULT_DISPATCHER_INTERVAL_MS = 5_000;
/** Pause between passes while there is work, so the workers never run dry. */
export const BUSY_DISPATCHER_INTERVAL_MS = 100;

/**
 * Moves waiting jobs from the database to the queue. The database is the source
 * of truth: Redis only delivers. A pass that found work, found the queue full
 * or held a shop's webhooks back is followed by the next one shortly; otherwise
 * the loop rests for STOCKY_DISPATCHER_INTERVAL_MS (0 = off).
 */
export function startDispatcherLoop(
  env: NodeJS.ProcessEnv = process.env,
  dispatch: () => Promise<
    Pick<
      DispatchPendingJobsResult,
      "enqueued" | "webhookQueueFull" | "webhooksHeldBack"
    >
  > = dispatchPendingJobs,
): void {
  const restMs = Number(
    env.STOCKY_DISPATCHER_INTERVAL_MS ?? DEFAULT_DISPATCHER_INTERVAL_MS,
  );
  if (!(restMs > 0)) return;

  const pass = async () => {
    let busy = false;
    try {
      const { enqueued, webhookQueueFull, webhooksHeldBack } = await dispatch();
      busy = enqueued > 0 || webhookQueueFull || webhooksHeldBack;
    } catch (error) {
      console.warn("dispatcher loop error:", error);
    }
    setTimeout(
      pass,
      busy ? Math.min(BUSY_DISPATCHER_INTERVAL_MS, restMs) : restMs,
    );
  };
  setTimeout(pass, restMs);
  console.log(`Dispatcher loop every ${restMs}ms, sooner while there is work`);
}
