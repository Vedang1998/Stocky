import type { Job } from "bullmq";

/**
 * What a processor returns when the pass is over for the queue but did not do
 * its work, so that the log does not call it completed.
 */
export type FailedPass = { failed: string };

type LoggedJob = Pick<Job, "id" | "name" | "data">;

const REASON_MAX_LENGTH = 300;

/**
 * One log line of why a job failed. The full text stays on the durable job
 * (`failureSummary`). A database error can quote the rows it was about, and an
 * address or a message can carry a key, so none of those reach the log.
 */
function reasonForLog(reason: string): string {
  if (/\binvocation\b|raw query failed/i.test(reason)) {
    const code = /code: `(\w+)`/i.exec(reason)?.[1];
    return code ? `database error ${code}` : "database error";
  }
  return reason
    .replace(/(https?:\/\/[^\s?]+)\?\S+/g, "$1")
    .replace(/\bshp[a-z]{2}_\w+/g, "[token]")
    .replace(/\S+@\S+\.\S+/g, "[email]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, REASON_MAX_LENGTH);
}

function describeJob(queue: "Webhook" | "Cron", job: LoggedJob): string {
  const data = (job.data ?? {}) as {
    topic?: string;
    tenant?: { shopId?: string };
  };
  const kind = queue === "Webhook" ? data.topic : job.name;
  return `${queue} job ${job.id} (${kind}) for shop ${data.tenant?.shopId ?? "unknown"}`;
}

export function logFailedJob(
  queue: "Webhook" | "Cron",
  job: LoggedJob | undefined,
  reason: string,
): void {
  const which = job ? describeJob(queue, job) : `${queue} job`;
  console.error(`${which} failed: ${reasonForLog(reason)}`);
}

export function logFinishedJob(
  queue: "Webhook" | "Cron",
  job: LoggedJob,
  result: FailedPass | void | null,
): void {
  if (result?.failed) {
    logFailedJob(queue, job, result.failed);
  } else {
    console.log(`${describeJob(queue, job)} completed`);
  }
}
