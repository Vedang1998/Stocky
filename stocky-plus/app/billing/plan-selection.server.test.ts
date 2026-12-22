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
  PLAN_REDIRECT_PAUSE_MS,
  forgetPlanRedirectsForTests,
  isAppPageLoad,
  noPlanRedirectUrl,
  planSelectionUrl,
} from "./plan-selection.server";

const SHOP = "acme.myshopify.com";
const PLAN_PAGE =
  "https://admin.shopify.com/store/acme/charges/propo/pricing_plans";
/** The plan is read from the Partner API, whose "no plan" can be trusted. */
const env = {
  SHOPIFY_APP_HANDLE: "propo",
  SHOPIFY_PARTNER_ORG_ID: "4941958",
  SHOPIFY_PARTNER_API_ACCESS_TOKEN: "test-token",
  SHOPIFY_APP_GID: "gid://shopify/App/444936093697",
} as NodeJS.ProcessEnv;
const admin = {} as AdminGraphQLClient;

function dbWith(
  stored: {
    subscriptionActive: boolean;
    subscriptionEndsAt?: Date | null;
    hadPlan?: boolean;
  } | null,
) {
  const findUnique = vi.fn(async () => stored);
  const db = {
    authority: { shopId: "shop-1", myshopifyDomain: SHOP },
    shopSettings: { findUnique },
  } as unknown as TenantDb;
  return { db, findUnique };
}

beforeEach(() => {
  readPlanWithTimeout.mockReset();
  forgetPlanRedirectsForTests();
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
      select: {
        subscriptionActive: true,
        subscriptionEndsAt: true,
        hadPlan: true,
      },
    });
    expect(readPlanWithTimeout).not.toHaveBeenCalled();
  });

  it("sends a shop Shopify reports without a subscription to plan selection", async () => {
    readPlanWithTimeout.mockResolvedValue({
      state: "no_subscription",
      catalogVersion: "v1",
    });
    for (const stored of [null, { subscriptionActive: false }]) {
      forgetPlanRedirectsForTests();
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

  it("shows the app, without asking Shopify, when the plan page cannot be built (R219-4)", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    readPlanWithTimeout.mockResolvedValue({ state: "no_subscription" });
    const { db } = dbWith(null);
    expect(
      await noPlanRedirectUrl({
        admin,
        db,
        env: { ...env, SHOPIFY_APP_HANDLE: "" },
      }),
    ).toBeNull();
    expect(readPlanWithTimeout).not.toHaveBeenCalled();
    error.mockRestore();
  });

  it("shows the app, without asking Shopify, when the plan would be read from the Admin API (R219-1, R-195)", async () => {
    readPlanWithTimeout.mockResolvedValue({ state: "no_subscription" });
    const { db } = dbWith(null);
    const adminApiOnly = { SHOPIFY_APP_HANDLE: "propo" } as NodeJS.ProcessEnv;
    expect(
      await noPlanRedirectUrl({ admin, db, env: adminApiOnly }),
    ).toBeNull();
    expect(readPlanWithTimeout).not.toHaveBeenCalled();
  });

  it("does not send the same shop to plan selection again for a while, so a lagging answer cannot loop (R219-1), but still reads the plan", async () => {
    readPlanWithTimeout.mockResolvedValue({ state: "no_subscription" });
    const { db } = dbWith(null);
    const now = Date.UTC(2026, 11, 16, 12);

    expect(await noPlanRedirectUrl({ admin, db, env, now })).toBe(PLAN_PAGE);
    expect(
      await noPlanRedirectUrl({
        admin,
        db,
        env,
        now: now + PLAN_REDIRECT_PAUSE_MS - 1,
      }),
    ).toBeNull();
    expect(readPlanWithTimeout).toHaveBeenCalledTimes(2);
    expect(
      await noPlanRedirectUrl({
        admin,
        db,
        env,
        now: now + PLAN_REDIRECT_PAUSE_MS,
      }),
    ).toBe(PLAN_PAGE);
  });

  it("still reads, and so stores, the plan of a merchant who returns within the pause (R219-5)", async () => {
    const { db } = dbWith(null);
    const now = Date.UTC(2026, 11, 16, 12);
    readPlanWithTimeout.mockResolvedValueOnce({ state: "no_subscription" });
    expect(await noPlanRedirectUrl({ admin, db, env, now })).toBe(PLAN_PAGE);

    // The merchant chose a plan and is back 30 seconds later.
    readPlanWithTimeout.mockResolvedValueOnce({ state: "active" });
    expect(
      await noPlanRedirectUrl({ admin, db, env, now: now + 30_000 }),
    ).toBeNull();
    expect(readPlanWithTimeout).toHaveBeenCalledTimes(2);
    expect(readPlanWithTimeout).toHaveBeenLastCalledWith(
      expect.objectContaining({ admin, db }),
    );
  });

  it("keeps a shop whose plan has ended in the app, and still reads a plan it has just chosen (owner decision 2026-12-22)", async () => {
    readPlanWithTimeout.mockResolvedValue({ state: "no_subscription" });
    const { db } = dbWith({ subscriptionActive: false, hadPlan: true });
    expect(await noPlanRedirectUrl({ admin, db, env })).toBeNull();
    expect(readPlanWithTimeout).toHaveBeenCalledTimes(1);
  });

  it("leaves a stored plan whose end has passed to Home's own read (R219-2)", async () => {
    readPlanWithTimeout.mockResolvedValue({ state: "no_subscription" });
    const now = Date.UTC(2026, 11, 16, 12);
    const later = dbWith({
      subscriptionActive: true,
      subscriptionEndsAt: new Date(now + 1_000),
    });
    expect(
      await noPlanRedirectUrl({ admin, db: later.db, env, now }),
    ).toBeNull();
    expect(readPlanWithTimeout).not.toHaveBeenCalled();

    const ended = dbWith({
      subscriptionActive: true,
      subscriptionEndsAt: new Date(now - 1_000),
    });
    expect(
      await noPlanRedirectUrl({ admin, db: ended.db, env, now }),
    ).toBeNull();
    expect(readPlanWithTimeout).not.toHaveBeenCalled();
  });
});

describe("isAppPageLoad (R219-3)", () => {
  it("is true for the browser's page load and false for a request from the open app", () => {
    expect(
      isAppPageLoad(new Request("https://app.example/app?embedded=1")),
    ).toBe(true);
    expect(
      isAppPageLoad(
        new Request("https://app.example/app.data?embedded=1", {
          headers: { Authorization: "Bearer session-token" },
        }),
      ),
    ).toBe(false);
  });
});
