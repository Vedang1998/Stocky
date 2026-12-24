import { afterEach, describe, expect, it } from "vitest";
import { markSaveEnded, wasSaving, watchSaves } from "./save-in-flight";

function source() {
  let listener: ((event: { target: unknown }) => void) | undefined;
  return {
    addEventListener: (_: "submit", l: typeof listener) => void (listener = l),
    removeEventListener: () => void (listener = undefined),
    submit: (method: unknown) => listener?.({ target: { method } }),
    get listening() {
      return listener !== undefined;
    },
  };
}

afterEach(markSaveEnded);

describe("save in flight", () => {
  it("is a save once a post form is submitted, and not before", () => {
    const page = source();
    watchSaves(page as never, () => 1000);
    expect(wasSaving(1000)).toBe(false);
    page.submit("post");
    expect(wasSaving(1000)).toBe(true);
  });

  it("ignores search and filter forms, which only read", () => {
    const page = source();
    watchSaves(page as never, () => 1000);
    page.submit("get");
    page.submit(undefined);
    expect(wasSaving(1000)).toBe(false);
  });

  it("ends when the router is idle again", () => {
    const page = source();
    watchSaves(page as never, () => 1000);
    page.submit("POST");
    markSaveEnded();
    expect(wasSaving(1000)).toBe(false);
  });

  it("forgets a mark nobody cleared after a few minutes", () => {
    const page = source();
    watchSaves(page as never, () => 0);
    page.submit("post");
    expect(wasSaving(60_000)).toBe(true);
    expect(wasSaving(4 * 60_000)).toBe(false);
  });

  it("stops watching when told to", () => {
    const page = source();
    const stop = watchSaves(page as never);
    stop();
    expect(page.listening).toBe(false);
  });
});
