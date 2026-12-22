import { describe, expect, it, vi } from "vitest";
import {
  AFTER_TIMEOUT_WAIT_MS,
  readUploadInTime,
  UPLOAD_DEADLINE_MS,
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
    expect(await first).toEqual({ ok: true, value: "first" });
    await expect(
      withStockyImportSlot("b.myshopify.com", async () => {
        throw new Error("broken file");
      }),
    ).rejects.toThrow("broken file");
    expect(await withStockyImportSlot("b.myshopify.com", async () => "third")).toEqual({
      ok: true,
      value: "third",
    });
  });

  it("keeps a shop whose upload ran out of time waiting, and only that shop (S251-5)", async () => {
    let clock = 1_000_000;
    const now = () => clock;
    waitAfterTimeout("slow.myshopify.com", now);

    expect(await withStockyImportSlot("slow.myshopify.com", async () => "x", now)).toEqual({
      ok: false,
      reason: "wait",
    });
    expect(await withStockyImportSlot("other.myshopify.com", async () => "y", now)).toEqual({
      ok: true,
      value: "y",
    });
    clock += AFTER_TIMEOUT_WAIT_MS;
    expect(await withStockyImportSlot("slow.myshopify.com", async () => "z", now)).toEqual({
      ok: true,
      value: "z",
    });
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
