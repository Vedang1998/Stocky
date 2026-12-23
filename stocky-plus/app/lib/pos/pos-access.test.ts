import { readdirSync, readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import type { EntitlementSnapshot } from "../../billing/entitlements";
import type { TenantDb } from "../../tenant/tenant-db.server";

const requirePosTenant = vi.fn();
const checkPosRateLimit = vi.fn();
vi.mock("../../tenant/require-pos-tenant.server", () => ({
  requirePosTenant: (...args: unknown[]) => requirePosTenant(...args),
}));
vi.mock("./pos-rate-limit.server", () => ({
  checkPosRateLimit: (...args: unknown[]) => checkPosRateLimit(...args),
}));
vi.mock("../../shopify.server", () => ({
  unauthenticated: { admin: vi.fn() },
}));

const { POS_NOT_IN_PLAN_MESSAGE, planLeavesOutPos } =
  await import("./pos-access.server");
const { POS_NO_PLAN_MESSAGE } = await import("./pos-plan.server");
const { loader: accessLoader } = await import("../../routes/api.pos.access");
const { loader: scanLoader } = await import("../../routes/api.pos.scan");
const { loader: stockLoader } = await import("../../routes/api.pos.stock");

const findUnique = vi.fn();
const updateMany = vi.fn();
/** Anything but the stored plan throws: a refused request reads nothing else. */
const db = {
  authority: { shopId: "shop-1", myshopifyDomain: "a.myshopify.com" },
  shopSettings: { findUnique, updateMany },
} as unknown as TenantDb;

function stored(overrides: Partial<EntitlementSnapshot>): EntitlementSnapshot {
  return {
    subscriptionActive: true,
    subscriptionPlan: "essentials",
    subscriptionEndsAt: null,
    trialEndsAt: null,
    ...overrides,
  };
}

function args(path: string, method = "GET") {
  return {
    request: new Request(`https://app.example.com${path}`, { method }),
    params: { id: "doc-1" },
    context: {},
  } as unknown as LoaderFunctionArgs & ActionFunctionArgs;
}

beforeEach(() => {
  vi.clearAllMocks();
  requirePosTenant.mockResolvedValue({
    db,
    shop: { id: "shop-1", myshopifyDomain: "a.myshopify.com" },
    actor: { shopifyUserId: "77", displayName: null, channel: "POS" },
    tenant: { correlationId: "c" },
    cors: (response: Response) => {
      response.headers.set("Access-Control-Allow-Origin", "*");
      return response;
    },
  });
  checkPosRateLimit.mockResolvedValue({ allowed: true });
});

describe("planLeavesOutPos", () => {
  it.each([
    ["essentials", true],
    ["growth", false],
    ["pro", false],
  ])("on %s: %s", async (subscriptionPlan, leftOut) => {
    findUnique.mockResolvedValue(stored({ subscriptionPlan }));
    await expect(planLeavesOutPos(db)).resolves.toBe(leftOut);
  });

  it("leaves a shop without an active plan to the start and finish rules (decision 5)", async () => {
    findUnique.mockResolvedValue(
      stored({ subscriptionActive: false, subscriptionPlan: null }),
    );
    await expect(planLeavesOutPos(db)).resolves.toBe(false);
    findUnique.mockResolvedValue(null);
    await expect(planLeavesOutPos(db)).resolves.toBe(false);
  });

  it("reads a plan past its recorded end again, so a move to Growth opens POS", async () => {
    findUnique.mockResolvedValue(
      stored({ subscriptionEndsAt: new Date("2026-01-01T00:00:00Z") }),
    );
    updateMany.mockResolvedValue({ count: 1 });
    const admin = {
      graphql: vi.fn(async () =>
        Response.json({
          data: {
            currentAppInstallation: {
              activeSubscriptions: [
                {
                  id: "gid://shopify/AppSubscription/2",
                  name: "Growth",
                  status: "ACTIVE",
                  createdAt: "2026-12-01T00:00:00Z",
                  currentPeriodEnd: "2099-01-01T00:00:00Z",
                  trialDays: 0,
                  test: true,
                  lineItems: [],
                },
              ],
            },
          },
        }),
      ),
    };
    const adminFor = vi.fn(async () => admin as never);

    await expect(planLeavesOutPos(db, adminFor)).resolves.toBe(false);
    expect(adminFor).toHaveBeenCalledWith("a.myshopify.com");
  });
});

describe("a shop on Essentials", () => {
  const ROUTES = new URL("../../routes/", import.meta.url);
  const posRoutes = readdirSync(ROUTES).filter((name) =>
    name.startsWith("api.pos."),
  );

  it("gets the plan refusal from every POS endpoint, before anything else is read", async () => {
    findUnique.mockResolvedValue(stored({}));
    expect(posRoutes.length).toBeGreaterThanOrEqual(9);

    for (const name of posRoutes) {
      const route = (await import(
        `../../routes/${name.replace(/\.ts$/, "")}.ts`
      )) as {
        loader?: (input: LoaderFunctionArgs) => Promise<Response>;
        action?: (input: ActionFunctionArgs) => Promise<Response>;
      };
      expect(route.loader, name).toBeDefined();
      const answers = [
        await route.loader!(args("/api/pos/x?location=1&code=1")),
      ];
      if (route.action)
        answers.push(await route.action(args("/api/pos/x?location=1", "POST")));

      for (const response of answers) {
        expect(response.status, name).toBe(403);
        expect(response.headers.get("Access-Control-Allow-Origin"), name).toBe(
          "*",
        );
        expect(await response.json(), name).toEqual({
          error: {
            code: "plan_not_included",
            message: POS_NOT_IN_PLAN_MESSAGE,
          },
        });
      }
    }
  });

  it("is told which plans include POS and where its records are", () => {
    expect(POS_NOT_IN_PLAN_MESSAGE).toBe(
      "ProPo in POS comes with the Growth and Pro plans. This store's orders, counts and transfers are in ProPo in the Shopify admin, on a computer or a phone. The store owner can change plan there, in Billing.",
    );
  });

  it("keeps ProPo in the admin: no admin route goes through the POS entry point", () => {
    const users = readdirSync(ROUTES)
      .filter((name) => /\.tsx?$/.test(name))
      .filter((name) =>
        /handlePosApiRequest|planLeavesOutPos/.test(
          readFileSync(new URL(name, ROUTES), "utf8"),
        ),
      );
    expect(users).toEqual(posRoutes);
  });
});

describe("a shop without an active plan (R349-1)", () => {
  const NO_PLAN = stored({ subscriptionActive: false, subscriptionPlan: null });
  const ENDED = stored({
    subscriptionPlan: "growth",
    subscriptionEndsAt: new Date("2026-01-01T00:00:00Z"),
  });

  it.each([
    ["a scanned code", "no plan", scanLoader, "/api/pos/scan?code=1", NO_PLAN],
    ["a scanned code", "no settings yet", scanLoader, "/api/pos/scan?code=1", null],
    ["a scanned code", "an ended plan", scanLoader, "/api/pos/scan?code=1", ENDED],
    [
      "a product",
      "no plan",
      stockLoader,
      "/api/pos/stock?variant=gid://shopify/ProductVariant/11",
      NO_PLAN,
    ],
  ])("gets no stock for %s with %s", async (_what, _plan, loader, path, settings) => {
    findUnique.mockResolvedValue(settings);
    vi.spyOn(console, "warn").mockImplementation(() => {});

    const response = await loader(args(path));

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      error: { code: "forbidden", message: POS_NO_PLAN_MESSAGE },
    });
  });

  it("can still open the menu, to finish a document in progress", async () => {
    findUnique.mockResolvedValue(NO_PLAN);
    expect((await accessLoader(args("/api/pos/access"))).status).toBe(200);
  });
});

describe("GET /api/pos/access", () => {
  it("answers yes on a plan that includes POS", async () => {
    findUnique.mockResolvedValue(stored({ subscriptionPlan: "growth" }));
    const response = await accessLoader(args("/api/pos/access"));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ included: true });
  });

  it("fails as a readable error when the plan cannot be read, not as open access", async () => {
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
    findUnique.mockRejectedValue(new Error("database down"));
    const response = await accessLoader(args("/api/pos/access"));
    expect(response.status).toBe(500);
    expect((await response.json()).error.code).toBe("internal_error");
    consoleError.mockRestore();
  });
});
