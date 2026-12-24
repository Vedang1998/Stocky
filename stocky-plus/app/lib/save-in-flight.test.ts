import { afterEach, describe, expect, it } from "vitest";
import {
  allIdle,
  markSaveEnded,
  markSaveStarted,
  savingNow,
  wasSaving,
} from "./save-in-flight";

afterEach(markSaveEnded);

describe("save in flight", () => {
  it("is a save once a write is marked, and not before", () => {
    expect(wasSaving(1000)).toBe(false);
    markSaveStarted(1000);
    expect(wasSaving(1000)).toBe(true);
  });

  it("ends when the router is idle again", () => {
    markSaveStarted(1000);
    markSaveEnded();
    expect(wasSaving(1000)).toBe(false);
  });

  it("forgets a mark nobody cleared after a few minutes", () => {
    markSaveStarted(0);
    expect(wasSaving(60_000)).toBe(true);
    expect(wasSaving(4 * 60_000)).toBe(false);
  });

  it("keeps the first mark while the same save goes on, so the time limit counts from its start", () => {
    markSaveStarted(0);
    markSaveStarted(100_000);
    expect(wasSaving(4 * 60_000)).toBe(false);
  });
});

describe("savingNow", () => {
  const idle = { state: "idle" };

  it.each(["POST", "post", "PUT", "PATCH", "DELETE"])(
    "counts a %s that is being sent, from a form, useSubmit or a fetcher",
    (formMethod) => {
      expect(savingNow({ state: "submitting", formMethod }, [])).toBe(true);
      expect(savingNow(idle, [{ state: "submitting", formMethod }])).toBe(true);
    },
  );

  it("does not count a search, a filter or a page load", () => {
    expect(savingNow({ state: "submitting", formMethod: "GET" }, [])).toBe(
      false,
    );
    expect(savingNow({ state: "loading", formMethod: "POST" }, [])).toBe(false);
    expect(savingNow(idle, [{ state: "loading" }])).toBe(false);
  });

  it("does not count a save that has finished sending and only reloads", () => {
    expect(
      savingNow({ state: "loading", formMethod: "POST" }, [{ state: "idle" }]),
    ).toBe(false);
  });
});

describe("allIdle", () => {
  it("needs the navigation and every fetcher to be idle", () => {
    expect(allIdle({ state: "idle" }, [{ state: "idle" }])).toBe(true);
    expect(allIdle({ state: "idle" }, [{ state: "submitting" }])).toBe(false);
    expect(allIdle({ state: "loading" }, [])).toBe(false);
  });
});
