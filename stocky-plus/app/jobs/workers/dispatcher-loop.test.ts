import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BUSY_DISPATCHER_INTERVAL_MS,
  DEFAULT_DISPATCHER_INTERVAL_MS,
  startDispatcherLoop,
} from "./dispatcher-loop";

const IDLE = {
  enqueued: 0,
  webhookQueueFull: false,
  webhooksHeldBack: false,
};

describe("dispatcher loop (issue 363)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("looks for work every five seconds while there is none", async () => {
    const dispatch = vi.fn(async () => IDLE);
    startDispatcherLoop({}, dispatch);

    await vi.advanceTimersByTimeAsync(DEFAULT_DISPATCHER_INTERVAL_MS - 1);
    expect(dispatch).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(dispatch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(DEFAULT_DISPATCHER_INTERVAL_MS);
    expect(dispatch).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["a pass moved jobs", { ...IDLE, enqueued: 1 }],
    ["the queue was full", { ...IDLE, webhookQueueFull: true }],
    ["a shop was held back", { ...IDLE, webhooksHeldBack: true }],
  ])("goes on almost at once after %s", async (_case, result) => {
    const dispatch = vi.fn(async () => IDLE).mockResolvedValueOnce(result);
    startDispatcherLoop({}, dispatch);

    await vi.advanceTimersByTimeAsync(DEFAULT_DISPATCHER_INTERVAL_MS);
    expect(dispatch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(BUSY_DISPATCHER_INTERVAL_MS);
    expect(dispatch).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(BUSY_DISPATCHER_INTERVAL_MS);
    expect(dispatch).toHaveBeenCalledTimes(2);
  });

  it("does not start a pass while the last one is still going", async () => {
    const dispatch = vi.fn(() => new Promise<typeof IDLE>(() => {}));
    startDispatcherLoop({}, dispatch);

    await vi.advanceTimersByTimeAsync(5 * DEFAULT_DISPATCHER_INTERVAL_MS);
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it("keeps going after a pass that failed", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const dispatch = vi
      .fn(async () => IDLE)
      .mockRejectedValueOnce(new Error("database away"));
    startDispatcherLoop({}, dispatch);

    await vi.advanceTimersByTimeAsync(2 * DEFAULT_DISPATCHER_INTERVAL_MS);
    expect(dispatch).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("is off when the interval is 0", async () => {
    const dispatch = vi.fn(async () => IDLE);
    startDispatcherLoop({ STOCKY_DISPATCHER_INTERVAL_MS: "0" }, dispatch);

    await vi.advanceTimersByTimeAsync(5 * DEFAULT_DISPATCHER_INTERVAL_MS);
    expect(dispatch).not.toHaveBeenCalled();
  });
});
