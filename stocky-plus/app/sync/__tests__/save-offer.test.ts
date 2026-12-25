/**
 * The save offer against PostgreSQL: what a store can accept, which credits
 * the worker sends and when it sends one again, and what erasure keeps.
 * Shopify is a fake that records every credit it was asked for.
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { PrismaClient } from "@prisma/client";
import { PartnerApiError } from "../../billing/partner-api.server";
import type {
  CreateCreditResult,
  CreditEvent,
  CreditEventType,
} from "../../billing/partner-credits.server";
import type { BilledSubscription } from "../../billing/save-offer";
import {
  acceptSaveOffer,
  closeSaveOffersForErasure,
  readSaveOfferState,
} from "../../billing/save-offer.server";
import {
  claimDueSaveOffers,
  processSaveOffer,
  runSaveOfferPass,
  type SaveOfferDeps,
} from "../../billing/save-offer-credits.server";
import {
  defaultControlPlaneRoleName,
  defaultRuntimeRoleName,
} from "../../../scripts/sync-control-plane/roles";
import type { AdminGraphQLClient } from "../../services/shopify-gql.server";
import { getShopEntitlements } from "../../billing/entitlements.server";
import type { TenantDb } from "../../tenant/tenant-db.server";
import { resetControlPlanePrismaForTests } from "../control-plane-db.server";
import { adminWithGrowth } from "./plan-snapshot-fixtures";

vi.mock("../../billing/entitlements.server", async (original) => ({
  ...(await original<typeof import("../../billing/entitlements.server")>()),
  getShopEntitlements: vi.fn(),
}));

const SHOP = "save-offer.myshopify.com";
const DAY_MS = 86_400_000;
const T0 = new Date("2027-01-01T12:00:00Z");
const day = (days: number) => new Date(T0.getTime() + days * DAY_MS);

type Answer = "yes" | "refused" | "denied" | "lost";

/** Shopify's side: the store's bill, and every credit it was asked for. */
class FakeShopify {
  bill: BilledSubscription | null = {
    billingInterval: "EVERY_30_DAYS",
    price: { amount: "79.00", currencyCode: "USD" },
    trialEndsAt: null,
    endsAtPeriodEnd: false,
    cycleStartsAt: day(-10).toISOString(),
  };
  answers: Answer[] = [];
  requests: { shop: string; amount: string; description: string }[] = [];
  events: CreditEvent[] = [];
  eventsFail = false;

  billOn(at: Date) {
    this.bill = { ...this.bill!, cycleStartsAt: at.toISOString() };
  }

  /** Shopify's record of the nth request. */
  record(type: CreditEventType, request = this.requests.length - 1) {
    const { amount, description } = this.requests[request];
    this.events.push({
      type,
      description,
      money: { amount, currencyCode: "USD" },
    });
  }

  deps: SaveOfferDeps = {
    readSubscription: async () => this.bill,
    createCredit: async (input): Promise<CreateCreditResult> => {
      this.requests.push({
        shop: input.shopifyShopId,
        amount: input.amount.amount,
        description: input.description,
      });
      const answer = this.answers.shift() ?? "yes";
      if (answer === "refused") return { created: false, reason: "no funds" };
      if (answer === "denied") {
        throw new PartnerApiError("graphql_error", "Access denied", true);
      }
      if (answer === "lost") {
        throw new PartnerApiError("request_failed", "timed out");
      }
      return { created: true };
    },
    listCreditEvents: async () => {
      if (this.eventsFail) {
        throw new PartnerApiError("http_error", "HTTP 502");
      }
      return this.events;
    },
  };
}

