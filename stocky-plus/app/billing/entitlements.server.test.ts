import { Prisma } from "@prisma/client";
import { HttpResponseError } from "@shopify/shopify-api";
import { UNSAFE_ErrorResponseImpl as ErrorResponseImpl } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { describeRouteError } from "../lib/route-error";
import type { TenantDb } from "../tenant/tenant-db.server";
import {
  NO_PLAN_SNAPSHOT,
  type EntitlementSnapshot,
  type ShopEntitlements,
  type SubscriptionRecord,
} from "./entitlements";
import {
  ENDED_PLAN_READ_PAUSE_MS,
  ENDED_PLAN_READ_TIMEOUT_MS,
  forgetEndedPlanReadsForTests,
  getShopEntitlements,
  persistEntitlementSnapshot,
  planHasLapsed,
  refreshPlanSnapshotAfterAuth,
  PLAN_REFUSAL_HEADER,
  requireActivePlanSnapshot,
  requireCapability,
  requireCapabilityToRead,
  requireCapabilityToStart,
} from "./entitlements.server";
import { PLAN_CATALOG_VERSION, findSelfServePlan } from "./plans";
import { forgetPlanLimitCountsForTests } from "./plan-limits.server";

const SHOP_DOMAIN = "fixture-shop.myshopify.com";
const SHOP_ID = "shop_fixture_1";

function fakeDb(shopSettings: {
  findUnique?: ReturnType<typeof vi.fn>;
  create?: ReturnType<typeof vi.fn>;
  update?: ReturnType<typeof vi.fn>;
  updateMany?: ReturnType<typeof vi.fn>;
}) {
  const delegate = {
    findUnique: shopSettings.findUnique ?? vi.fn(async () => null),
    create: shopSettings.create ?? vi.fn(async () => ({})),
    update: shopSettings.update ?? vi.fn(async () => ({})),
    updateMany: shopSettings.updateMany ?? vi.fn(async () => ({ count: 1 })),
  };
  const db = {
    authority: { shopId: SHOP_ID, myshopifyDomain: SHOP_DOMAIN },
    shopSettings: delegate,
    // One active location and one active variant: within every plan.
    shopifyLocationFact: { count: vi.fn(async () => 1) },
    shopifyVariantFact: { count: vi.fn(async () => 1) },
  } as unknown as TenantDb;
  return { db, shopSettings: delegate };
}

type SettingsRow = Record<string, unknown>;

const sameValue = (a: unknown, b: unknown) =>
  a instanceof Date && b instanceof Date
    ? a.getTime() === b.getTime()
    : a === b;

/**
 * One ShopSettings row that answers like the database: `select` returns only
 * the fields asked for, and `updateMany` writes only when `where` matches.
 */
function rowDb(row: SettingsRow) {
  const select = (fields: Record<string, boolean>) =>
    Object.fromEntries(Object.keys(fields).map((key) => [key, row[key]]));
  return fakeDb({
    findUnique: vi.fn(async (args: { select: Record<string, boolean> }) =>
      select(args.select),
    ),
    update: vi.fn(async (args: { data: SettingsRow }) =>
      Object.assign(row, args.data),
    ),
    updateMany: vi.fn(
      async (args: { where: SettingsRow; data: SettingsRow }) => {
        const matches = Object.entries(args.where).every(([key, value]) =>
          sameValue(row[key], value),
        );
        if (matches) Object.assign(row, args.data);
        return { count: matches ? 1 : 0 };
      },
    ),
  });
}

function fakeAdmin(activeSubscriptions: unknown[] | null) {
  return {
    graphql: vi.fn(async () => ({
      json: async () => ({
        data: {
          currentAppInstallation:
            activeSubscriptions === null ? null : { activeSubscriptions },
        },
      }),
    })),
  };
}

function adminSubscription(overrides: Record<string, unknown> = {}) {
  return {
    id: "gid://shopify/AppSubscription/1001",
    name: "Growth",
    status: "ACTIVE",
    trialDays: 14,
    currentPeriodEnd: "2026-12-01T00:00:00Z",
    createdAt: "2026-11-01T00:00:00Z",
    lineItems: [
      {
        plan: {
          pricingDetails: {
            __typename: "AppRecurringPricing",
            interval: "EVERY_30_DAYS",
            planHandle: "growth",
            price: { amount: "79.0", currencyCode: "USD" },
            discount: null,
          },
        },
      },
    ],
    ...overrides,
  };
}

function uniqueViolation() {
  return new Prisma.PrismaClientKnownRequestError(
    "Unique constraint failed on the fields: (`shop`)",
    { code: "P2002", clientVersion: "test" },
  );
}

function writeConflict() {
  return new Prisma.PrismaClientKnownRequestError(
    "Transaction failed due to a write conflict or a deadlock. Please retry your transaction",
    { code: "P2034", clientVersion: "test" },
  );
}

const record: SubscriptionRecord = {
  id: "gid://shopify/AppSubscription/1001",
  name: "Essentials",
  status: "ACTIVE",
  planHandle: "essentials",
  createdAt: "2026-11-01T00:00:00Z",
  trialEndsAt: null,
  currentPeriodEnd: "2026-12-01T00:00:00Z",
  endsAtPeriodEnd: false,
  billingInterval: "EVERY_30_DAYS",
  price: { amount: "29.0", currencyCode: "USD" },
};

const onEssentials: ShopEntitlements = {
  state: "active",
  catalogVersion: PLAN_CATALOG_VERSION,
  plan: findSelfServePlan("essentials")!,
  subscription: record,
};

async function denial(run: () => void): Promise<Response> {
  try {
    run();
  } catch (thrown) {
    if (thrown instanceof Response) return thrown;
    throw thrown;
  }
  throw new Error("expected requireCapability to deny");
}

afterEach(() => {
  vi.restoreAllMocks();
});

// Each test counts and reads afresh: plan-limit answers are reused per shop
// for a minute, and a failed ended-plan read pauses the next ones.
beforeEach(() => {
  forgetPlanLimitCountsForTests();
  forgetEndedPlanReadsForTests();
});

