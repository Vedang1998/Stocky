import {
  DEFAULT_HEARTBEAT_RENEW_MS,
  renewAttemptHeartbeat,
} from "../../sync/lifecycle.server";

/** Why the work of an attempt that is no longer this worker's was stopped. */
export class AttemptLeaseLostError extends Error {
  constructor(attemptId: string) {
    super(`Attempt ${attemptId} was closed or given to another worker`);
    this.name = "AttemptLeaseLostError";
  }
}

export type AttemptLease = {
  /** Aborted once the attempt is no longer this worker's. */
  signal: AbortSignal;
  release: () => void;
};

/**
 * Keeps a claimed attempt's lease alive while its work runs, so recovery takes
 * a job over only from a worker that has died. A renewal that fails is tried
 * again at the next beat; the lease outlasts two missed ones. One that finds
 * the attempt closed aborts `signal`, so a worker that was cut off for longer
 * than its lease stops instead of working beside the one that took over.
 */
export function keepAttemptLease(
  attempt: { attemptId: string; shopId: string; workerId: string },
  renew: typeof renewAttemptHeartbeat = renewAttemptHeartbeat,
): AttemptLease {
  const lost = new AbortController();
  const timer = setInterval(() => {
    void renew(attempt).then(
      (renewed) => {
        if (renewed) return;
        release();
        lost.abort(new AttemptLeaseLostError(attempt.attemptId));
      },
      (error) => {
        console.warn(
          `Lease renewal failed for attempt ${attempt.attemptId}:`,
          error instanceof Error ? error.message : error,
        );
      },
    );
  }, DEFAULT_HEARTBEAT_RENEW_MS);
  const release = () => clearInterval(timer);
  return { signal: lost.signal, release };
}
