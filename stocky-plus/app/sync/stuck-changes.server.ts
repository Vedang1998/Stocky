/**
 * Whether changes from Shopify have stopped coming in, for the health page.
 *
 * Every change waits as a job in the database until the worker takes it. That
 * makes one question cover a worker that is stopped or hangs and a Redis that
 * is away. It looks across all shops and returns only yes or no.
 */
import { WEBHOOK_QUEUE } from "../jobs/queue.server";
import { getControlPlanePrisma } from "./control-plane-db.server";

/** Longer than a release, or than a delivery lost in Redis takes to be found. */
export const STUCK_AFTER_MS = 15 * 60_000;
const DAY_MS = 24 * 60 * 60_000;

export async function changesAreStuck(now: Date = new Date()): Promise<boolean> {
  const prisma = getControlPlanePrisma();
  const since = new Date(now.getTime() - STUCK_AFTER_MS);

  // A job that was started and tried again waits for Shopify, not for us.
  const waiting = await prisma.durableJob.findFirst({
    where: {
      queueName: WEBHOOK_QUEUE,
      state: { in: ["PENDING", "DISPATCH_LEASED", "ENQUEUED", "RETRY_WAIT"] },
      startedAt: null,
      createdAt: { lt: since },
      shop: { processingEnabled: true },
    },
    select: { id: true },
  });
  if (!waiting) return false;

  // After a flood of changes some wait longer while the worker is busy. The
  // day only keeps the search on an index: the table holds every old job.
  const finished = await prisma.durableJob.findFirst({
    where: {
      queueName: WEBHOOK_QUEUE,
      state: "SUCCEEDED",
      nextEligibleAt: { gte: new Date(now.getTime() - DAY_MS) },
      completedAt: { gte: since },
    },
    select: { id: true },
  });
  return finished === null;
}
