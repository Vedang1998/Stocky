/**
 * The in-app reminder shown in the last days of the free trial. Pure: the
 * caller passes the trial end Shopify reported (stored on the shop's settings)
 * and the shop's recent activity; nothing is read or stored here.
 */

/** The reminder appears when the trial ends within this many days. */
export const TRIAL_REMINDER_DAYS = 3;

const DAY_MS = 86_400_000;

export type TrialActivity = {
  ordersPlaced: number;
  receiptsPosted: number;
  countsCompleted: number;
};

export type TrialEndNotice = {
  /** Whole days left, rounded up: 1 means the trial ends within a day. */
  daysLeft: number;
  /** What the shop did lately, or null when it did nothing yet. */
  activitySummary: string | null;
};

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** "3 orders placed, 1 delivery received and 2 stock counts completed". */
export function describeTrialActivity(activity: TrialActivity): string | null {
  const parts: string[] = [];
  if (activity.ordersPlaced > 0) {
    parts.push(`${plural(activity.ordersPlaced, "order", "orders")} placed`);
  }
  if (activity.receiptsPosted > 0) {
    parts.push(
      `${plural(activity.receiptsPosted, "delivery", "deliveries")} received`,
    );
  }
  if (activity.countsCompleted > 0) {
    parts.push(
      `${plural(activity.countsCompleted, "stock count", "stock counts")} completed`,
    );
  }
  if (parts.length === 0) return null;
  if (parts.length === 1) return parts[0]!;
  return `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
}

/**
 * The notice for a trial ending at `trialEndsAt`, or null when there is no
 * trial, it has ended, or more than `TRIAL_REMINDER_DAYS` days remain. An
 * unreadable date gives no notice rather than a guess.
 */
export function trialEndNotice(
  trialEndsAt: Date | null,
  now: Date,
  activity: TrialActivity,
): TrialEndNotice | null {
  if (!trialEndsAt) return null;
  const left = trialEndsAt.getTime() - now.getTime();
  if (!Number.isFinite(left) || left <= 0) return null;
  if (left > TRIAL_REMINDER_DAYS * DAY_MS) return null;
  return {
    daysLeft: Math.ceil(left / DAY_MS),
    activitySummary: describeTrialActivity(activity),
  };
}
