import { describe, expect, it } from "vitest";
import { changedSinceShown, shownValues } from "./shown-values";

const STORED = { name: "Acme", moq: 6, leadTime: null, isPreferred: true };

function form(fields: Record<string, string>): FormData {
  const data = new FormData();
  for (const [name, value] of Object.entries(fields)) data.set(name, value);
  return data;
}

describe("changedSinceShown", () => {
  it("lets a save through while the stored values are the ones it was shown", () => {
    const fields = form({ shown: shownValues(STORED), name: "Acme Supply" });
    expect(changedSinceShown(fields, STORED)).toBe(false);
  });

  it.each([
    ["a text", { name: "Old" }],
    ["a number", { moq: 1 }],
    ["an empty value", { leadTime: 3 }],
    ["a tick", { isPreferred: false }],
  ])("refuses a save when %s was changed since", (_what, before) => {
    const shown = shownValues({ ...STORED, ...before });
    expect(changedSinceShown(form({ shown, name: "Mine" }), STORED)).toBe(true);
  });

  it("accepts the values that are already stored, as a second press of Save sends", () => {
    const fields = form({
      shown: shownValues({ ...STORED, moq: 1 }),
      name: "Acme",
      moq: "6",
      leadTime: "",
      isPreferred: "on",
    });
    expect(changedSinceShown(fields, STORED)).toBe(false);
  });

  it("does not refuse a form that does not say what it showed", () => {
    expect(changedSinceShown(form({ name: "Mine" }), STORED)).toBe(false);
  });
});
