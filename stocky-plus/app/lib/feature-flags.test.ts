import { afterEach, describe, expect, it, vi } from "vitest";
import { featureFlags } from "./feature-flags.server";

describe("the switch for removing deleted products", () => {
  afterEach(() => vi.unstubAllEnvs());

  it.each([
    ["true", true],
    ["ON", true],
    ["false", false],
    ["", false],
    ["ture", false],
  ])("set to %j is %s", (value, on) => {
    vi.stubEnv("FEATURE_PR5_ABSENCE_TOMBSTONE", value);
    expect(featureFlags.pr5AbsenceTombstone()).toBe(on);
  });
});
