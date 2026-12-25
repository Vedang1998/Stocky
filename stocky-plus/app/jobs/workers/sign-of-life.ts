import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

/** Read from outside the process: docs/operations/RAILWAY_DEPLOYMENT.md names it. */
export const SIGN_OF_LIFE_FILE = path.join(tmpdir(), "propo-worker-alive");
export const SIGN_OF_LIFE_INTERVAL_MS = 60_000;

/**
 * Notes every minute that the worker still runs. A hung worker keeps its
 * process, so the host sees nothing wrong with it; the host's health command
 * looks at the age of this file and restarts the worker when it gets old.
 *
 * It says nothing about the database or Redis on purpose: a restart does not
 * bring those back, and the worker goes on by itself when they return.
 */
export function startSignOfLife(
  file: string = SIGN_OF_LIFE_FILE,
): NodeJS.Timeout {
  const sign = () =>
    void writeFile(file, new Date().toISOString()).catch((error: unknown) => {
      console.warn(
        "The worker could not write its sign of life:",
        error instanceof Error ? error.message : error,
      );
    });
  sign();
  return setInterval(sign, SIGN_OF_LIFE_INTERVAL_MS);
}
