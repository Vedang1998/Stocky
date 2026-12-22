/**
 * The release step: everything a deploy runs against the database before the
 * new web and worker start. One ordered list, so the steps that change the
 * database cannot drift from the order CI proves on every push.
 */
import type { AppSessions } from "./drain";

export type ReleaseStep = {
  name: string;
  command: readonly string[];
  /**
   * Refuse to run while the app's database roles hold connections. Enforcement
   * apply takes away runtime access for a second or more on every run
   * (OPEN-16), so the owner's rule is that web and worker are stopped first.
   * The first step carries the flag too, so a release against a serving
   * database stops before it has changed anything.
   */
  needsStoppedApp?: boolean;
};

const npmRun = (script: string, ...args: string[]): readonly string[] =>
  args.length === 0
    ? ["npm", "run", script]
    : ["npm", "run", script, "--", ...args];

export const RELEASE_STEPS: readonly ReleaseStep[] = [
  {
    name: "migrate",
    command: ["npx", "prisma", "migrate", "deploy"],
    needsStoppedApp: true,
  },
  {
    name: "tenant_indexes",
    command: npmRun("tenant:indexes:apply", "--apply"),
  },
  { name: "tenant_indexes_verify", command: npmRun("tenant:indexes:verify") },
  {
    name: "tenant_roles",
    command: npmRun("tenant:roles:provision", "--apply"),
  },
  {
    name: "enforcement_preflight",
    command: npmRun("tenant:enforcement:preflight"),
  },
  {
    name: "enforcement_apply",
    command: npmRun("tenant:enforcement:apply", "--apply"),
    needsStoppedApp: true,
  },
  { name: "sync_roles", command: npmRun("sync:roles:provision", "--apply") },
  // Verifiers run last so they judge the database the app is about to use,
  // including what the sync role step changed. CI runs the tenant verifiers
  // before that step.
  { name: "tenant_roles_verify", command: npmRun("tenant:roles:verify") },
  { name: "rls_verify", command: npmRun("tenant:rls:verify") },
  {
    name: "immutability_verify",
    command: npmRun("tenant:immutability:verify"),
  },
  { name: "enforcement_verify", command: npmRun("tenant:enforcement:verify") },
  { name: "enforcement_drift", command: npmRun("tenant:enforcement:drift") },
  { name: "sync_roles_verify", command: npmRun("sync:roles:verify") },
];

/**
 * The environment every step runs in: the one migration URL under each name
 * the tools read (Prisma takes DATABASE_URL, the index tool
 * TENANT_MAINTENANCE_DATABASE_URL, the rest DATABASE_MIGRATION_URL), so no
 * step can act as a different role from the others.
 */
export function releaseEnvironment(
  env: NodeJS.ProcessEnv,
  migrationUrl: string,
): NodeJS.ProcessEnv {
  return {
    ...env,
    DATABASE_URL: migrationUrl,
    DATABASE_MIGRATION_URL: migrationUrl,
    TENANT_MAINTENANCE_DATABASE_URL: migrationUrl,
  };
}

export type ReleaseEvent =
  | { event: "release_step_started"; step: string }
  | { event: "release_step_finished"; step: string; exitCode: number }
  | {
      event: "release_blocked_app_connected";
      step: string;
      connected: AppSessions[];
    }
  | { event: "release_finished"; steps: number }
  | { event: "release_failed"; step: string };

export type ReleaseDeps = {
  /** Runs one step to completion and resolves with its exit code. */
  runStep: (step: ReleaseStep) => Promise<number>;
  /** Resolves with the app sessions still connected once it gives up waiting. */
  waitForStoppedApp: () => Promise<AppSessions[]>;
  log: (event: ReleaseEvent) => void;
};

/**
 * Runs the steps in order and stops at the first one that fails or is
 * refused. Every step is safe to run again, so a failed release is repeated
 * from the top once the cause is fixed.
 */
export async function runRelease(
  steps: readonly ReleaseStep[],
  deps: ReleaseDeps,
): Promise<{ ok: true } | { ok: false; failedStep: string }> {
  for (const step of steps) {
    if (step.needsStoppedApp) {
      const connected = await deps.waitForStoppedApp();
      if (connected.length > 0) {
        deps.log({
          event: "release_blocked_app_connected",
          step: step.name,
          connected,
        });
        return { ok: false, failedStep: step.name };
      }
    }
    deps.log({ event: "release_step_started", step: step.name });
    const exitCode = await deps.runStep(step);
    deps.log({ event: "release_step_finished", step: step.name, exitCode });
    if (exitCode !== 0) {
      deps.log({ event: "release_failed", step: step.name });
      return { ok: false, failedStep: step.name };
    }
  }
  deps.log({ event: "release_finished", steps: steps.length });
  return { ok: true };
}
