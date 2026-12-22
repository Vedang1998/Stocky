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
import { getMigrationClient } from "../tenant-enforcement/connection";
import { readAppSessions } from "./drain";
import { releaseExitCode } from "./main";
import type { ReleaseStep } from "./release";

function spawnStep(
  step: ReleaseStep,
  env: NodeJS.ProcessEnv,
): Promise<number | null> {
  const [file, ...args] = step.command;
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { env, stdio: "inherit" });
    child.on("error", reject);
    child.on("close", resolve);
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

releaseExitCode({
  env: process.env,
  spawnStep,
  readAppSessions: connectedAppSessions,
  log: (event) => console.log(JSON.stringify(event)),
})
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
