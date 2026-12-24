import { describe, expect, it } from "vitest";
import {
  COST_NOT_CONFIRMED,
  costRefusedMessage,
  costSendFailedMessage,
  downloadFailureMessage,
} from "./merchant-messages";

describe("costRefusedMessage", () => {
  it("quotes what Shopify said and says what to do", () => {
    const text = costRefusedMessage(["Cost must be positive", " "]);
    expect(text).toContain('Shopify said: "Cost must be positive"');
    expect(text).toContain("send it again");
  });

  it("falls back to the not-confirmed text when Shopify gave no words", () => {
    expect(costRefusedMessage([])).toBe(COST_NOT_CONFIRMED);
  });
});

describe("costSendFailedMessage", () => {
  it("keeps Shopify's reason and does not claim the cost was or was not sent", () => {
    const text = costSendFailedMessage(
      "Access denied for inventoryItemUpdate field. Required access: write_inventory",
    );
    expect(text).toContain("Required access: write_inventory");
    expect(text).toMatch(/Check the cost in Shopify/);
    expect(text).not.toMatch(/not sent|could not be reached/);
  });
});

describe("downloadFailureMessage", () => {
  it("tells a missing reporting profile apart, with a next step", () => {
    expect(downloadFailureMessage(409)).toMatch(/not ready yet.*Try again/);
  });

  it("names the plan for a 403", () => {
    expect(downloadFailureMessage(403)).toMatch(
      /plan does not include.*Billing/,
    );
  });

  it("gives a next step for any other failure", () => {
    expect(downloadFailureMessage(500)).toMatch(/contact ProPo support/);
  });
});
