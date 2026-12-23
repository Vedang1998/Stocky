import {
  DEFAULT_HEARTBEAT_RENEW_MS,
  renewAttemptHeartbeat,
} from "../../sync/lifecycle.server";

/**
 * Keeps a claimed attempt's lease alive while its work runs, so recovery takes
 * a job over only from a worker that has died. Returns the function that stops
 * it. A renewal that fails is tried again at the next beat; the lease outlasts
 * two missed ones.
 */
export function keepAttemptLease(
  attempt: { attemptId: string; shopId: string; workerId: string },
  renew: typeof renewAttemptHeartbeat = renewAttemptHeartbeat,
): () => void {
  const timer = setInterval(() => {
    void renew(attempt).catch((error) => {
      console.warn(
        `Lease renewal failed for attempt ${attempt.attemptId}:`,
        error instanceof Error ? error.message : error,
      );
    });
  }, DEFAULT_HEARTBEAT_RENEW_MS);
  return () => clearInterval(timer);
}
