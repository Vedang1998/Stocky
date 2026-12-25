import type { DurableJob } from "@prisma/client";

/**
 * The one line that tells the operator that a job will not be tried again. The
 * rows it leaves behind are shown on no page. Only codes and ids, because the
 * failure text can carry what a merchant or Shopify wrote.
 */
export function logGivenUpJob(
  job: Pick<DurableJob, "id" | "shopId" | "jobType">,
  tries: number,
  reason: string,
): void {
  console.error(
    `Job given up after ${tries} ${tries === 1 ? "try" : "tries"}: ${job.jobType} (${reason}), store ${job.shopId}, job ${job.id}`,
  );
}
