import { describe, expect, it, vi } from "vitest";
import { createActionQueue, failureOutcome, type ActionOutcome } from "./action-queue";

describe("failureOutcome", () => {
  it("keeps going after a plain refusal, stops on anything else", () => {
    for (const status of [400, 404, 409]) {
      expect(failureOutcome({ status, message: "x" })).toBe("refused");
    }
    for (const status of [401, 403, 429]) {
      expect(failureOutcome({ status, message: "x" })).toBe("halt");
    }
    expect(failureOutcome({ message: "lost" })).toBe("unsure");
    expect(failureOutcome({ status: 503, message: "x" })).toBe("unsure");
  });
});

describe("action queue", () => {
  const actions = (log: string[], outcomes: Record<string, ActionOutcome> = {}) => {
    let inFlight = 0;
    let max = 0;
    const make = (name: string) => async (): Promise<ActionOutcome> => {
      inFlight += 1;
      max = Math.max(max, inFlight);
      await Promise.resolve();
      log.push(name);
      inFlight -= 1;
      return outcomes[name] ?? "ok";
    };
    return { make, maxInFlight: () => max };
  };

  it("runs scans, a count edit and the receipt one at a time, in the order asked", async () => {
    const log: string[] = [];
    const idle = vi.fn();
    const { make, maxInFlight } = actions(log);
    const queue = createActionQueue({ onIdle: idle });
    for (const name of ["scan A", "scan A", "set", "post", "scan B"]) queue.push(make(name));
    await vi.waitFor(() => expect(idle).toHaveBeenCalled());
    expect(log).toEqual(["scan A", "scan A", "set", "post", "scan B"]);
    expect(maxInFlight()).toBe(1);
    expect(idle).toHaveBeenCalledWith(0);
  });

  it("goes on after a refusal", async () => {
    const log: string[] = [];
    const idle = vi.fn();
    const { make } = actions(log, { B: "refused" });
    const queue = createActionQueue({ onIdle: idle });
    for (const name of ["A", "B", "C"]) queue.push(make(name));
    await vi.waitFor(() => expect(idle).toHaveBeenCalled());
    expect(log).toEqual(["A", "B", "C"]);
    expect(idle).toHaveBeenCalledWith(0);
  });

  it("drops what is behind an unsure or halting action and says how many", async () => {
    for (const outcome of ["unsure", "halt"] as const) {
      const log: string[] = [];
      const idle = vi.fn();
      const { make } = actions(log, { B: outcome });
      const queue = createActionQueue({ onIdle: idle });
      for (const name of ["A", "B", "C", "D"]) queue.push(make(name));
      await vi.waitFor(() => expect(idle).toHaveBeenCalled());
      expect(log).toEqual(["A", "B"]);
      expect(idle).toHaveBeenCalledWith(2);
    }
  });

  it("accepts new actions after going idle", async () => {
    const log: string[] = [];
    const idle = vi.fn();
    const { make } = actions(log);
    const queue = createActionQueue({ onIdle: idle });
    queue.push(make("A"));
    await vi.waitFor(() => expect(idle).toHaveBeenCalledTimes(1));
    queue.push(make("B"));
    await vi.waitFor(() => expect(idle).toHaveBeenCalledTimes(2));
    expect(log).toEqual(["A", "B"]);
  });
});
