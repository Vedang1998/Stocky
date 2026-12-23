/**
 * Stands for a process that stops halfway through a renewal (#371): takes a
 * store's renewal lock, says so, and never finishes. The test kills or
 * freezes it. The second argument is how long it may hold the lock.
 */
import { withOfflineSessionRenewalLock } from "../../../tenant/bootstrap.server";

const shop = process.argv[2];
const holdMs = Number(process.argv[3] ?? 10 * 60_000);
const keepAlive = setInterval(() => {}, 1_000);

await withOfflineSessionRenewalLock(
  shop,
  () => {
    process.stdout.write("holding\n");
    return new Promise<never>(() => {});
  },
  holdMs,
);
clearInterval(keepAlive);
