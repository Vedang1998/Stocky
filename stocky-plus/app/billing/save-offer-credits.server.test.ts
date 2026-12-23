import { afterEach, describe, expect, it, vi } from "vitest";
import { creditAmount, startSaveOfferLoop } from "./save-offer-credits.server";

describe("creditAmount", () => {
  it("takes the percentage of the bill, rounded to the cent", () => {
    expect(creditAmount("29.00", 50)).toBe("14.50");
    expect(creditAmount("79.00", 50)).toBe("39.50");
    expect(creditAmount("149", 25)).toBe("37.25");
    expect(creditAmount("29.99", 25)).toBe("7.50");
  });
});

describe("startSaveOfferLoop", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  function start(flag: string, organizationId = "") {
    vi.stubEnv("FEATURE_SAVE_OFFER", flag);
    vi.stubEnv("SHOPIFY_PARTNER_ORG_ID", organizationId);
    vi.stubEnv("SHOPIFY_PARTNER_API_ACCESS_TOKEN", "");
    vi.stubEnv("SHOPIFY_APP_GID", "");
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    return { timer: startSaveOfferLoop(), errors };
  }

  it("does nothing while the offer is off", () => {
    const { timer, errors } = start("false");
    expect(timer).toBeNull();
    expect(errors).not.toHaveBeenCalled();
  });

  it("reports missing settings without stopping the worker", () => {
    for (const organizationId of ["", "4242"]) {
      const { timer, errors } = start("true", organizationId);
      expect(timer).toBeNull();
      expect(errors).toHaveBeenCalledWith(
        expect.stringContaining("no credit can be sent"),
      );
      vi.restoreAllMocks();
    }
  });
});
