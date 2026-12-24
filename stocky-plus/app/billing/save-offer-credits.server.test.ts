import { afterEach, describe, expect, it, vi } from "vitest";
import {
  creditAmount,
  partnerSaveOfferDeps,
  startSaveOfferLoop,
} from "./save-offer-credits.server";
import { saveOfferConfig } from "./save-offer.server";

describe("creditAmount", () => {
  it("takes the percentage of the bill, rounded to the cent", () => {
    expect(creditAmount("29.00", 50)).toBe("14.50");
    expect(creditAmount("79.00", 50)).toBe("39.50");
    expect(creditAmount("149", 25)).toBe("37.25");
    expect(creditAmount("29.99", 25)).toBe("7.50");
  });
});

describe("partnerSaveOfferDeps", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("asks for a real credit in production and a test credit elsewhere", async () => {
    const request = vi.fn<
      (url: string, init: RequestInit) => Promise<Response>
    >(async () =>
      Response.json({ data: { appCreditCreate: { appCredit: { id: "1" } } } }),
    );
    vi.stubGlobal("fetch", request);
    for (const env of ["production", "development", "test", undefined]) {
      const deps = partnerSaveOfferDeps(
        {
          organizationId: "4242",
          accessToken: "prtapi_fixture_token_value",
          appGid: "gid://shopify/App/1234",
        },
        { NODE_ENV: env } as NodeJS.ProcessEnv,
      );
      await deps.createCredit({
        shopifyShopId: "5678",
        amount: { amount: "14.50", currencyCode: "USD" },
        description: "ProPo: 50% back",
      });
    }
    expect(
      request.mock.calls.map(
        ([, init]) => JSON.parse(String(init.body)).variables.test,
      ),
    ).toEqual([false, true, true, true]);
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

  it("stays off without its flag when the Partner settings are there (S354-2)", () => {
    vi.stubEnv("SHOPIFY_PARTNER_ORG_ID", "4242");
    vi.stubEnv(
      "SHOPIFY_PARTNER_API_ACCESS_TOKEN",
      "prtapi_fixture_token_value",
    );
    vi.stubEnv("SHOPIFY_APP_GID", "gid://shopify/App/1234");
    vi.stubEnv("FEATURE_SAVE_OFFER", "false");
    expect(saveOfferConfig()).toBeNull();
    expect(startSaveOfferLoop()).toBeNull();

    vi.stubEnv("FEATURE_SAVE_OFFER", "true");
    expect(saveOfferConfig()).toMatchObject({ organizationId: "4242" });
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
