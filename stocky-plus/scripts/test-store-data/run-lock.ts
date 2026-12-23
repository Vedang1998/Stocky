import { openSync, readFileSync, rmSync, writeSync, closeSync } from "node:fs";

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * One run at a time: two runs could both miss an order in the existence check
 * and create it twice. A lock left by a run that died is taken over.
 * Returns the release function.
 */
export function acquireRunLock(path: string): () => void {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(path, "wx");
      writeSync(fd, String(process.pid));
      closeSync(fd);
      return () => rmSync(path, { force: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const holder = Number(readFileSync(path, "utf8"));
      if (Number.isInteger(holder) && holder > 0 && isRunning(holder)) {
        throw new Error(`Another test-store run is in progress (pid ${holder})`);
      }
      rmSync(path, { force: true });
    }
  }
  throw new Error(`Could not take the run lock at ${path}`);
}
