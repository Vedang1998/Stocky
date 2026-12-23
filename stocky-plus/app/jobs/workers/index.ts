import {
  createCronWorker,
  createWebhookWorker,
  removeRetiredAbcSchedule,
} from "../queue.server";
import { processCronJob, processWebhookJob } from "./webhook-processor";
import {
  cancelRetiredAbcJobs,
  dispatchPendingJobs,
} from "../../sync/dispatcher.server";
import { assertCanonicalWriterCapacityAtStartup } from "./catalog-facts/capacity";
import { startPrivacyMaintenanceLoop } from "../../privacy/maintenance.server";
import { startStrandedJobRecoveryLoop } from "./stranded-job-recovery";
import { startExpiredAttemptRecoveryLoop } from "./expired-attempt-recovery";
import { startDailyStockSnapshotLoop } from "./daily-stock-snapshots";
import { startNightlyOrderReconcileLoop } from "./order-facts-nightly";

async function main() {
  console.log("Starting Stocky++ workers...");
  const capacity = await assertCanonicalWriterCapacityAtStartup();
  console.log(
    `Canonical writer capacity: batch=${capacity.effectiveCanonicalIdentitiesPerTransaction} concurrency=${capacity.configuredWorstCaseConcurrentCanonicalTransactions}`,
  );

  const webhookWorker = createWebhookWorker(processWebhookJob);
  const cronWorker = createCronWorker(processCronJob);

  webhookWorker.on("completed", (job) => {
    console.log(`Webhook job ${job.id} (${job.data.topic}) completed`);
  });

  webhookWorker.on("failed", (job, err) => {
    console.error(`Webhook job ${job?.id} failed:`, err.message);
  });

  cronWorker.on("completed", (job) => {
    console.log(`Cron job ${job.id} (${job.name}) completed`);
  });

  await removeRetiredAbcSchedule();
  const retired = await cancelRetiredAbcJobs();
  if (retired > 0) {
    console.log(`Cancelled ${retired} open jobs of the retired ABC analysis`);
  }

  // Optional dispatcher loop — DB is source of truth; Redis delivery is secondary.
  const dispatcherIntervalMs = Number(
    process.env.STOCKY_DISPATCHER_INTERVAL_MS ?? "5000",
  );
  if (dispatcherIntervalMs > 0) {
    setInterval(() => {
      void dispatchPendingJobs().catch((err) => {
        console.warn("dispatcher loop error:", err);
      });
    }, dispatcherIntervalMs);
    console.log(`Dispatcher loop every ${dispatcherIntervalMs}ms`);
  }

  startStrandedJobRecoveryLoop();
  startExpiredAttemptRecoveryLoop();
  startPrivacyMaintenanceLoop();
  startDailyStockSnapshotLoop();
  startNightlyOrderReconcileLoop();

  console.log("Workers running. Press Ctrl+C to stop.");
}

main().catch((err) => {
  console.error("Worker startup failed:", err);
  process.exit(1);
});

export { main };
