import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SIGN_OF_LIFE_INTERVAL_MS, startSignOfLife } from "./sign-of-life";

describe("worker sign of life", () => {
  let folder: string;
  let timer: NodeJS.Timeout | undefined;

  beforeEach(async () => {
    folder = await mkdtemp(path.join(tmpdir(), "sign-of-life-"));
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
  });

  afterEach(async () => {
    clearInterval(timer);
    vi.useRealTimers();
    vi.restoreAllMocks();
    await rm(folder, { recursive: true });
  });

  it("is given at the start and then every minute", async () => {
    const file = path.join(folder, "alive");
    const written = () => readFile(file, "utf8").catch(() => null);

    vi.setSystemTime("2026-12-25T08:00:00Z");
    timer = startSignOfLife(file);
    await vi.waitFor(async () =>
      expect(await written()).toBe("2026-12-25T08:00:00.000Z"),
    );

    vi.advanceTimersByTime(SIGN_OF_LIFE_INTERVAL_MS);
    await vi.waitFor(async () =>
      expect(await written()).toBe("2026-12-25T08:01:00.000Z"),
    );
  });

  it("does not stop the worker when it cannot be written", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    timer = startSignOfLife(path.join(folder, "missing", "alive"));
    await vi.waitFor(() =>
      expect(warn).toHaveBeenCalledWith(
        "The worker could not write its sign of life:",
        expect.stringContaining("ENOENT"),
      ),
    );
  });
});
