import { describe, expect, it } from "vitest";
import {
  describeTrialActivity,
  trialEndNotice,
  TRIAL_REMINDER_DAYS,
} from "./trial-end-notice";

const NOW = new Date("2026-12-20T12:00:00Z");
const NONE = { ordersPlaced: 0, receiptsPosted: 0, countsCompleted: 0 };
const hours = (n: number) => new Date(NOW.getTime() + n * 3_600_000);

describe("trialEndNotice", () => {
  it("shows nothing without a trial", () => {
    expect(trialEndNotice(null, NOW, NONE)).toBeNull();
  });

  it("shows nothing once the trial has ended, at the very moment it ends too", () => {
    expect(trialEndNotice(hours(-1), NOW, NONE)).toBeNull();
    expect(trialEndNotice(NOW, NOW, NONE)).toBeNull();
  });

  it("shows nothing while more than three days remain", () => {
    expect(trialEndNotice(hours(72 + 1), NOW, NONE)).toBeNull();
    expect(TRIAL_REMINDER_DAYS).toBe(3);
  });

  it("starts exactly three days out and counts whole days left, rounded up", () => {
    expect(trialEndNotice(hours(72), NOW, NONE)?.daysLeft).toBe(3);
    expect(trialEndNotice(hours(49), NOW, NONE)?.daysLeft).toBe(3);
    expect(trialEndNotice(hours(48), NOW, NONE)?.daysLeft).toBe(2);
    expect(trialEndNotice(hours(25), NOW, NONE)?.daysLeft).toBe(2);
    expect(trialEndNotice(hours(24), NOW, NONE)?.daysLeft).toBe(1);
    expect(trialEndNotice(hours(1), NOW, NONE)?.daysLeft).toBe(1);
  });

  it("shows nothing for a date that is not a date", () => {
    expect(trialEndNotice(new Date("nope"), NOW, NONE)).toBeNull();
  });

  it("carries what the shop did", () => {
    const notice = trialEndNotice(hours(30), NOW, {
      ordersPlaced: 2,
      receiptsPosted: 1,
      countsCompleted: 0,
    });
    expect(notice?.activitySummary).toBe(
      "2 orders placed and 1 delivery received",
    );
  });
});

describe("describeTrialActivity", () => {
  it("says nothing when nothing was done", () => {
    expect(describeTrialActivity(NONE)).toBeNull();
  });

  it("names one thing alone", () => {
    expect(
      describeTrialActivity({ ...NONE, countsCompleted: 1 }),
    ).toBe("1 stock count completed");
  });

  it("joins three things with a comma and an and", () => {
    expect(
      describeTrialActivity({
        ordersPlaced: 1,
        receiptsPosted: 3,
        countsCompleted: 2,
      }),
    ).toBe("1 order placed, 3 deliveries received and 2 stock counts completed");
  });
});