describe("requireActivePlanSnapshot", () => {
  async function outcome(db: TenantDb): Promise<Response | "allowed"> {
    try {
      await requireActivePlanSnapshot(db);
      return "allowed";
    } catch (thrown) {
      if (thrown instanceof Response) return thrown;
      throw thrown;
    }
  }

  it("allows a shop whose snapshot records an active plan", async () => {
    const { db, shopSettings } = fakeDb({
      findUnique: vi.fn(async () => ({
        subscriptionActive: true,
        subscriptionEndsAt: null,
        trialEndsAt: null,
      })),
    });
    expect(await outcome(db)).toBe("allowed");
    expect(shopSettings.findUnique).toHaveBeenCalledWith({
      where: { shop: SHOP_DOMAIN },
      select: {
        subscriptionActive: true,
        subscriptionPlan: true,
        subscriptionEndsAt: true,
        trialEndsAt: true,
      },
    });
  });

  it("refuses once the end recorded for a plan that will not renew has passed", async () => {
    const ended = new Date(Date.now() - 1_000);
    const later = new Date(Date.now() + 60_000);
    const { db } = fakeDb({
      findUnique: vi.fn(async () => ({
        subscriptionActive: true,
        subscriptionEndsAt: ended,
      })),
    });
    const response = await outcome(db);
    expect((response as Response).status).toBe(403);
    expect(await (response as Response).text()).toBe(
      "Your ProPo plan was set to end with its billing period, which has passed. Open Billing to check your plan.",
    );

    const before = fakeDb({
      findUnique: vi.fn(async () => ({
        subscriptionActive: true,
        subscriptionEndsAt: later,
      })),
    });
    expect(await outcome(before.db)).toBe("allowed");
  });

  describe("plan limits (owner decision 4, 2026-12-16: block new work)", () => {
    function essentialsDb(counts: { locations: number; variants: number }) {
      const made = fakeDb({
        findUnique: vi.fn(async () => ({
          subscriptionActive: true,
          subscriptionPlan: "essentials",
          subscriptionEndsAt: null,
          trialEndsAt: null,
        })),
      });
      const facts = made.db as unknown as {
        shopifyLocationFact: { count: ReturnType<typeof vi.fn> };
        shopifyVariantFact: { count: ReturnType<typeof vi.fn> };
      };
      facts.shopifyLocationFact.count.mockImplementation(
        async (args: { take?: number }) =>
          Math.min(counts.locations, args.take ?? Infinity),
      );
      facts.shopifyVariantFact.count.mockImplementation(
        async (args: { take?: number }) =>
          Math.min(counts.variants, args.take ?? Infinity),
      );
      return { ...made, facts };
    }

    it("allows a shop exactly at its limits, counting no further than one past each", async () => {
      const { db, facts } = essentialsDb({ locations: 1, variants: 2_500 });
      expect(await outcome(db)).toBe("allowed");
      expect(facts.shopifyLocationFact.count).toHaveBeenCalledTimes(1);
      expect(facts.shopifyLocationFact.count.mock.calls[0][0]).toMatchObject({
        take: 2,
      });
      expect(facts.shopifyVariantFact.count).toHaveBeenCalledTimes(1);
      expect(facts.shopifyVariantFact.count.mock.calls[0][0]).toMatchObject({
        take: 2_501,
      });
    });

    it("refuses a shop over its location limit with the full count", async () => {
      const { db } = essentialsDb({ locations: 3, variants: 10 });
      const response = await outcome(db);
      expect((response as Response).status).toBe(403);
      expect(await (response as Response).text()).toBe(
        "Over the Essentials plan: 3 active locations (1 included). To start new work, change the plan in Billing, or deactivate a location in Shopify.",
      );
    });

    it("names both limits when the shop is over both", async () => {
      const { db } = essentialsDb({ locations: 2, variants: 2_501 });
      const response = await outcome(db);
      expect((response as Response).status).toBe(403);
      expect(await (response as Response).text()).toBe(
        "Over the Essentials plan: 2 active locations (1 included), 2,501 active variants (2,500 included). To start new work, change the plan in Billing, or reduce both in Shopify.",
      );
    });

    it("does not count anything for a shop without an active plan", async () => {
      const { db, shopSettings, facts } = essentialsDb({
        locations: 9,
        variants: 9,
      });
      shopSettings.findUnique.mockResolvedValue({
        subscriptionActive: false,
        subscriptionPlan: null,
        subscriptionEndsAt: null,
        trialEndsAt: null,
      });
      expect(((await outcome(db)) as Response).status).toBe(403);
      expect(facts.shopifyLocationFact.count).not.toHaveBeenCalled();
      expect(facts.shopifyVariantFact.count).not.toHaveBeenCalled();
    });

    it("checks no limits for a stored plan the catalog does not know", async () => {
      const { db, shopSettings, facts } = essentialsDb({
        locations: 9,
        variants: 99_999,
      });
      shopSettings.findUnique.mockResolvedValue({
        subscriptionActive: true,
        subscriptionPlan: "Some retired plan",
        subscriptionEndsAt: null,
        trialEndsAt: null,
      });
      expect(await outcome(db)).toBe("allowed");
      expect(facts.shopifyLocationFact.count).not.toHaveBeenCalled();
    });
  });

  describe("with an Admin API client, a plan whose recorded end has passed is read again first (R180-5)", () => {
    const endedAt = new Date(Date.now() - 1_000);
    // Only the plan fields: the tenant scope binds the row (R227-1).
    const endedPlan = {
      subscriptionActive: true,
      subscriptionPlan: "growth",
      subscriptionEndsAt: endedAt,
    };

    function endedDb(updateMany?: ReturnType<typeof vi.fn>) {
      return fakeDb({
        findUnique: vi.fn(async () => ({
          subscriptionActive: true,
          subscriptionPlan: "growth",
          subscriptionEndsAt: endedAt,
        })),
        updateMany,
      });
    }

    async function gate(db: TenantDb, admin: unknown) {
      try {
        await requireActivePlanSnapshot(
          db,
          admin as Parameters<typeof requireActivePlanSnapshot>[1],
        );
        return "allowed";
      } catch (thrown) {
        if (thrown instanceof Response) return thrown;
        throw thrown;
      }
    }

    it("allows a plan that Shopify shows renewed, and stores it", async () => {
      const { db, shopSettings } = endedDb();
      const admin = fakeAdmin([adminSubscription()]);

      expect(await gate(db, admin)).toBe("allowed");
      expect(admin.graphql).toHaveBeenCalled();
      expect(shopSettings.updateMany).toHaveBeenCalledWith({
        where: endedPlan,
        data: {
          subscriptionActive: true,
          subscriptionPlan: "growth",
          subscriptionEndsAt: null,
          trialEndsAt: null,
          hadPlan: true,
        },
      });
    });

    it("refuses as no plan, and stores no plan, when Shopify lists none", async () => {
      const { db, shopSettings } = endedDb();

      const response = await gate(db, fakeAdmin([]));
      expect((response as Response).status).toBe(403);
      expect(await (response as Response).text()).toBe(
        "An active ProPo plan is required for this feature. You can choose a plan from Billing.",
      );
      expect(shopSettings.updateMany).toHaveBeenCalledWith({
        where: endedPlan,
        data: {
          subscriptionActive: false,
          subscriptionPlan: null,
          subscriptionEndsAt: null,
          trialEndsAt: null,
          hadPlan: true,
        },
      });
    });

    it("falls back to the stored plan, and logs, when Shopify cannot be read", async () => {
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      const { db, shopSettings } = endedDb();
      const admin = {
        graphql: vi.fn(async () => {
          throw new Error("Shopify unavailable");
        }),
      };

      const response = await gate(db, admin);
      expect((response as Response).status).toBe(403);
      expect(await (response as Response).text()).toContain(
        "set to end with its billing period",
      );
      expect(shopSettings.updateMany).not.toHaveBeenCalled();
      expect(error).toHaveBeenCalledWith(
        "[billing] reading an ended plan again failed:",
        "Error: Shopify unavailable",
        { shopId: SHOP_ID },
      );
    });

    it("stops waiting for Shopify after the time limit and decides on the stored plan", async () => {
      vi.useFakeTimers();
      try {
        const error = vi.spyOn(console, "error").mockImplementation(() => {});
        const { db, shopSettings } = endedDb();
        const admin = { graphql: vi.fn(() => new Promise(() => {})) };

        let settled = false;
        const decided = gate(db, admin).finally(() => {
          settled = true;
        });
        await vi.advanceTimersByTimeAsync(ENDED_PLAN_READ_TIMEOUT_MS - 1);
        expect(settled).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(settled).toBe(true);

        const response = await decided;
        expect((response as Response).status).toBe(403);
        expect(shopSettings.updateMany).not.toHaveBeenCalled();
        expect(error).toHaveBeenCalledWith(
          "[billing] reading an ended plan again failed:",
          `Error: timed out after ${ENDED_PLAN_READ_TIMEOUT_MS} ms`,
          { shopId: SHOP_ID },
        );
      } finally {
        vi.useRealTimers();
      }
    });

    it("keeps the stored plan when it changed while Shopify was read (R212-1)", async () => {
      const info = vi.spyOn(console, "info").mockImplementation(() => {});
      const updateMany = vi.fn(async () => ({ count: 0 }));
      const { db, shopSettings } = endedDb(updateMany);

      const response = await gate(db, fakeAdmin([]));
      expect((response as Response).status).toBe(403);
      expect(await (response as Response).text()).toContain(
        "set to end with its billing period",
      );
      expect(updateMany).toHaveBeenCalledTimes(1);
      expect(shopSettings.update).not.toHaveBeenCalled();
      expect(info).toHaveBeenCalledWith(
        "[billing] the stored plan changed while the gate read it again; keeping the stored plan",
        { shopId: SHOP_ID },
      );
    });

    it("keeps the stored plan when only its trial end changed while Shopify was read (S277-1)", async () => {
      vi.spyOn(console, "info").mockImplementation(() => {});
      const row: SettingsRow = { ...endedPlan, trialEndsAt: null };
      const { db } = rowDb(row);
      const laterTrialEnd = new Date("2027-01-15T00:00:00Z");
      const admin = {
        graphql: vi.fn(async () => {
          // Another request stores a trial end while this one waits.
          row.trialEndsAt = laterTrialEnd;
          return fakeAdmin([adminSubscription()]).graphql();
        }),
      };

      expect(((await gate(db, admin)) as Response).status).toBe(403);
      expect(row).toMatchObject({ ...endedPlan, trialEndsAt: laterTrialEnd });
    });

    it("makes a client from a function only when the plan has to be read again", async () => {
      const makeAdmin = vi.fn(async () => fakeAdmin([adminSubscription()]));

      const renewing = fakeDb({
        findUnique: vi.fn(async () => ({
          subscriptionActive: true,
          subscriptionPlan: "growth",
          subscriptionEndsAt: null,
          trialEndsAt: null,
        })),
      });
      expect(await gate(renewing.db, makeAdmin)).toBe("allowed");
      const none = fakeDb({ findUnique: vi.fn(async () => null) });
      expect(await gate(none.db, makeAdmin)).toBeInstanceOf(Response);
      expect(makeAdmin).not.toHaveBeenCalled();

      expect(await gate(endedDb().db, makeAdmin)).toBe("allowed");
      expect(makeAdmin).toHaveBeenCalledTimes(1);
    });

    it("shares one read of Shopify among a shop's requests in flight (R212-3)", async () => {
      vi.useFakeTimers();
      try {
        vi.spyOn(console, "error").mockImplementation(() => {});
        const admin = { graphql: vi.fn(() => new Promise(() => {})) };

        const decided = Promise.all(
          Array.from({ length: 20 }, () => gate(endedDb().db, admin)),
        );
        await vi.advanceTimersByTimeAsync(ENDED_PLAN_READ_TIMEOUT_MS);

        for (const response of await decided) {
          expect((response as Response).status).toBe(403);
        }
        expect(admin.graphql).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it("decides on the stored plan without reading Shopify for a while after a failed read (R212-3)", async () => {
      vi.useFakeTimers();
      try {
        const error = vi.spyOn(console, "error").mockImplementation(() => {});
        const admin = {
          graphql: vi.fn(async () => {
            throw new Error("Shopify unavailable");
          }),
        };

        for (let request = 0; request < 20; request += 1) {
          const response = await gate(endedDb().db, admin);
          expect((response as Response).status).toBe(403);
        }
        expect(admin.graphql).toHaveBeenCalledTimes(1);
        expect(error).toHaveBeenCalledTimes(1);

        await vi.advanceTimersByTimeAsync(ENDED_PLAN_READ_PAUSE_MS - 1);
        await gate(endedDb().db, admin);
        expect(admin.graphql).toHaveBeenCalledTimes(1);

        await vi.advanceTimersByTimeAsync(1);
        const renewed = fakeAdmin([adminSubscription()]);
        expect(await gate(endedDb().db, renewed)).toBe("allowed");
        expect(renewed.graphql).toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    it("pauses after a read that ran out of time, and reads again once it lands (R212-3)", async () => {
      vi.useFakeTimers();
      try {
        vi.spyOn(console, "error").mockImplementation(() => {});
        let answer: (value: unknown) => void = () => {};
        const slow = {
          graphql: vi.fn(
            () =>
              new Promise((resolve) => {
                answer = resolve;
              }),
          ),
        };

        const first = gate(endedDb().db, slow);
        await vi.advanceTimersByTimeAsync(ENDED_PLAN_READ_TIMEOUT_MS);
        expect(((await first) as Response).status).toBe(403);
        expect(((await gate(endedDb().db, slow)) as Response).status).toBe(403);
        expect(slow.graphql).toHaveBeenCalledTimes(1);

        // The late answer is stored (R212-1) and ends the pause.
        answer({
          json: async () => ({
            data: { currentAppInstallation: { activeSubscriptions: [] } },
          }),
        });
        await vi.advanceTimersByTimeAsync(0);
        const again = fakeAdmin([adminSubscription()]);
        expect(await gate(endedDb().db, again)).toBe("allowed");
        expect(again.graphql).toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    it("pauses no one when a request cannot make its own client (R244-1, R244-4)", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const noSession = vi.fn(async () => {
        throw new Error("no offline session");
      });
      const throwsAtOnce = vi.fn(() => {
        throw new Error("builder threw");
      }) as unknown as () => Promise<never>;
      const unauthorized = vi.fn(async () => {
        throw new Response(null, { status: 401 });
      });

      for (const failing of [noSession, throwsAtOnce, unauthorized]) {
        expect(((await gate(endedDb().db, failing)) as Response).status).toBe(
          403,
        );
        // The next request, with a client that works, still asks Shopify.
        const renewed = fakeAdmin([adminSubscription()]);
        expect(await gate(endedDb().db, renewed)).toBe("allowed");
        expect(renewed.graphql).toHaveBeenCalled();
      }
    });

    const httpError = (code: number) =>
      new HttpResponseError({
        message: `Received an error response (${code}) from Shopify`,
        code,
        statusText: "",
      });

    it.each([
      [
        "a 401 Response (embedded client)",
        () => new Response(null, { status: 401 }),
      ],
      [
        "a 403 Response (embedded client)",
        () => new Response(null, { status: 403 }),
      ],
      ["a 401 HttpResponseError (offline POS client)", () => httpError(401)],
    ])(
      "pauses no one when Shopify refuses the request's session with %s (R244-1, R299-3)",
      async (_, refusal) => {
        vi.spyOn(console, "error").mockImplementation(() => {});
        const rejected = {
          graphql: vi.fn(async () => {
            throw refusal();
          }),
        };

        expect(((await gate(endedDb().db, rejected)) as Response).status).toBe(
          403,
        );
        const renewed = fakeAdmin([adminSubscription()]);
        expect(await gate(endedDb().db, renewed)).toBe("allowed");
      },
    );

    it.each([
      [
        "a 503 Response (embedded client)",
        () => new Response(null, { status: 503 }),
      ],
      [
        "a 429 Response (embedded client)",
        () => new Response(null, { status: 429 }),
      ],
      ["a 503 HttpResponseError (offline POS client)", () => httpError(503)],
    ])(
      "pauses the shop's reads when Shopify is down or throttling, shown by %s (R299-1)",
      async (_, failure) => {
        vi.spyOn(console, "error").mockImplementation(() => {});
        const down = {
          graphql: vi.fn(async () => {
            throw failure();
          }),
        };

        expect(((await gate(endedDb().db, down)) as Response).status).toBe(403);
        const next = fakeAdmin([adminSubscription()]);
        expect(((await gate(endedDb().db, next)) as Response).status).toBe(403);
        expect(next.graphql).not.toHaveBeenCalled();
      },
    );

    it("answers within the time limit when the client is never made, and pauses no one (R299-2)", async () => {
      vi.useFakeTimers();
      try {
        vi.spyOn(console, "error").mockImplementation(() => {});
        const neverBuilt = vi.fn(() => new Promise<never>(() => {}));

        const first = gate(endedDb().db, neverBuilt);
        await vi.advanceTimersByTimeAsync(ENDED_PLAN_READ_TIMEOUT_MS);
        expect(((await first) as Response).status).toBe(403);

        // The next request makes its own client and asks Shopify.
        const renewed = fakeAdmin([adminSubscription()]);
        expect(await gate(endedDb().db, renewed)).toBe("allowed");
        expect(renewed.graphql).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it("lets a late failure of an abandoned client end only its own read (R299-6)", async () => {
      vi.useFakeTimers();
      try {
        vi.spyOn(console, "error").mockImplementation(() => {});
        let failBuild: (error: Error) => void = () => {};
        const slowBuilder = vi.fn(
          () =>
            new Promise<never>((_, reject) => {
              failBuild = reject;
            }),
        );
        // No client in time: the first read is dropped, a second one starts.
        const first = gate(endedDb().db, slowBuilder);
        await vi.advanceTimersByTimeAsync(ENDED_PLAN_READ_TIMEOUT_MS);
        await first;
        const newer = { graphql: vi.fn(() => new Promise(() => {})) };
        const second = gate(endedDb().db, newer);
        await vi.advanceTimersByTimeAsync(0);

        // The first client fails now: the second read stays the shared one.
        failBuild(new Error("no offline session"));
        await vi.advanceTimersByTimeAsync(0);
        const joinerAdmin = fakeAdmin([adminSubscription()]);
        const joiner = gate(endedDb().db, joinerAdmin);
        await vi.advanceTimersByTimeAsync(ENDED_PLAN_READ_TIMEOUT_MS);
        await second;
        expect(((await joiner) as Response).status).toBe(403);
        expect(joinerAdmin.graphql).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    it("makes the client once for requests that arrive together (R299-4, R299-5)", async () => {
      vi.useFakeTimers();
      try {
        let built: (admin: unknown) => void = () => {};
        const builder = vi.fn(
          () =>
            new Promise((resolve) => {
              built = resolve;
            }),
        );

        const requests = Array.from({ length: 5 }, () =>
          gate(endedDb().db, builder),
        );
        await vi.advanceTimersByTimeAsync(100);
        const admin = fakeAdmin([adminSubscription()]);
        built(admin);

        expect(await Promise.all(requests)).toEqual(Array(5).fill("allowed"));
        expect(builder).toHaveBeenCalledTimes(1);
        expect(admin.graphql).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it("keeps each shop's read and pause to that shop (R244-2)", async () => {
      vi.useFakeTimers();
      try {
        vi.spyOn(console, "error").mockImplementation(() => {});
        const otherShop = (admin: unknown) => {
          const { db } = endedDb();
          const scoped = {
            ...db,
            authority: { shopId: "shop-b", myshopifyDomain: "b.myshopify.com" },
          } as unknown as TenantDb;
          return gate(scoped, admin);
        };
        const hanging = { graphql: vi.fn(() => new Promise(() => {})) };

        // Shop A's read is in flight: shop B starts its own.
        const shopA = gate(endedDb().db, hanging);
        const renewedB = fakeAdmin([adminSubscription()]);
        expect(await otherShop(renewedB)).toBe("allowed");
        expect(renewedB.graphql).toHaveBeenCalledTimes(1);

        // Shop A's read times out and pauses shop A only.
        await vi.advanceTimersByTimeAsync(ENDED_PLAN_READ_TIMEOUT_MS);
        expect(((await shopA) as Response).status).toBe(403);
        const againB = fakeAdmin([adminSubscription()]);
        expect(await otherShop(againB)).toBe("allowed");
        expect(againB.graphql).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it("pauses for 30 seconds from the failure, however many waiters time out later (R244-2, R244-3)", async () => {
      expect(ENDED_PLAN_READ_PAUSE_MS).toBe(30_000);
      vi.useFakeTimers();
      try {
        vi.spyOn(console, "error").mockImplementation(() => {});
        let fail: (error: Error) => void = () => {};
        const hanging = {
          graphql: vi.fn(
            () =>
              new Promise((_, reject) => {
                fail = reject;
              }),
          ),
        };

        const first = gate(endedDb().db, hanging);
        await vi.advanceTimersByTimeAsync(4_900);
        // Joins the read in flight; its own time-out comes at 9.9 s.
        const joiner = gate(endedDb().db, hanging);
        await vi.advanceTimersByTimeAsync(100);
        expect(((await first) as Response).status).toBe(403); // pause from 5 s
        await vi.advanceTimersByTimeAsync(4_900);
        expect(((await joiner) as Response).status).toBe(403);
        expect(hanging.graphql).toHaveBeenCalledTimes(1);

        // 35 s: the pause that began at 5 s is over.
        await vi.advanceTimersByTimeAsync(25_100);
        const renewed = fakeAdmin([adminSubscription()]);
        expect(await gate(endedDb().db, renewed)).toBe("allowed");

        // The old read failing late starts no new pause.
        fail(new Error("Shopify unavailable"));
        await vi.advanceTimersByTimeAsync(0);
        const after = fakeAdmin([adminSubscription()]);
        expect(await gate(endedDb().db, after)).toBe("allowed");
        expect(after.graphql).toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    it("lets only the shop's current read end its entry (R244-2)", async () => {
      vi.useFakeTimers();
      try {
        vi.spyOn(console, "error").mockImplementation(() => {});
        let answerOld: (value: unknown) => void = () => {};
        const old = {
          graphql: vi.fn(
            () =>
              new Promise((resolve) => {
                answerOld = resolve;
              }),
          ),
        };
        // The old read times out (pause), the pause ends, a newer read starts.
        const first = gate(endedDb().db, old);
        await vi.advanceTimersByTimeAsync(ENDED_PLAN_READ_TIMEOUT_MS);
        await first;
        await vi.advanceTimersByTimeAsync(ENDED_PLAN_READ_PAUSE_MS);
        const newer = { graphql: vi.fn(() => new Promise(() => {})) };
        const second = gate(endedDb().db, newer);
        await vi.advanceTimersByTimeAsync(0);

        // The old read lands now: the newer read stays the shared one.
        answerOld({
          json: async () => ({
            data: { currentAppInstallation: { activeSubscriptions: [] } },
          }),
        });
        await vi.advanceTimersByTimeAsync(0);
        const joinerAdmin = fakeAdmin([adminSubscription()]);
        const joiner = gate(endedDb().db, joinerAdmin);
        await vi.advanceTimersByTimeAsync(ENDED_PLAN_READ_TIMEOUT_MS);
        await second;
        expect(((await joiner) as Response).status).toBe(403);
        expect(joinerAdmin.graphql).not.toHaveBeenCalled();
        expect(newer.graphql).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it("does not read Shopify for a shop that has no plan", async () => {
      const admin = fakeAdmin([adminSubscription()]);
      for (const row of [{ subscriptionActive: false }, null]) {
        const { db } = fakeDb({ findUnique: vi.fn(async () => row) });
        expect(await gate(db, admin)).toBeInstanceOf(Response);
      }
      expect(admin.graphql).not.toHaveBeenCalled();
    });
  });

  it("refuses with a 403 when the snapshot has no active plan or no row", async () => {
    for (const row of [{ subscriptionActive: false }, null]) {
      const { db } = fakeDb({ findUnique: vi.fn(async () => row) });
      const response = await outcome(db);
      expect(response).toBeInstanceOf(Response);
      expect((response as Response).status).toBe(403);
      expect(await (response as Response).text()).toBe(
        "An active ProPo plan is required for this feature. You can choose a plan from Billing.",
      );
    }
  });
});

describe("requireCapability", () => {
  it("allows a capability the plan includes", () => {
    expect(() =>
      requireCapability(onEssentials, "core.purchase_orders"),
    ).not.toThrow();
  });

  it("denies a capability the plan does not include with a 403", async () => {
    const response = await denial(() =>
      requireCapability(onEssentials, "forecast.smart"),
    );
    expect(response.status).toBe(403);
    expect(await response.text()).toBe(
      "Your current ProPo plan does not include this feature. You can change your plan from Billing.",
    );
  });

  it("denies core capabilities without an active subscription", async () => {
    const response = await denial(() =>
      requireCapability(
        { state: "no_subscription", catalogVersion: PLAN_CATALOG_VERSION },
        "core.purchase_orders",
      ),
    );
    expect(response.status).toBe(403);
    expect(await response.text()).toBe(
      "An active ProPo plan is required for this feature. You can choose a plan from Billing.",
    );
  });

  it("produces a denial the app error boundary shows to the merchant", async () => {
    const response = await denial(() =>
      requireCapability(onEssentials, "forecast.smart"),
    );
    const message = await response.text();

    expect(
      describeRouteError(new ErrorResponseImpl(response.status, "", message)),
    ).toEqual({ status: 403, title: "Access not available", message });
  });

  it("denies everything on an unrecognized plan", async () => {
    const response = await denial(() =>
      requireCapability(
        {
          state: "unrecognized_plan",
          catalogVersion: PLAN_CATALOG_VERSION,
          subscription: { ...record, name: "Legacy Gold", planHandle: null },
        },
        "core.replenishment",
      ),
    );
    expect(response.status).toBe(403);
  });
});

describe("requireCapabilityToRead (records stay readable without a plan)", () => {
  it("lets a shop with no active plan, or an unrecognized one, read its records", () => {
    for (const entitlements of [
      { state: "no_subscription", catalogVersion: PLAN_CATALOG_VERSION },
      {
        state: "unrecognized_plan",
        catalogVersion: PLAN_CATALOG_VERSION,
        subscription: { ...record, name: "Legacy Gold", planHandle: null },
      },
    ] satisfies ShopEntitlements[]) {
      expect(() => requireCapabilityToRead(entitlements, "core.replenishment")).not.toThrow();
    }
  });

  it("allows a capability the active plan includes", () => {
    expect(() => requireCapabilityToRead(onEssentials, "core.replenishment")).not.toThrow();
  });

  it("still refuses a capability the active plan leaves out", async () => {
    const response = await denial(() => requireCapabilityToRead(onEssentials, "forecast.smart"));
    expect(response.status).toBe(403);
  });
});

describe("requireCapabilityToStart (R228-1)", () => {
  async function refusal(db: TenantDb) {
    try {
      await requireCapabilityToStart(db, onEssentials, "core.replenishment");
      return "allowed";
    } catch (thrown) {
      if (thrown instanceof Response) return thrown;
      throw thrown;
    }
  }

  it("refuses an action while the shop is over its plan's limits, marked as such", async () => {
    const { db } = fakeDb({});
    (
      db as unknown as {
        shopifyLocationFact: { count: ReturnType<typeof vi.fn> };
      }
    ).shopifyLocationFact.count.mockResolvedValue(2);

    const response = (await refusal(db)) as Response;
    expect(response.status).toBe(403);
    expect(response.headers.get(PLAN_REFUSAL_HEADER)).toBe("over_limit");
    expect(await response.text()).toBe(
      "Over the Essentials plan: 2 active locations (1 included). To start new work, change the plan in Billing, or deactivate a location in Shopify.",
    );
  });

  it("allows it within the limits", async () => {
    const { db } = fakeDb({});
    expect(await refusal(db)).toBe("allowed");
  });

  it("refuses a capability the plan lacks before counting anything", async () => {
    const { db } = fakeDb({});
    await expect(
      requireCapabilityToStart(db, onEssentials, "forecast.smart"),
    ).rejects.toBeInstanceOf(Response);
    expect(
      (
        db as unknown as {
          shopifyLocationFact: { count: ReturnType<typeof vi.fn> };
        }
      ).shopifyLocationFact.count,
    ).not.toHaveBeenCalled();
  });
});

describe("planHasLapsed (R219-6)", () => {
  const hadPlan = (value: boolean) =>
    fakeDb({ findUnique: vi.fn(async () => ({ hadPlan: value })) }).db;

  const partnerApi = () => {
    vi.stubEnv("SHOPIFY_PARTNER_ORG_ID", "1234");
    vi.stubEnv("SHOPIFY_PARTNER_API_ACCESS_TOKEN", "fixture");
    vi.stubEnv("SHOPIFY_APP_GID", "gid://shopify/App/1");
  };

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("is true once Shopify's record shows no plan for a shop that had one", async () => {
    partnerApi();
    expect(await planHasLapsed(hadPlan(true), NO_PLAN_SNAPSHOT)).toBe(true);
    expect(await planHasLapsed(hadPlan(false), NO_PLAN_SNAPSHOT)).toBe(false);
  });

  it("is false while a subscription outside the catalog is active", async () => {
    partnerApi();
    expect(
      await planHasLapsed(hadPlan(true), {
        ...NO_PLAN_SNAPSHOT,
        subscriptionPlan: "legacy-gold",
      }),
    ).toBe(false);
  });

  it("is false for an active snapshot and for a shop without settings", async () => {
    partnerApi();
    expect(
      await planHasLapsed(hadPlan(true), {
        ...NO_PLAN_SNAPSHOT,
        subscriptionActive: true,
        subscriptionPlan: "growth",
      }),
    ).toBe(false);
    expect(await planHasLapsed(hadPlan(true), null)).toBe(false);
  });

  it("is false when no plan was read from a source that may not list it (R-195)", async () => {
    expect(await planHasLapsed(hadPlan(true), NO_PLAN_SNAPSHOT)).toBe(false);
  });

  it("is false, and does not throw, with incomplete Partner API settings", async () => {
    vi.stubEnv("SHOPIFY_PARTNER_ORG_ID", "1234");
    expect(await planHasLapsed(hadPlan(true), NO_PLAN_SNAPSHOT)).toBe(false);
  });
});

describe("persistEntitlementSnapshot", () => {
  const snapshot = {
    subscriptionActive: true,
    subscriptionPlan: "growth",
    subscriptionEndsAt: null,
    trialEndsAt: null,
  };

  it("creates the settings row when none exists", async () => {
    const { db, shopSettings } = fakeDb({});
    await persistEntitlementSnapshot(db, snapshot);

    expect(shopSettings.create).toHaveBeenCalledWith({
      data: { shop: SHOP_DOMAIN, ...snapshot, hadPlan: true },
    });
    expect(shopSettings.update).not.toHaveBeenCalled();
  });

  it("updates an existing row whose snapshot differs", async () => {
    const { db, shopSettings } = fakeDb({
      findUnique: vi.fn(async () => ({
        subscriptionActive: false,
        subscriptionPlan: null,
      })),
    });
    await persistEntitlementSnapshot(db, snapshot);

    expect(shopSettings.update).toHaveBeenCalledWith({
      where: { shop: SHOP_DOMAIN },
      data: { ...snapshot, hadPlan: true },
    });
    expect(shopSettings.create).not.toHaveBeenCalled();
  });

  it("remembers that a plan which has ended was there (hadPlan)", async () => {
    // Stored before `hadPlan` existed, so the row itself does not say so.
    const { db, shopSettings } = fakeDb({
      findUnique: vi.fn(async () => ({ ...snapshot })),
    });
    await persistEntitlementSnapshot(db, NO_PLAN_SNAPSHOT);

    expect(shopSettings.update).toHaveBeenCalledWith({
      where: { shop: SHOP_DOMAIN },
      data: { ...NO_PLAN_SNAPSHOT, hadPlan: true },
    });
  });

  it("does not claim a plan for a shop that never had one", async () => {
    const { db, shopSettings } = fakeDb({});
    await persistEntitlementSnapshot(db, NO_PLAN_SNAPSHOT);

    expect(shopSettings.create).toHaveBeenCalledWith({
      data: { shop: SHOP_DOMAIN, ...NO_PLAN_SNAPSHOT },
    });
  });

  it("writes nothing when the stored snapshot is already current", async () => {
    const { db, shopSettings } = fakeDb({
      findUnique: vi.fn(async () => ({ ...snapshot })),
    });
    await persistEntitlementSnapshot(db, snapshot);

    expect(shopSettings.create).not.toHaveBeenCalled();
    expect(shopSettings.update).not.toHaveBeenCalled();
  });

  it("falls back to an update when a concurrent request created the row (P2002)", async () => {
    const { db, shopSettings } = fakeDb({
      create: vi.fn(async () => {
        throw uniqueViolation();
      }),
    });

    await expect(
      persistEntitlementSnapshot(db, snapshot),
    ).resolves.toBeUndefined();
    expect(shopSettings.create).toHaveBeenCalledTimes(1);
    expect(shopSettings.update).toHaveBeenCalledTimes(1);
    expect(shopSettings.update).toHaveBeenCalledWith({
      where: { shop: SHOP_DOMAIN },
      data: { ...snapshot, hadPlan: true },
    });
  });

  it("rethrows create failures that are not unique violations", async () => {
    const failure = new Prisma.PrismaClientKnownRequestError("timed out", {
      code: "P2024",
      clientVersion: "test",
    });
    const { db, shopSettings } = fakeDb({
      create: vi.fn(async () => {
        throw failure;
      }),
    });

    await expect(persistEntitlementSnapshot(db, snapshot)).rejects.toBe(
      failure,
    );
    expect(shopSettings.update).not.toHaveBeenCalled();
  });

  it("accepts a lost update when a concurrent request stored the same snapshot", async () => {
    const stale = { subscriptionActive: false, subscriptionPlan: null };
    const { db, shopSettings } = fakeDb({
      findUnique: vi
        .fn()
        .mockResolvedValueOnce(stale)
        .mockResolvedValueOnce({ ...snapshot }),
      update: vi.fn(async () => {
        throw writeConflict();
      }),
    });

    await expect(
      persistEntitlementSnapshot(db, snapshot),
    ).resolves.toBeUndefined();
    expect(shopSettings.update).toHaveBeenCalledTimes(1);
    expect(shopSettings.findUnique).toHaveBeenCalledTimes(2);
  });

  it("passes a lost update on when the stored snapshot is a different one", async () => {
    const stale = { subscriptionActive: false, subscriptionPlan: null };
    const failure = writeConflict();
    const { db } = fakeDb({
      findUnique: vi.fn().mockResolvedValueOnce(stale).mockResolvedValueOnce({
        subscriptionActive: true,
        subscriptionPlan: "pro",
      }),
      update: vi.fn(async () => {
        throw failure;
      }),
    });

    await expect(persistEntitlementSnapshot(db, snapshot)).rejects.toBe(
      failure,
    );
  });

  it("accepts a lost update after a concurrent create as well", async () => {
    const { db, shopSettings } = fakeDb({
      findUnique: vi
        .fn()
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ ...snapshot }),
      create: vi.fn(async () => {
        throw uniqueViolation();
      }),
      update: vi.fn(async () => {
        throw writeConflict();
      }),
    });

    await expect(
      persistEntitlementSnapshot(db, snapshot),
    ).resolves.toBeUndefined();
    expect(shopSettings.create).toHaveBeenCalledTimes(1);
    expect(shopSettings.update).toHaveBeenCalledTimes(1);
  });

  it("rethrows update failures that are not write conflicts without reading again", async () => {
    const failure = new Prisma.PrismaClientKnownRequestError("timed out", {
      code: "P2024",
      clientVersion: "test",
    });
    const { db, shopSettings } = fakeDb({
      findUnique: vi.fn(async () => ({
        subscriptionActive: false,
        subscriptionPlan: null,
      })),
      update: vi.fn(async () => {
        throw failure;
      }),
    });

    await expect(persistEntitlementSnapshot(db, snapshot)).rejects.toBe(
      failure,
    );
    expect(shopSettings.findUnique).toHaveBeenCalledTimes(1);
  });
});

describe("getShopEntitlements", () => {
  it("resolves the active plan and stores its handle", async () => {
    const { db, shopSettings } = fakeDb({});
    const entitlements = await getShopEntitlements({
      admin: fakeAdmin([adminSubscription()]),
      db,
    });

    expect(entitlements.state === "active" && entitlements.plan.handle).toBe(
      "growth",
    );
    expect(shopSettings.create).toHaveBeenCalledWith({
      data: {
        shop: SHOP_DOMAIN,
        subscriptionActive: true,
        subscriptionPlan: "growth",
        subscriptionEndsAt: null,
        trialEndsAt: null,
        hadPlan: true,
      },
    });
  });

  it("stores the trial end while the trial runs and clears it on the first read after", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-11-10T00:00:00Z"));
      const stored = {
        subscriptionActive: true,
        subscriptionPlan: "growth",
        subscriptionEndsAt: null,
        trialEndsAt: null as Date | null,
      };
      const { db, shopSettings } = fakeDb({
        findUnique: vi.fn(async () => stored),
      });
      const admin = fakeAdmin([adminSubscription()]);

      await getShopEntitlements({ admin, db });
      // Created 1 Nov with 14 trial days.
      expect(shopSettings.update).toHaveBeenLastCalledWith({
        where: { shop: SHOP_DOMAIN },
        data: {
          ...stored,
          trialEndsAt: new Date("2026-11-15T00:00:00Z"),
          hadPlan: true,
        },
      });

      stored.trialEndsAt = new Date("2026-11-15T00:00:00Z");
      vi.setSystemTime(new Date("2026-11-15T00:00:01Z"));
      await getShopEntitlements({ admin, db });
      expect(shopSettings.update).toHaveBeenLastCalledWith({
        where: { shop: SHOP_DOMAIN },
        data: { ...stored, trialEndsAt: null, hadPlan: true },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("writes nothing on a second read of a shop whose trial is running (S277-1)", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-11-10T00:00:00Z"));
      const { db, shopSettings } = rowDb({
        subscriptionActive: true,
        subscriptionPlan: "growth",
        subscriptionEndsAt: null,
        trialEndsAt: null,
      });
      const admin = fakeAdmin([adminSubscription()]);

      await getShopEntitlements({ admin, db });
      await getShopEntitlements({ admin, db });
      expect(shopSettings.update).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("clears a stored plan when no subscription is active", async () => {
    const { db, shopSettings } = fakeDb({
      findUnique: vi.fn(async () => ({
        subscriptionActive: true,
        subscriptionPlan: "growth",
      })),
    });
    const entitlements = await getShopEntitlements({
      admin: fakeAdmin([adminSubscription({ status: "CANCELLED" })]),
      db,
    });

    expect(entitlements.state).toBe("no_subscription");
    expect(shopSettings.update).toHaveBeenCalledWith({
      where: { shop: SHOP_DOMAIN },
      data: {
        subscriptionActive: false,
        subscriptionPlan: null,
        subscriptionEndsAt: null,
        trialEndsAt: null,
        hadPlan: true,
      },
    });
  });

  it("fails closed and logs an unknown plan without the shop domain", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { db, shopSettings } = fakeDb({});
    const entitlements = await getShopEntitlements({
      admin: fakeAdmin([
        adminSubscription({
          name: "Legacy Gold",
          lineItems: [
            {
              plan: {
                pricingDetails: {
                  __typename: "AppRecurringPricing",
                  interval: "EVERY_30_DAYS",
                  planHandle: "legacy-gold",
                  price: { amount: "49.0", currencyCode: "USD" },
                  discount: null,
                },
              },
            },
          ],
        }),
      ]),
      db,
    });

    expect(entitlements.state).toBe("unrecognized_plan");
    expect(shopSettings.create).toHaveBeenCalledWith({
      data: {
        shop: SHOP_DOMAIN,
        subscriptionActive: false,
        subscriptionPlan: "legacy-gold",
        subscriptionEndsAt: null,
        trialEndsAt: null,
      },
    });
    expect(warn).toHaveBeenCalledTimes(1);
    const logged = JSON.stringify(warn.mock.calls[0]);
    expect(logged).toContain(SHOP_ID);
    expect(logged).toContain("Legacy Gold");
    expect(logged).not.toContain(SHOP_DOMAIN);
  });

  it("does not persist anything when Shopify returns no app installation", async () => {
    const { db, shopSettings } = fakeDb({});
    await expect(
      getShopEntitlements({ admin: fakeAdmin(null), db }),
    ).rejects.toThrow(/currentAppInstallation/);

    expect(shopSettings.findUnique).not.toHaveBeenCalled();
    expect(shopSettings.create).not.toHaveBeenCalled();
    expect(shopSettings.update).not.toHaveBeenCalled();
  });
});

describe("refreshPlanSnapshotAfterAuth", () => {
  const GROWTH = {
    subscriptionActive: true,
    subscriptionPlan: "growth",
    subscriptionEndsAt: null,
    trialEndsAt: null,
  };
  const NO_PLAN = {
    subscriptionActive: false,
    subscriptionPlan: null,
    subscriptionEndsAt: null,
    trialEndsAt: null,
  };

  /** As stored once the shop has had a plan. */
  const HAD_PLAN = { hadPlan: true };

  /** A settings row that remembers what was written to it, in order. */
  function storedPlan(initial: typeof GROWTH | typeof NO_PLAN) {
    let row: EntitlementSnapshot = { ...initial };
    const writes: Array<typeof row> = [];
    const { db } = fakeDb({
      findUnique: vi.fn(async () => ({ ...row })),
      update: vi.fn(async ({ data }) => {
        row = { ...data };
        writes.push({ ...data });
        return {};
      }),
    });
    return { db, writes, current: () => row };
  }

  const failingAdmin = (error: unknown = new Error("Shopify unavailable")) => ({
    graphql: vi.fn(async () => {
      throw error;
    }),
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("clears the plan kept from before the uninstall, then stores what Shopify reports", async () => {
    const plan = storedPlan(GROWTH);
    await refreshPlanSnapshotAfterAuth({
      admin: fakeAdmin([adminSubscription()]),
      db: plan.db,
      reactivated: true,
    });

    // Cleared before the read, so a parallel request cannot pass the gate on
    // the old plan while Shopify is being read; the read then restores it.
    expect(plan.writes).toEqual([
      { ...NO_PLAN, ...HAD_PLAN },
      { ...GROWTH, ...HAD_PLAN },
    ]);
  });

  it("leaves a reactivated shop without a plan when Shopify lists none", async () => {
    const plan = storedPlan(GROWTH);
    await refreshPlanSnapshotAfterAuth({
      admin: fakeAdmin([]),
      db: plan.db,
      reactivated: true,
    });

    expect(plan.current()).toEqual({ ...NO_PLAN, ...HAD_PLAN });
  });

  it("keeps an active plan on an ordinary login without writing", async () => {
    const plan = storedPlan(GROWTH);
    await refreshPlanSnapshotAfterAuth({
      admin: fakeAdmin([adminSubscription()]),
      db: plan.db,
      reactivated: false,
    });

    expect(plan.writes).toEqual([]);
  });

  it("keeps a reactivated shop cleared when Shopify cannot be read, and does not throw", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const plan = storedPlan(GROWTH);
    await expect(
      refreshPlanSnapshotAfterAuth({
        admin: failingAdmin(),
        db: plan.db,
        reactivated: true,
      }),
    ).resolves.toBeUndefined();

    expect(plan.current()).toEqual({ ...NO_PLAN, ...HAD_PLAN });
    const logged = JSON.stringify(error.mock.calls);
    expect(logged).toContain("Shopify unavailable");
    expect(logged).toContain(SHOP_ID);
    expect(logged).not.toContain(SHOP_DOMAIN);
  });

  it("leaves the row alone when Shopify cannot be read on an ordinary login", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const plan = storedPlan(GROWTH);
    await refreshPlanSnapshotAfterAuth({
      admin: failingAdmin(),
      db: plan.db,
      reactivated: false,
    });

    expect(plan.writes).toEqual([]);
  });

  it("tries the read once more after a failure", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const plan = storedPlan(GROWTH);
    const working = fakeAdmin([adminSubscription()]);
    const admin = {
      graphql: vi
        .fn()
        .mockRejectedValueOnce(new Error("Shopify unavailable"))
        .mockImplementation(working.graphql),
    };
    await refreshPlanSnapshotAfterAuth({
      admin,
      db: plan.db,
      reactivated: true,
    });

    expect(admin.graphql).toHaveBeenCalledTimes(2);
    expect(plan.current()).toEqual({ ...GROWTH, ...HAD_PLAN });
  });

  it("gives up on a read that does not answer in time", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const plan = storedPlan(GROWTH);
    const admin = { graphql: vi.fn(() => new Promise<never>(() => {})) };

    const done = refreshPlanSnapshotAfterAuth({
      admin,
      db: plan.db,
      reactivated: true,
      timeoutMs: 1_000,
    });
    await vi.advanceTimersByTimeAsync(2_000);

    await expect(done).resolves.toBeUndefined();
    expect(admin.graphql).toHaveBeenCalledTimes(2);
    expect(plan.current()).toEqual({ ...NO_PLAN, ...HAD_PLAN });
  });

  it("logs the HTTP status the Shopify library throws", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const plan = storedPlan(NO_PLAN);
    await refreshPlanSnapshotAfterAuth({
      admin: failingAdmin(new Response("", { status: 503 })),
      db: plan.db,
      reactivated: false,
    });

    expect(JSON.stringify(error.mock.calls)).toContain("HTTP 503");
  });

  it("fails the install when the stale plan cannot be cleared", async () => {
    const { db } = fakeDb({
      findUnique: vi.fn(async () => GROWTH),
      update: vi.fn(async () => {
        throw new Error("database unavailable");
      }),
    });
    const admin = fakeAdmin([adminSubscription()]);

    await expect(
      refreshPlanSnapshotAfterAuth({ admin, db, reactivated: true }),
    ).rejects.toThrow("database unavailable");
    expect(admin.graphql).not.toHaveBeenCalled();
  });
});
