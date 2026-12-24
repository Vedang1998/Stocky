import { describe, expect, it } from "vitest";
import {
  COST_NOT_CONFIRMED,
  costRefusedMessage,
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

describe("downloadFailureMessage", () => {
  it("tells a missing reporting profile apart, with a next step", () => {
    expect(downloadFailureMessage(409)).toMatch(/not ready yet.*Try again/);
  });

  it("names access for a 403", () => {
    expect(downloadFailureMessage(403)).toMatch(/do not have access/);
  });

  it("gives a next step for any other failure", () => {
    expect(downloadFailureMessage(500)).toMatch(/contact ProPo support/);
  });
});
