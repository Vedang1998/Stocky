/**
 * Runs the release step for one deploy.
 *
 *   npm run release
 *
 * Needs DATABASE_MIGRATION_URL (the migration owner, a direct connection) and
 * the role passwords the provisioning steps read. Every step runs with that
 * one URL, so Prisma's migrations and the enforcement tooling cannot end up
 * acting as different roles. Stop web and worker first: the release refuses
 * to start, and refuses to reach enforcement apply, while either is still
 * connected. Exits 0 only when every step and every verifier passed.
 */
import { spawn } from "node:child_process";
import {
  getMigrationClient,
  resolveMigrationDatabaseUrl,
} from "../tenant-enforcement/connection";
import { readAppSessions, waitForStoppedApp } from "./drain";
import {
  RELEASE_STEPS,
  releaseEnvironment,
  runRelease,
  type ReleaseStep,
} from "./release";

function runStep(step: ReleaseStep, env: NodeJS.ProcessEnv): Promise<number> {
  const [file, ...args] = step.command;
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { env, stdio: "inherit" });
    child.on("error", reject);
    // A step ended by a signal has no exit code; that is a failure.
    child.on("close", (code) => resolve(code ?? 1));
  });
}

async function connectedAppSessions() {
  const client = await getMigrationClient({
    requireExplicitMigrationUrl: true,
  });
  try {
    return await readAppSessions(client);
  } finally {
    await client.end();
  }
}

async function main(): Promise<number> {
  const migrationUrl = resolveMigrationDatabaseUrl({ requireExplicit: true });
  const env = releaseEnvironment(process.env, migrationUrl);
  const outcome = await runRelease(RELEASE_STEPS, {
    runStep: (step) => runStep(step, env),
    waitForStoppedApp: () => waitForStoppedApp(connectedAppSessions),
    log: (event) => console.log(JSON.stringify(event)),
  });
  return outcome.ok ? 0 : 1;
}

main()
  .then((exitCode) => process.exit(exitCode))
  .catch((error: unknown) => {
    console.error(
      JSON.stringify({
        event: "release_failed",
        message: error instanceof Error ? error.message : String(error),
      }),
    );
    process.exit(1);
  });
