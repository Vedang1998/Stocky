import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_ATTEMPT_LEASE_MS,
  DEFAULT_HEARTBEAT_RENEW_MS,
} from "../../sync/lifecycle.server";
import { AttemptLeaseLostError, keepAttemptLease } from "./attempt-lease";

const ATTEMPT = { attemptId: "attempt", shopId: "shop", workerId: "worker" };

describe("keeping an attempt's lease (R-196)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("renews well inside the lease while the work runs, and stops with it", async () => {
    const renew = vi.fn(async () => true);
    const { signal, release } = keepAttemptLease(ATTEMPT, renew as never);

    await vi.advanceTimersByTimeAsync(DEFAULT_ATTEMPT_LEASE_MS);
    expect(renew).toHaveBeenCalledTimes(
      DEFAULT_ATTEMPT_LEASE_MS / DEFAULT_HEARTBEAT_RENEW_MS,
    );
    expect(renew).toHaveBeenCalledWith(ATTEMPT);

    release();
    await vi.advanceTimersByTimeAsync(DEFAULT_ATTEMPT_LEASE_MS);
    expect(renew).toHaveBeenCalledTimes(3);
    expect(signal.aborted).toBe(false);
  });

  it("tries again at the next beat after a renewal that failed", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const renew = vi
      .fn(async () => true)
      .mockRejectedValueOnce(new Error("database restart"));
    const { signal, release } = keepAttemptLease(ATTEMPT, renew as never);

    await vi.advanceTimersByTimeAsync(2 * DEFAULT_HEARTBEAT_RENEW_MS);
    release();

    expect(renew).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(signal.aborted).toBe(false);
  });

  it("tells the work to stop once the attempt is no longer this worker's", async () => {
    const renew = vi.fn(async () => null);
    const { signal } = keepAttemptLease(ATTEMPT, renew as never);
    expect(signal.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(3 * DEFAULT_HEARTBEAT_RENEW_MS);

    expect(signal.reason).toBeInstanceOf(AttemptLeaseLostError);
    expect(renew).toHaveBeenCalledTimes(1);
  });
});
