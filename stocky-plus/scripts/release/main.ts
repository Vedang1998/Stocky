/**
 * One whole release, with everything that touches the outside (child
 * processes, the database, the clock, the log) passed in. The CLI supplies
 * the real ones; the exit code it returns is what the host sees.
 */
import { resolveMigrationDatabaseUrl } from "../tenant-enforcement/connection";
import { waitForStoppedApp, type AppSessions, type DrainWait } from "./drain";
import {
  RELEASE_STEPS,
  releaseEnvironment,
  runRelease,
  type ReleaseEvent,
  type ReleaseStep,
} from "./release";

export type ReleaseProcess = {
  env: NodeJS.ProcessEnv;
  /**
   * Runs one step with the given environment and resolves with its exit
   * code, or null when a signal ended it.
   */
  spawnStep: (
    step: ReleaseStep,
    env: NodeJS.ProcessEnv,
  ) => Promise<number | null>;
  readAppSessions: () => Promise<AppSessions[]>;
  log: (event: ReleaseEvent) => void;
  wait?: Partial<DrainWait>;
};

/**
 * Resolves with 0 only when every step and every verifier passed. Throws,
 * before any step runs, when the migration owner's URL is missing: the app's
 * own DATABASE_URL is not accepted in its place.
 */
export async function releaseExitCode(release: ReleaseProcess): Promise<0 | 1> {
  const migrationUrl = resolveMigrationDatabaseUrl(
    { requireExplicit: true },
    release.env,
  );
  const env = releaseEnvironment(release.env, migrationUrl);
  const outcome = await runRelease(RELEASE_STEPS, {
    // A step ended by a signal has no exit code; that is a failure.
    runStep: async (step) => (await release.spawnStep(step, env)) ?? 1,
    waitForStoppedApp: () =>
      waitForStoppedApp(release.readAppSessions, release.wait),
    log: release.log,
  });
  return outcome.ok ? 0 : 1;
}
