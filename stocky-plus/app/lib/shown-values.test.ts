import { describe, expect, it } from "vitest";
import {
  changedSinceShown,
  SHOWN_FIELD,
  shownValues,
  type StoredFields,
} from "./shown-values";

const STORED = { name: "Acme", moq: 6, leadTime: null, isPreferred: true };

function filledFrom(shown: StoredFields): FormData {
  const form = new FormData();
  form.set(SHOWN_FIELD, shownValues(shown));
  return form;
}

describe("changedSinceShown", () => {
  const next = { ...STORED, name: "Mine" };

  it("lets a save through while the stored values are the ones it was shown", () => {
    const { name, ...rest } = STORED;
    const shown = filledFrom({ ...rest, name });
    expect(changedSinceShown(shown, STORED, next)).toBe(false);
  });

  it.each([
    ["a text", { name: "Old" }],
    ["a number", { moq: 1 }],
    ["an empty value", { leadTime: 3 }],
    ["a tick", { isPreferred: false }],
  ])("refuses a save when %s was changed since", (_what, before) => {
    const shown = filledFrom({ ...STORED, ...before });
    expect(changedSinceShown(shown, STORED, next)).toBe(true);
  });

  it("accepts the values that are already stored, as a second press of Save sends", () => {
    const shown = filledFrom({ ...STORED, moq: 1 });
    expect(changedSinceShown(shown, STORED, STORED)).toBe(false);
  });

  it("does not refuse a form that does not say what it showed", () => {
    expect(changedSinceShown(new FormData(), STORED, next)).toBe(false);
  });
});