describe("save offer", () => {
  let prisma: PrismaClient;
  let shopify: FakeShopify;
  const db = {
    authority: { shopId: "shop-1", myshopifyDomain: SHOP },
  } as unknown as TenantDb;
  const admin = {
    graphql: async () =>
      new Response(
        JSON.stringify({ data: { shop: { id: "gid://shopify/Shop/5678" } } }),
      ),
  } as unknown as AdminGraphQLClient;

  const accept = (now = T0) => acceptSaveOffer({ admin, db, now });
  const pass = (now: Date) => runSaveOfferPass(shopify.deps, now);
  const offers = () =>
    prisma.saveOffer.findMany({
      orderBy: { tier: "asc" },
      include: { credits: { orderBy: { number: "asc" } } },
    });
  const credits = async () => (await offers()).flatMap((o) => o.credits);

  async function planIs(overrides: object = {}) {
    const actual = await vi.importActual<
      typeof import("../../billing/entitlements")
    >("../../billing/entitlements");
    vi.mocked(getShopEntitlements).mockResolvedValue(
      actual.resolveEntitlements([
        {
          id: "gid://shopify/AppSubscription/1",
          name: "Growth",
          status: "ACTIVE",
          planHandle: "growth",
          createdAt: day(-40).toISOString(),
          trialEndsAt: null,
          currentPeriodEnd: day(20).toISOString(),
          endsAtPeriodEnd: false,
          billingInterval: "EVERY_30_DAYS",
          price: { amount: "79.00", currencyCode: "USD" },
          ...overrides,
        },
      ]),
    );
  }

  beforeAll(async () => {
    process.env.STOCKY_ALLOW_CONTROL_PLANE_URL_FALLBACK = "1";
    await resetControlPlanePrismaForTests();
    prisma = new PrismaClient();
  });
  afterAll(async () => {
    await prisma.$executeRawUnsafe(`TRUNCATE TABLE "SaveOffer" CASCADE`);
    await resetControlPlanePrismaForTests();
    await prisma.$disconnect();
  });
  beforeEach(async () => {
    await prisma.$executeRawUnsafe(`TRUNCATE TABLE "SaveOffer" CASCADE`);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    shopify = new FakeShopify();
    await planIs();
  });

  describe("accepting", () => {
    it("records the first offer and sends nothing yet", async () => {
      expect(await accept()).toBe("accepted");
      expect(await offers()).toMatchObject([
        {
          shopDomain: SHOP,
          tier: 1,
          percentOff: 50,
          billCount: 3,
          shopifyShopId: "5678",
          endedAt: null,
          credits: [],
        },
      ]);
      await pass(day(1));
      expect(shopify.requests).toEqual([]);
    });

    it("takes the same offer once when it is claimed many times at once", async () => {
      const answers = await Promise.all(
        Array.from({ length: 8 }, () => accept()),
      );
      expect(new Set(answers)).toEqual(new Set(["accepted"]));
      expect(await offers()).toHaveLength(1);
    });

    it("offers and shows a store only its own offers (S354-1)", async () => {
      await prisma.saveOffer.create({
        data: {
          shopDomain: "other-store.myshopify.com",
          tier: 1,
          percentOff: 50,
          billCount: 3,
          acceptedAt: T0,
          shopifyShopId: "9999",
          nextCheckAt: day(1),
        },
      });
      const plan = await getShopEntitlements({ admin, db });
      expect(await readSaveOfferState(SHOP, plan, T0)).toMatchObject({
        next: { tier: 1, percentOff: 50 },
        running: null,
      });
      expect(await accept()).toBe("accepted");
      expect(
        await prisma.saveOffer.count({ where: { shopDomain: SHOP } }),
      ).toBe(1);
    });

    it("does not say accepted when the offer could not be stored (S354-4)", async () => {
      // The column holds 32 characters, so PostgreSQL refuses the row.
      const oversized = {
        graphql: async () =>
          Response.json({
            data: { shop: { id: `gid://shopify/Shop/${"9".repeat(40)}` } },
          }),
      } as unknown as AdminGraphQLClient;
      await expect(
        acceptSaveOffer({ admin: oversized, db, now: T0 }),
      ).rejects.toMatchObject({ code: "P2000" });
      expect(await offers()).toEqual([]);
    });

    it("refuses a store whose plan has nothing to offer on", async () => {
      await planIs({ endsAtPeriodEnd: true });
      expect(await accept()).toBe("not_available");
      expect(await offers()).toEqual([]);
    });

    it("gives 25% the second time and nothing the third", async () => {
      await accept();
      await prisma.saveOffer.updateMany({ data: { endedAt: day(100) } });
      expect(await accept(day(101))).toBe("accepted");
      expect((await offers())[1]).toMatchObject({ tier: 2, percentOff: 25 });
      await prisma.saveOffer.updateMany({ data: { endedAt: day(200) } });
      expect(await accept(day(201))).toBe("not_available");
      expect(await offers()).toHaveLength(2);
    });
  });

  describe("sending", () => {
    beforeEach(async () => {
      await accept();
    });

    it("sends half of each of the next 3 bills, then ends", async () => {
      for (const start of [20, 50, 80]) {
        shopify.billOn(day(start));
        await pass(day(start + 1));
        shopify.record("CREDIT_APPLIED");
        await pass(day(start + 2.5));
        await pass(day(start + 4));
      }
      expect(shopify.requests.map((r) => [r.shop, r.amount])).toEqual([
        ["5678", "39.50"],
        ["5678", "39.50"],
        ["5678", "39.50"],
      ]);
      expect(shopify.requests[1].description).toContain("bill 2 of 3");
      expect((await credits()).map((c) => c.status)).toEqual([
        "APPLIED",
        "APPLIED",
        "APPLIED",
      ]);
      expect((await offers())[0].endedAt).not.toBeNull();

      shopify.billOn(day(110));
      await pass(day(111));
      expect(shopify.requests).toHaveLength(3);
    });

    it("sends nothing to a store that accepts and then cancels", async () => {
      shopify.bill = { ...shopify.bill!, endsAtPeriodEnd: true };
      await pass(day(5));
      shopify.bill = null;
      await pass(day(25));
      expect(shopify.requests).toEqual([]);

      await pass(day(151));
      expect((await offers())[0].endedAt).toEqual(day(151));
    });

    it("counts bills of a store that switches plans back and forth once", async () => {
      shopify.billOn(day(5));
      await pass(day(6));
      shopify.record("CREDIT_APPLIED");
      for (const switched of [8, 10, 12]) {
        shopify.billOn(day(switched));
        await pass(day(switched + 1.5));
      }
      expect(shopify.requests).toHaveLength(1);
    });

    it("keeps a claimed offer from other workers, and leaves ended ones alone", async () => {
      expect(await claimDueSaveOffers(day(2))).toHaveLength(1);
      expect(await claimDueSaveOffers(day(2))).toEqual([]);
      expect(await claimDueSaveOffers(day(3))).toHaveLength(1);
      await prisma.saveOffer.updateMany({ data: { endedAt: day(4) } });
      expect(await claimDueSaveOffers(day(5))).toEqual([]);
    });

    it("gives an offer to one worker at a time", async () => {
      const claims = await Promise.all([
        claimDueSaveOffers(day(2)),
        claimDueSaveOffers(day(2)),
        claimDueSaveOffers(day(2)),
      ]);
      expect(claims.flat()).toHaveLength(1);
    });

    it("sends one credit when two workers run at the same time", async () => {
      shopify.billOn(day(20));
      await Promise.all([pass(day(21)), pass(day(21)), pass(day(21))]);
      expect(shopify.requests).toHaveLength(1);
    });
  });

  describe("retries", () => {
    beforeEach(async () => {
      await accept();
      shopify.billOn(day(20));
    });

    it("does not send again when a lost answer turns out to be a yes", async () => {
      shopify.answers = ["lost"];
      await pass(day(21));
      expect((await credits())[0].status).toBe("SENDING");
      shopify.record("CREDIT_PENDING");
      await pass(day(22));
      expect((await credits())[0].status).toBe("SENT");
      shopify.record("CREDIT_APPLIED");
      await pass(day(23));
      expect((await credits())[0].status).toBe("APPLIED");
      expect(shopify.requests).toHaveLength(1);
    });

    it("sends again once, a day later, when Shopify has no such credit", async () => {
      shopify.answers = ["lost", "lost"];
      await pass(day(21));
      await pass(day(21.2));
      expect(shopify.requests).toHaveLength(1);
      await pass(day(22));
      expect(shopify.requests).toHaveLength(2);
      await pass(day(23));
      await pass(day(24));
      expect(shopify.requests).toHaveLength(2);
      expect((await credits())[0]).toMatchObject({
        status: "ABANDONED",
        attempt: 2,
      });
    });

    it("finds a credit whose description Shopify changed", async () => {
      shopify.answers = ["lost"];
      await pass(day(21));
      shopify.events = [
        {
          type: "CREDIT_APPLIED",
          description: "App credit",
          money: { amount: "39.5", currencyCode: "USD" },
        },
      ];
      await pass(day(22));
      expect((await credits())[0].status).toBe("APPLIED");
      expect(shopify.requests).toHaveLength(1);
    });

    it("sends nothing while Shopify's record cannot be read", async () => {
      shopify.answers = ["lost"];
      await pass(day(21));
      shopify.eventsFail = true;
      for (const at of [22, 23, 24]) await pass(day(at));
      expect(shopify.requests).toHaveLength(1);
      const [offer] = await offers();
      expect(offer.nextCheckAt).toEqual(day(24 + 1 / 24));
    });

    it("tries a refused credit again daily until it goes through", async () => {
      shopify.answers = ["refused", "denied"];
      await pass(day(21));
      expect((await credits())[0].status).toBe("FAILED");
      await pass(day(22));
      await pass(day(23));
      expect((await credits())[0]).toMatchObject({
        status: "SENT",
        attempt: 3,
      });
      const references = shopify.requests.map((r) => r.description.slice(-3));
      expect(references).toEqual(["-1)", "-2)", "-3)"]);
    });

    it("finds a credit that was made although the answer read as a refusal", async () => {
      shopify.answers = ["denied"];
      await pass(day(21));
      shopify.record("CREDIT_APPLIED");
      await pass(day(22));
      expect((await credits())[0].status).toBe("APPLIED");
      expect(shopify.requests).toHaveLength(1);
    });

    it("waits for Shopify's record of a credit it accepted", async () => {
      await pass(day(21));
      for (const at of [22, 23, 24]) await pass(day(at));
      expect((await credits())[0].status).toBe("SENT");
      expect(shopify.requests).toHaveLength(1);
    });

    it("gives a lost answer half a day before it counts as missing", async () => {
      shopify.answers = ["lost"];
      await pass(day(21));
      await prisma.saveOffer.updateMany({ data: { nextCheckAt: day(21.1) } });
      await pass(day(21.1));
      expect((await credits())[0].status).toBe("SENDING");
      expect(shopify.requests).toHaveLength(1);
    });

    it("does not take another credit of the same amount for a missing one", async () => {
      shopify.answers = ["lost"];
      await pass(day(21));
      shopify.record("CREDIT_APPLIED");
      const [ours] = shopify.events;
      shopify.events = [
        { ...ours, description: "Sorry for the trouble" },
        { ...ours, description: "ProPo: 50% back, bill 1 of 3 (ref other-1)" },
      ];
      await pass(day(22));
      expect(shopify.requests).toHaveLength(2);
    });

    it("sends the next attempt once when two runs hold the same offer", async () => {
      shopify.answers = ["refused"];
      await pass(day(21));
      const [offer] = await offers();
      await Promise.all(
        [1, 2, 3].map(() => processSaveOffer(offer, shopify.deps, day(22))),
      );
      expect(shopify.requests).toHaveLength(2);
    });

    it("does not try again for a store that has cancelled or gone yearly", async () => {
      const monthly = shopify.bill!;
      for (const bill of [
        null,
        { ...monthly, endsAtPeriodEnd: true },
        { ...monthly, billingInterval: "ANNUAL" as const },
      ]) {
        await prisma.saveOfferCredit.deleteMany();
        await prisma.saveOffer.updateMany({ data: { nextCheckAt: day(21) } });
        shopify.requests = [];
        shopify.answers = ["refused"];
        shopify.bill = monthly;
        await pass(day(21));
        shopify.bill = bill;
        await pass(day(22));
        await pass(day(23));
        expect(shopify.requests).toHaveLength(1);
        expect((await credits())[0]).toMatchObject({
          status: "ABANDONED",
          lastErrorCode: "plan_ended",
        });
      }
    });

    it("tries again when Shopify accepted a credit and then failed it", async () => {
      await pass(day(21));
      shopify.record("CREDIT_PENDING");
      shopify.record("CREDIT_FAILED");
      await pass(day(22));
      expect(shopify.requests).toHaveLength(2);
      shopify.record("CREDIT_APPLIED");
      await pass(day(23));
      expect((await credits())[0].status).toBe("APPLIED");
    });

    it("gives up after 25 refusals and moves on to the next bill", async () => {
      shopify.answers = Array.from({ length: 25 }, () => "refused" as const);
      for (let i = 0; i < 26; i += 1) await pass(day(21 + i));
      expect((await credits())[0]).toMatchObject({
        status: "ABANDONED",
        attempt: 25,
      });
      shopify.billOn(day(50));
      await pass(day(51));
      expect((await credits()).map((c) => [c.number, c.status])).toEqual([
        [1, "ABANDONED"],
        [2, "SENT"],
      ]);
    });
  });

  describe("erasure and access", () => {
    it("keeps only which offer was taken, and still counts it after a reinstall", async () => {
      await accept();
      shopify.billOn(day(20));
      await pass(day(21));
      await closeSaveOffersForErasure(SHOP, day(60));

      const [offer] = await offers();
      expect(offer).toMatchObject({
        shopDomain: SHOP,
        tier: 1,
        shopifyShopId: null,
        endedAt: day(60),
        credits: [],
      });
      const state = await readSaveOfferState(
        SHOP,
        await getShopEntitlements({ admin: adminWithGrowth(), db }),
        day(61),
      );
      expect(state.next).toMatchObject({ tier: 2, percentOff: 25 });
    });

    it("keeps the date an offer had already ended", async () => {
      await accept();
      await prisma.saveOffer.updateMany({ data: { endedAt: day(40) } });
      await closeSaveOffersForErasure(SHOP, day(60));
      expect((await offers())[0].endedAt).toEqual(day(40));
    });

    it("is open to the control-plane role and closed to the app role", async () => {
      const count = async (role: string) => {
        let rows: unknown;
        await prisma.$transaction(async (tx) => {
          await tx.$executeRawUnsafe(`SET LOCAL ROLE "${role}"`);
          rows = await tx.$queryRawUnsafe(
            `SELECT count(*)::int AS n FROM "SaveOffer"`,
          );
        });
        return rows;
      };
      await accept();
      expect(await count(defaultControlPlaneRoleName())).toEqual([{ n: 1 }]);
      await expect(count(defaultRuntimeRoleName())).rejects.toThrow(
        /permission denied/,
      );
    });
  });
});
