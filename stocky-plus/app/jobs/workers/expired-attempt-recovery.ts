import { recoverExpiredRunningAttempts } from "../../sync/lifecycle.server";

export const DEFAULT_EXPIRED_ATTEMPT_RECOVERY_INTERVAL_MS = 60_000;

type RecoveryResult = Awaited<ReturnType<typeof recoverExpiredRunningAttempts>>;

export function resolveExpiredAttemptRecoveryIntervalMs(
  env: NodeJS.ProcessEnv = process.env,
): number {
  const raw = env.STOCKY_EXPIRED_ATTEMPT_RECOVERY_INTERVAL_MS?.trim();
  if (!raw) return DEFAULT_EXPIRED_ATTEMPT_RECOVERY_INTERVAL_MS;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(
      "STOCKY_EXPIRED_ATTEMPT_RECOVERY_INTERVAL_MS must be a whole number of milliseconds",
    );
  }
  return value;
}

/**
 * A worker that dies in the middle of a job, in a crash or a deploy, leaves the
 * job running with nobody working on it, and no new sync can be requested while
 * it looks busy (R-196). Running attempts renew their lease (attempt-lease.ts),
 * so one whose lease has run out is abandoned: this loop hands its job back for
 * another try, or dead-letters it when none is left.
 */
export function startExpiredAttemptRecoveryLoop(
  env: NodeJS.ProcessEnv = process.env,
  recover: () => Promise<RecoveryResult> = () =>
    recoverExpiredRunningAttempts(),
): NodeJS.Timeout | null {
  const intervalMs = resolveExpiredAttemptRecoveryIntervalMs(env);
  if (intervalMs === 0) {
    console.warn(
      "Expired attempt recovery is off (STOCKY_EXPIRED_ATTEMPT_RECOVERY_INTERVAL_MS=0): jobs left by a stopped worker stay running",
    );
    return null;
  }

  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    void recover()
      .then((result) => {
        if (Object.values(result).some((count) => count > 0)) {
          console.warn(
            `Expired attempt recovery: ${result.recovered} retried, ${result.deadLettered} dead-lettered, ${result.finalized} already applied, ${result.isolatedFailures} failed`,
          );
        }
      })
      .catch((error) => {
        console.error(
          "Expired attempt recovery run failed:",
          error instanceof Error ? error.message : error,
        );
      })
      .finally(() => {
        running = false;
      });
  }, intervalMs);
  console.log(`Expired attempt recovery every ${intervalMs}ms`);
  return timer;
}
