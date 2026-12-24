import { describe, expect, it } from "vitest";
import { needTwoLocationsMessage } from "./sync-copy";

describe("needTwoLocationsMessage", () => {
  it("tells a one-location store to add a second location, not only to sync", () => {
    const text = needTwoLocationsMessage(1, "create a transfer");
    expect(text).toContain("only one active location is synced");
    expect(text).toContain("Sync catalog");
    expect(text).toContain("then create a transfer");
    expect(text).toContain("add a second location in Shopify first");
  });

  it("says no location is synced when there are none", () => {
    expect(needTwoLocationsMessage(0, "come back")).toContain(
      "no active location is synced",
    );
  });
});
