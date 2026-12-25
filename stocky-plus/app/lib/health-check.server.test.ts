import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHealthCheck } from "./health-check.server";

describe("health check", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("is ok while changes come in", async () => {
    expect(await createHealthCheck(async () => false)()).toEqual({
      ok: true,
      text: "ok",
    });
    expect(console.warn).not.toHaveBeenCalled();
  });

  it("says that changes are waiting, and logs it", async () => {
    expect(await createHealthCheck(async () => true)()).toEqual({
      ok: false,
      text: "changes from Shopify are waiting",
    });
    expect(console.warn).toHaveBeenCalledWith(
      "Health check: changes from Shopify are waiting",
    );
  });

  it("says that the database does not answer, with the reason only in the log", async () => {
    const read = createHealthCheck(async () => {
      throw new Error("Can't reach database server at db.internal:5432");
    });
    expect(await read()).toEqual({
      ok: false,
      text: "the database does not answer",
    });
    expect(console.warn).toHaveBeenCalledWith(
      "Health check could not ask the database:",
      "Can't reach database server at db.internal:5432",
    );
  });

  it("asks a database that hangs only once, and is ok again when it answers", async () => {
    let finish: (stuck: boolean) => void = () => {};
    const isStuck = vi.fn(
      () => new Promise<boolean>((resolve) => (finish = resolve)),
    );
    const read = createHealthCheck(isStuck);

    for (let i = 0; i < 3; i += 1) {
      const answer = read();
      await vi.advanceTimersByTimeAsync(5_000);
      expect((await answer).text).toBe("the database does not answer");
    }
    expect(isStuck).toHaveBeenCalledTimes(1);

    finish(false);
    expect((await read()).ok).toBe(true);
  });

  it("asks at most every 30 seconds, however often it is called", async () => {
    const isStuck = vi.fn(async () => false);
    const read = createHealthCheck(isStuck);
    await Promise.all([read(), read(), read()]);
    await vi.advanceTimersByTimeAsync(29_000);
    await read();
    expect(isStuck).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1_000);
    await read();
    expect(isStuck).toHaveBeenCalledTimes(2);
  });
});
