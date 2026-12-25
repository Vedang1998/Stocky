import { describe, expect, it } from "vitest";
import { unitCount } from "./stocktake-display";

describe("unitCount", () => {
  it("says 1 unit, not 1 units", () => {
    expect(unitCount(1)).toBe("1 unit");
    expect(unitCount(0)).toBe("0 units");
    expect(unitCount(2500)).toBe("2,500 units");
  });
});
