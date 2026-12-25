import { describe, expect, it, vi } from "vitest";
import {
  AFTER_TIMEOUT_WAIT_MS,
  readUploadInTime,
  UPLOAD_DEADLINE_MS,
  WAIT_PER_HELD,
  waitAfterTimeout,
  withStockyImportSlot,
} from "./import-slot.server";

describe("withStockyImportSlot", () => {
  it("refuses a second import while one runs, and frees the slot after it ends or fails", async () => {
    let finish!: () => void;
    const first = withStockyImportSlot(
      "a.myshopify.com",
      () => new Promise<string>((resolve) => (finish = () => resolve("first"))),
    );

    expect(await withStockyImportSlot("b.myshopify.com", async () => "second")).toEqual({
      ok: false,
      reason: "busy",
    });
    finish();
    expect(await first).toMatchObject({ ok: true, value: "first" });
    await expect(
      withStockyImportSlot("c.myshopify.com", async () => {
        throw new Error("broken file");
      }),
    ).rejects.toThrow("broken file");
    expect(await withStockyImportSlot("d.myshopify.com", async () => "third")).toMatchObject({
      ok: true,
      value: "third",
    });
  });

  it("makes a shop wait twice as long as it held the slot, failed turns included (S251-5)", async () => {
    let clock = 1_000_000;
    const now = () => clock;
    const hold = (ms: number) => async () => {
      clock += ms;
      return "done";
    };

    expect(await withStockyImportSlot("busy.myshopify.com", hold(30_000), now)).toEqual({
      ok: true,
      value: "done",
      waitMs: WAIT_PER_HELD * 30_000,
    });
    clock += 59_000;
    expect(await withStockyImportSlot("busy.myshopify.com", hold(1), now)).toEqual({
      ok: false,
      reason: "wait",
      waitMs: 1_000,
    });
    expect(await withStockyImportSlot("next.myshopify.com", hold(1), now)).toMatchObject({
      ok: true,
    });
    clock += 1_000;
    await expect(
      withStockyImportSlot(
        "busy.myshopify.com",
        async () => {
          clock += 10_000;
          throw new Error("broken file");
        },
        now,
      ),
    ).rejects.toThrow("broken file");
    expect(await withStockyImportSlot("busy.myshopify.com", hold(1), now)).toEqual({
      ok: false,
      reason: "wait",
      waitMs: WAIT_PER_HELD * 10_000,
    });
  });

  it("keeps a shop whose upload ran out of time waiting the longer wait, and only that shop", async () => {
    let clock = 5_000_000;
    const now = () => clock;
    const timedOut = await withStockyImportSlot(
      "slow.myshopify.com",
      async () => {
        clock += UPLOAD_DEADLINE_MS;
        waitAfterTimeout("slow.myshopify.com", now);
      },
      now,
    );

    expect(timedOut).toMatchObject({ ok: true, waitMs: AFTER_TIMEOUT_WAIT_MS });
    clock += WAIT_PER_HELD * UPLOAD_DEADLINE_MS;
    expect(await withStockyImportSlot("slow.myshopify.com", async () => "x", now)).toMatchObject({
      ok: false,
      reason: "wait",
    });
    expect(await withStockyImportSlot("other.myshopify.com", async () => "y", now)).toMatchObject({
      ok: true,
    });
    clock += AFTER_TIMEOUT_WAIT_MS;
    expect(await withStockyImportSlot("slow.myshopify.com", async () => "z", now)).toMatchObject({
      ok: true,
    });
  });

  it("lets one shop alone hold the slot at most a third of the time, however it sends", async () => {
    let clock = 9_000_000;
    const now = () => clock;
    const shop = "greedy.myshopify.com";
    // Short checks, large imports, stalled uploads, retried as soon as allowed.
    const turns = [1_000, 250_000, 10_000, UPLOAD_DEADLINE_MS, 100, 120_000, 5_000];
    const start = clock;
    let held = 0;
    for (let round = 0; round < 50; round++) {
      const ms = turns[round % turns.length];
      const result = await withStockyImportSlot(
        shop,
        async () => {
          clock += ms;
          held += ms;
          if (ms === UPLOAD_DEADLINE_MS) waitAfterTimeout(shop, now);
        },
        now,
      );
      if (!result.ok) throw new Error("retried before its wait ended");
      clock += result.waitMs;
    }
    expect(held / (clock - start)).toBeLessThanOrEqual(1 / 3);
  });
});

describe("readUploadInTime", () => {
  it("gives up on a body that has not all arrived by the deadline", async () => {
    vi.useFakeTimers();
    try {
      const stalled = new Request("https://app.example.test/", {
        method: "POST",
        body: new ReadableStream({ start: (controller) => controller.enqueue(new Uint8Array(10)) }),
        duplex: "half",
      } as RequestInit);
      const read = readUploadInTime(stalled, 1_000);
      await vi.advanceTimersByTimeAsync(UPLOAD_DEADLINE_MS);
      expect(await read).toBe("timed_out");
    } finally {
      vi.useRealTimers();
    }
  });

  it("returns a body that arrives in time, and null for one over the limit", async () => {
    const post = (body: string) =>
      new Request("https://app.example.test/", { method: "POST", body });
    expect(new TextDecoder().decode((await readUploadInTime(post("abc"), 10)) as Uint8Array)).toBe(
      "abc",
    );
    expect(await readUploadInTime(post("x".repeat(11)), 10)).toBeNull();
  });
});
