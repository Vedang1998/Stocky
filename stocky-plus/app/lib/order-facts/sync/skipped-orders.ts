/**
 * The orders the history import (`history.ts`) left out because they could
 * not be written. Each open data issue names a day and its orders. The next
 * day's job reads them again and closes the issue once all are stored.
 */
import { getControlPlanePrisma } from "../../../sync/control-plane-db.server";
import type { LocalDate } from "../../analytics/shop-calendar";
import { recordOrderFactsDataIssue, resolveOrderFactsDataIssue } from "./control-plane";

const SKIPPED_REASON = "order_facts_history_orders_skipped";

type SkippedEvidence = {
  day: LocalDate;
  /** Shopify order IDs. */
  orders: string[];
  /** The last job that tried them, which does not try them again. */
  triedBy: string;
};

export type SkippedOrders = Pick<SkippedEvidence, "day" | "orders"> & { issueId: string };

const openIssues = (shopId: string) =>
  ({ shopId, reasonCode: SKIPPED_REASON, status: "OPEN" }) as const;

export async function recordSkippedOrders(input: {
  shopId: string;
  durableJobId: string;
  day: LocalDate;
  orders: string[];
}): Promise<void> {
  const { day, orders, durableJobId: triedBy } = input;
  await recordOrderFactsDataIssue({
    shopId: input.shopId,
    reasonCode: SKIPPED_REASON,
    severity: "WARNING",
    redactedEvidence: { day, orders, triedBy } satisfies SkippedEvidence,
  });
}

export async function hasSkippedOrders(shopId: string): Promise<boolean> {
  const issue = await getControlPlanePrisma().dataIssue.findFirst({
    where: openIssues(shopId),
    select: { id: true },
  });
  return issue !== null;
}

/** The orders left out that this job has not tried yet, oldest first. */
export async function readSkippedOrders(
  shopId: string,
  durableJobId: string,
): Promise<SkippedOrders[]> {
  const issues = await getControlPlanePrisma().dataIssue.findMany({
    where: openIssues(shopId),
    orderBy: { detectedAt: "asc" },
    select: { id: true, redactedEvidence: true },
  });
  return issues.flatMap((issue) => {
    const { day, orders, triedBy } = issue.redactedEvidence as SkippedEvidence;
    return triedBy === durableJobId ? [] : [{ issueId: issue.id, day, orders }];
  });
}

/** Keeps the orders that still failed for the next job, or closes the issue. */
export async function keepSkippedOrders(input: {
  shopId: string;
  durableJobId: string;
  skipped: SkippedOrders;
  left: string[];
}): Promise<void> {
  const { shopId, durableJobId: triedBy, left: orders } = input;
  const { issueId, day } = input.skipped;
  if (orders.length === 0) {
    await resolveOrderFactsDataIssue({ shopId, issueId });
    return;
  }
  await getControlPlanePrisma().dataIssue.updateMany({
    where: { ...openIssues(shopId), id: issueId },
    data: { redactedEvidence: { day, orders, triedBy } satisfies SkippedEvidence },
  });
}
