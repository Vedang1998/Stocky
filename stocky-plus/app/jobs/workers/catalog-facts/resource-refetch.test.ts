import { describe, expect, it } from "vitest";
import { isStoredInFull } from "./resource-refetch";

describe("whether a read stands for earlier changes", () => {
  it.each([
    ["applied", null, true],
    ["noop", null, true],
    ["conflict", null, false],
    ["rejected", null, false],
    ["blocked", null, false],
    ["applied", "INVALID_SOURCE_PAYLOAD", false],
  ] as const)("%s with diagnostic %s: %s", (outcome, diagnosticState, full) => {
    expect(isStoredInFull({ outcome, diagnosticState })).toBe(full);
  });
});
