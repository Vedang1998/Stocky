import {
  createCronWorker,
  createOrderWorker,
  createWebhookWorker,
  removeRetiredAbcSchedule,
} from "../queue.server";
import { logFailedJob, logFinishedJob } from "./job-log";
import { processCronJob, processWebhookJob } from "./webhook-processor";
import { cancelRetiredAbcJobs } from "../../sync/dispatcher.server";
import { startDispatcherLoop } from "./dispatcher-loop";
import { assertCanonicalWriterCapacityAtStartup } from "./catalog-facts/capacity";
import { startPrivacyMaintenanceLoop } from "../../privacy/maintenance.server";
import { startStrandedJobRecoveryLoop } from "./stranded-job-recovery";
import { startExpiredAttemptRecoveryLoop } from "./expired-attempt-recovery";
import { startDailyStockSnapshotLoop } from "./daily-stock-snapshots";
import { startNightlyOrderReconcileLoop } from "./order-facts-nightly";
import { startUnfinishedStockCheckLoop } from "./unfinished-stock-changes";
import { startSaveOfferLoop } from "../../billing/save-offer-credits.server";

async function main() {
  console.log("Starting Stocky++ workers...");
  const capacity = await assertCanonicalWriterCapacityAtStartup();
  console.log(
    `Canonical writer capacity: batch=${capacity.effectiveCanonicalIdentitiesPerTransaction} concurrency=${capacity.configuredWorstCaseConcurrentCanonicalTransactions}`,
  );

  const webhookWorker = createWebhookWorker(processWebhookJob);
  const scheduledWorkers = [
    createCronWorker(processCronJob),
    createOrderWorker(processCronJob),
  ];

  webhookWorker.on("completed", (job, result) =>
    logFinishedJob("Webhook", job, result),
  );
  webhookWorker.on("failed", (job, err) =>
    logFailedJob("Webhook", job, err.message),
  );
  for (const worker of scheduledWorkers) {
    worker.on("completed", (job, result) =>
      logFinishedJob("Cron", job, result),
    );
    worker.on("failed", (job, err) => logFailedJob("Cron", job, err.message));
  }

  await removeRetiredAbcSchedule();
  const retired = await cancelRetiredAbcJobs();
  if (retired > 0) {
    console.log(`Cancelled ${retired} open jobs of the retired ABC analysis`);
  }

  startDispatcherLoop();
  startStrandedJobRecoveryLoop();
  startExpiredAttemptRecoveryLoop();
  startPrivacyMaintenanceLoop();
  startDailyStockSnapshotLoop();
  startNightlyOrderReconcileLoop();
  startUnfinishedStockCheckLoop();
  startSaveOfferLoop();

  console.log("Workers running. Press Ctrl+C to stop.");
}

main().catch((err) => {
  console.error("Worker startup failed:", err);
  process.exit(1);
});

export { main };
