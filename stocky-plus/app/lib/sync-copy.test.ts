import { describe, expect, it } from "vitest";
import { needTwoLocationsMessage } from "./sync-copy";

describe("needTwoLocationsMessage", () => {
  it("tells a one-location store to check its plan before adding a second location", () => {
    const text = needTwoLocationsMessage(1, "create a transfer");
    expect(text).toContain("only one active location is synced");
    expect(text).toContain(
      "choose Sync catalog on the Home page, then create a transfer",
    );
    expect(text).not.toMatch(/, Choose /);
    const plan = text.indexOf("check your plan in Billing");
    const add = text.indexOf("adding a second location in Shopify");
    expect(plan).toBeGreaterThan(-1);
    expect(plan).toBeLessThan(add);
  });

  it("makes syncing the first step when no location is synced, for any store", () => {
    const text = needTwoLocationsMessage(0, "come back");
    expect(text).toContain("no active location is synced yet");
    expect(text).toContain("First choose Sync catalog");
    expect(text).toContain("even if your store has only one location");
    expect(text).not.toContain("add a second location");
  });
});
