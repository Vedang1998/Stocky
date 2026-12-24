import { describe, expect, it } from "vitest";
import { withoutDefaultTitle } from "./barcode-lookup.server";

describe("withoutDefaultTitle", () => {
  it("drops the title Shopify gives a product's only variant", () => {
    expect(withoutDefaultTitle("Zzt Rehearsal Mug - Default Title")).toBe("Zzt Rehearsal Mug");
  });

  it("keeps a real variant name, including one that mentions the words", () => {
    expect(withoutDefaultTitle("Mug - Large")).toBe("Mug - Large");
    expect(withoutDefaultTitle("Default Title Mug - Large")).toBe("Default Title Mug - Large");
  });
});
