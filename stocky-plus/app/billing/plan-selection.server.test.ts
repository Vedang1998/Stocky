import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AdminGraphQLClient } from "../services/shopify-gql.server";
import type { TenantDb } from "../tenant/tenant-db.server";

const { readPlanWithTimeout } = vi.hoisted(() => ({
  readPlanWithTimeout: vi.fn(),
}));

vi.mock("./entitlements.server", async () => {
  const actual = await vi.importActual<typeof import("./entitlements.server")>(
    "./entitlements.server",
  );
  return { ...actual, readPlanWithTimeout };
});

import {
  NO_PLAN_READ_TIMEOUT_MS,
  noPlanRedirectUrl,
  planSelectionUrl,
} from "./plan-selection.server";

const SHOP = "acme.myshopify.com";
const PLAN_PAGE =
  "https://admin.shopify.com/store/acme/charges/propo/pricing_plans";
const env = { SHOPIFY_APP_HANDLE: "propo" } as NodeJS.ProcessEnv;
const admin = {} as AdminGraphQLClient;

function dbWith(stored: { subscriptionActive: boolean } | null) {
  const findUnique = vi.fn(async () => stored);
  const db = {
    authority: { shopId: "shop-1", myshopifyDomain: SHOP },
    shopSettings: { findUnique },
  } as unknown as TenantDb;
  return { db, findUnique };
}

beforeEach(() => {
  readPlanWithTimeout.mockReset();
});

describe("planSelectionUrl", () => {
  it("builds the page for the shop from SHOPIFY_APP_HANDLE", () => {
    expect(planSelectionUrl(SHOP, env)).toBe(PLAN_PAGE);
  });

  it("gives null and logs when the app handle is not set", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(planSelectionUrl(SHOP, {} as NodeJS.ProcessEnv)).toBeNull();
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining("SHOPIFY_APP_HANDLE is not set"),
    );
    error.mockRestore();
  });
});

describe("noPlanRedirectUrl (1.2.2)", () => {
  it("keeps a shop with a stored active plan in the app without asking Shopify", async () => {
    const { db, findUnique } = dbWith({ subscriptionActive: true });
    expect(await noPlanRedirectUrl({ admin, db, env })).toBeNull();
    expect(findUnique).toHaveBeenCalledWith({
      where: { shop: SHOP },
      select: { subscriptionActive: true },
    });
    expect(readPlanWithTimeout).not.toHaveBeenCalled();
  });

  it("sends a shop Shopify reports without a subscription to plan selection", async () => {
    readPlanWithTimeout.mockResolvedValue({
      state: "no_subscription",
      catalogVersion: "v1",
    });
    for (const stored of [null, { subscriptionActive: false }]) {
      const { db } = dbWith(stored);
      expect(await noPlanRedirectUrl({ admin, db, env })).toBe(PLAN_PAGE);
    }
    expect(readPlanWithTimeout).toHaveBeenCalledWith(
      expect.objectContaining({ admin, timeoutMs: NO_PLAN_READ_TIMEOUT_MS }),
    );
  });

  it("keeps a merchant just back from plan selection in the app", async () => {
    // The stored plan still says none; Shopify already has the new one.
    readPlanWithTimeout.mockResolvedValue({ state: "active" });
    const { db } = dbWith({ subscriptionActive: false });
    expect(await noPlanRedirectUrl({ admin, db, env })).toBeNull();
  });

  it("does not send away a subscription that matches no plan; Billing explains it", async () => {
    readPlanWithTimeout.mockResolvedValue({ state: "unrecognized_plan" });
    const { db } = dbWith({ subscriptionActive: false });
    expect(await noPlanRedirectUrl({ admin, db, env })).toBeNull();
  });

  it("shows the app, and logs, when Shopify cannot be read", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    readPlanWithTimeout.mockRejectedValue(new Error("timed out after 5000 ms"));
    const { db } = dbWith({ subscriptionActive: false });
    expect(await noPlanRedirectUrl({ admin, db, env })).toBeNull();
    expect(error).toHaveBeenCalledWith(
      "[billing] reading the plan before plan selection failed:",
      "Error: timed out after 5000 ms",
      { shopId: "shop-1" },
    );
    error.mockRestore();
  });

  it("shows the app when the plan page cannot be built", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    readPlanWithTimeout.mockResolvedValue({ state: "no_subscription" });
    const { db } = dbWith(null);
    expect(
      await noPlanRedirectUrl({ admin, db, env: {} as NodeJS.ProcessEnv }),
    ).toBeNull();
    error.mockRestore();
  });
});
