import { createHmac } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { LoaderFunctionArgs } from "react-router";
import type { PrismaClient } from "@prisma/client";
import type { JwtPayload } from "@shopify/shopify-api";
import IORedis from "ioredis";
import { persistEntitlementSnapshot } from "../../billing/entitlements.server";
import { requireRedisUrl } from "../../jobs/queue.server";
import { POS_NO_PLAN_MESSAGE } from "../../lib/pos/pos-plan.server";
import {
  POS_STAFF_LIMIT,
  posRateLimitKeys,
} from "../../lib/pos/pos-rate-limit.server";
import { createRedisRateLimitStore } from "../../lib/rate-limit/redis-store.server";
import { isTenantAuthority } from "../authority.server";
import { requirePosTenant } from "../require-pos-tenant.server";
import { resolveScannedCode } from "../../services/barcode-lookup.server";
import { getVariantStock } from "../../services/stock-lookup.server";
import {
  clearCatalogFacts,
  createPrisma,
  resetPublicSchema,
  seedCatalogVariant,
  seedTwoShops,
  SHOP_A_DOMAIN,
  SHOP_B_DOMAIN,
} from "./helpers";

// Placeholder credentials for the test-only Shopify app instance below.
const API_KEY = "pos-test-api-key";
const API_SECRET = "pos-test-api-secret"; // pragma: allowlist secret
const APP_URL = "https://propo-app.example.com";
const POS_ORIGIN = "https://extensions.shopifycdn.com";

// The routes authenticate through app/shopify.server. Replace only its
// configuration (test credentials, no session storage or queue) so the real
// Shopify library still verifies every token.
vi.mock("../../shopify.server", async () => {
  await import("@shopify/shopify-app-react-router/adapters/node");
  const { ApiVersion, AppDistribution, shopifyApp } = await import(
    "@shopify/shopify-app-react-router/server"
  );
  const unused = () => Promise.reject(new Error("session storage is not used"));
  const app = shopifyApp({
    apiKey: "pos-test-api-key",
    apiSecretKey: "pos-test-api-secret", // pragma: allowlist secret
    apiVersion: ApiVersion.July26,
    appUrl: "https://propo-app.example.com",
    scopes: ["read_products"],
    distribution: AppDistribution.AppStore,
    sessionStorage: {
      storeSession: unused,
      loadSession: unused,
      deleteSession: unused,
      deleteSessions: unused,
      findSessionsByShop: unused,
    },
  });
  return { authenticate: app.authenticate };
});

function base64url(value: object | Buffer): string {
  const buffer = Buffer.isBuffer(value) ? value : Buffer.from(JSON.stringify(value));
  return buffer.toString("base64url");
}

/** Session token shaped like the ones Shopify POS mints, signed with HS256. */
function signSessionToken(
  shopDomain: string,
  overrides: Record<string, unknown> = {},
  secret = API_SECRET,
): string {
  const now = Math.floor(Date.now() / 1000);
  const payload = {
    iss: `https://${shopDomain}/admin`,
    dest: `https://${shopDomain}`,
    aud: API_KEY,
    sub: "4242",
    exp: now + 60,
    nbf: now - 5,
    iat: now - 5,
    jti: "0a1b2c3d",
    sid: "session",
    ...overrides,
  };
  const body = `${base64url({ alg: "HS256", typ: "JWT" })}.${base64url(payload)}`;
  const signature = createHmac("sha256", secret).update(body).digest();
  return `${body}.${base64url(signature)}`;
}

function signedRequest(path: string, token: string | null, method = "GET") {
  const headers: Record<string, string> = { Origin: POS_ORIGIN };
  if (token) headers.Authorization = `Bearer ${token}`;
  const request = new Request(`${APP_URL}${path}`, { method, headers });
  return { request, params: {}, context: {} } as LoaderFunctionArgs;
}

function posAuth(overrides: Partial<JwtPayload> = {}) {
  const sessionToken = {
    iss: `https://${SHOP_A_DOMAIN}/admin`,
    dest: `https://${SHOP_A_DOMAIN}`,
    aud: API_KEY,
    sub: "4242",
    exp: Math.floor(Date.now() / 1000) + 60,
    nbf: Math.floor(Date.now() / 1000) - 5,
    iat: Math.floor(Date.now() / 1000) - 5,
    jti: "jti",
    sid: "sid",
    ...overrides,
  } as JwtPayload;
  return async () => ({ sessionToken, cors: (response: Response) => response });
}

function posRequest(url = "https://example.com/api/pos/scan?code=1") {
  return new Request(url, { headers: { Authorization: "Bearer token" } });
}

describe("POS tenant authority", () => {
  let prisma: PrismaClient;
  let shopAId: string;
  let shopBId: string;

  beforeAll(async () => {
    prisma = createPrisma();
    await resetPublicSchema(prisma);
  });

  beforeEach(async () => {
    await clearCatalogFacts(prisma);
    const shops = await seedTwoShops(prisma);
    shopAId = shops.shopA.id;
    shopBId = shops.shopB.id;
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it("issues Shop A authority and a POS actor from a verified token", async () => {
    const ctx = await requirePosTenant({
      request: posRequest(),
      authenticatePos: posAuth(),
      apiKey: API_KEY,
    });
    expect(ctx.tenant.shopId).toBe(shopAId);
    expect(ctx.tenant.myshopifyDomain).toBe(SHOP_A_DOMAIN);
    expect(ctx.tenant.source).toBe("verified_pos_request");
    expect(isTenantAuthority(ctx.tenant)).toBe(true);
    expect(ctx.actor).toEqual({
      shopifyUserId: "4242",
      displayName: null,
      channel: "POS",
    });
  });

  it("accepts a User GID subject and an audience list", async () => {
    const ctx = await requirePosTenant({
      request: posRequest(),
      authenticatePos: posAuth({
        sub: "gid://shopify/User/77",
        // JWT allows a list; the shopify-api payload type only models a string.
        aud: ["other", API_KEY] as unknown as string,
      }),
      apiKey: API_KEY,
    });
    expect(ctx.actor.shopifyUserId).toBe("77");
  });

  it("records no user for a malformed subject", async () => {
    const ctx = await requirePosTenant({
      request: posRequest(),
      authenticatePos: posAuth({ sub: "staff:abc" }),
      apiKey: API_KEY,
    });
    expect(ctx.actor.shopifyUserId).toBeNull();
  });

  it("rejects a token issued for another app", async () => {
    await expect(
      requirePosTenant({
        request: posRequest(),
        authenticatePos: posAuth({ aud: "someone-else" }),
        apiKey: API_KEY,
      }),
    ).rejects.toMatchObject({ code: "token_audience_mismatch" });
  });

  it("fails closed when the expected audience is not configured", async () => {
    await expect(
      requirePosTenant({
        request: posRequest(),
        authenticatePos: posAuth(),
        apiKey: "",
      }),
    ).rejects.toMatchObject({ code: "token_audience_mismatch" });
  });

  it.each([
    ["missing", undefined],
    ["http", `http://${SHOP_A_DOMAIN}`],
    ["with path", `https://${SHOP_A_DOMAIN}/admin`],
    ["with port", `https://${SHOP_A_DOMAIN}:8443`],
    ["with query", `https://${SHOP_A_DOMAIN}?shop=${SHOP_B_DOMAIN}`],
    ["with credentials", `https://${SHOP_B_DOMAIN}@${SHOP_A_DOMAIN}`],
    ["non-Shopify host", "https://evil.example.com"],
  ])("rejects a destination that is %s", async (_label, dest) => {
    await expect(
      requirePosTenant({
        request: posRequest(),
        authenticatePos: posAuth({ dest }),
        apiKey: API_KEY,
      }),
    ).rejects.toMatchObject({ code: "malformed_authenticated_domain" });
  });

  // Checkout and customer account tokens carry a bare-domain destination and
  // are signed with the same app secret; only admin-issued tokens are POS.
  it("rejects a bare-domain destination", async () => {
    await expect(
      requirePosTenant({
        request: posRequest(),
        authenticatePos: posAuth({ dest: SHOP_A_DOMAIN }),
        apiKey: API_KEY,
      }),
    ).rejects.toMatchObject({ code: "malformed_authenticated_domain" });
  });

  it.each([
    ["missing", undefined],
    ["another shop's admin", `https://${SHOP_B_DOMAIN}/admin`],
    ["the shop origin without /admin", `https://${SHOP_A_DOMAIN}`],
    ["a checkout issuer", `https://${SHOP_A_DOMAIN}/checkouts`],
  ])("rejects an issuer that is %s", async (_label, iss) => {
    await expect(
      requirePosTenant({
        request: posRequest(),
        authenticatePos: posAuth({ iss }),
        apiKey: API_KEY,
      }),
    ).rejects.toMatchObject({ code: "token_issuer_mismatch" });
  });

  it.each([
    ["the origin's /admin", `https://${SHOP_A_DOMAIN}/admin`],
    ["the host's /admin", `${SHOP_A_DOMAIN}/admin`],
  ])("accepts an issuer that is %s", async (_label, iss) => {
    const ctx = await requirePosTenant({
      request: posRequest(),
      authenticatePos: posAuth({ iss }),
      apiKey: API_KEY,
    });
    expect(ctx.tenant.shopId).toBe(shopAId);
  });

  it("accepts a destination with a trailing slash", async () => {
    const ctx = await requirePosTenant({
      request: posRequest(),
      authenticatePos: posAuth({ dest: `https://${SHOP_A_DOMAIN}/` }),
      apiKey: API_KEY,
    });
    expect(ctx.tenant.shopId).toBe(shopAId);
  });

  it("rejects an upper-case destination even with a matching issuer", async () => {
    const host = SHOP_A_DOMAIN.toUpperCase();
    await expect(
      requirePosTenant({
        request: posRequest(),
        authenticatePos: posAuth({
          dest: `https://${host}`,
          iss: `https://${host}/admin`,
        }),
        apiKey: API_KEY,
      }),
    ).rejects.toMatchObject({ code: "token_issuer_mismatch" });
  });

  it("fails closed for a shop with no canonical record", async () => {
    await expect(
      requirePosTenant({
        request: posRequest(),
        authenticatePos: posAuth({
          dest: "https://unknown-shop.myshopify.com",
          iss: "https://unknown-shop.myshopify.com/admin",
        }),
        apiKey: API_KEY,
      }),
    ).rejects.toMatchObject({ code: "canonical_shop_missing" });
  });

  it("denies a shop whose processing is disabled", async () => {
    await prisma.shop.update({
      where: { id: shopAId },
      data: {
        processingEnabled: false,
        processingDisabledReason: "UNINSTALLED",
        processingDisabledAt: new Date(),
      },
    });
    await expect(
      requirePosTenant({
        request: posRequest(),
        authenticatePos: posAuth(),
        apiKey: API_KEY,
      }),
    ).rejects.toMatchObject({ code: "shop_processing_disabled" });
  });

  it("denies a conflicting client shop hint", async () => {
    await expect(
      requirePosTenant({
        request: posRequest(
          `https://example.com/api/pos/scan?code=1&shop=${SHOP_B_DOMAIN}`,
        ),
        authenticatePos: posAuth(),
        apiKey: API_KEY,
      }),
    ).rejects.toMatchObject({ code: "client_shop_conflict" });
  });

  it("answers 400 for a NUL in the path or query (SEC-17)", async () => {
    for (const url of [
      "https://example.com/api/pos/scan?code=01%0023",
      "https://example.com/api/pos/receiving/po_1%00?location=1",
    ]) {
      const thrown: unknown = await requirePosTenant({
        request: posRequest(url),
        authenticatePos: posAuth(),
        apiKey: API_KEY,
      }).then(
        () => null,
        (reason: unknown) => reason,
      );
      expect(thrown).toBeInstanceOf(Response);
      expect((thrown as Response).status).toBe(400);
    }
  });

  it("scan lookup and stock never cross into another shop", async () => {
    const a = await seedCatalogVariant(prisma, shopAId, "1001", "036000291452", {
      available: 3,
    });
    const b = await seedCatalogVariant(prisma, shopBId, "2001", "036000291452", {
      available: 99,
    });
    await seedCatalogVariant(prisma, shopBId, "2002", "SHOP-B-ONLY");

    const { db } = await requirePosTenant({
      request: posRequest(),
      authenticatePos: posAuth(),
      apiKey: API_KEY,
    });

    const resolution = await resolveScannedCode(db, "0036000291452");
    expect(resolution).toMatchObject({
      status: "matched",
      matchedOn: "barcode",
      variant: { variantGid: a.variantGid, displayName: "Product 1001" },
    });

    expect(await resolveScannedCode(db, "SHOP-B-ONLY")).toEqual({
      status: "unknown",
      code: "SHOP-B-ONLY",
    });
    expect(await getVariantStock(db, b.variantGid)).toBeNull();

    const stock = await getVariantStock(db, a.variantGid);
    expect(stock?.locations).toEqual([
      expect.objectContaining({ locationGid: a.locationGid, available: 3 }),
    ]);
    expect(stock?.totals.available).toBe(3);
  });

  it("does not resolve variants Shopify reported as deleted", async () => {
    await seedCatalogVariant(prisma, shopAId, "1002", "DELETED-ITEM", { absent: true });
    const { db } = await requirePosTenant({
      request: posRequest(),
      authenticatePos: posAuth(),
      apiKey: API_KEY,
    });
    expect(await resolveScannedCode(db, "DELETED-ITEM")).toEqual({
      status: "unknown",
      code: "DELETED-ITEM",
    });
  });

  describe("POS API with Shopify-signed session tokens", () => {
    const BARCODE = "036000291452";
    let scan: (args: LoaderFunctionArgs) => Promise<Response>;
    let stock: (args: LoaderFunctionArgs) => Promise<Response>;

    beforeAll(async () => {
      scan = (await import("../../routes/api.pos.scan")).loader;
      stock = (await import("../../routes/api.pos.stock")).loader;
    });

    beforeEach(async () => {
      vi.stubEnv("SHOPIFY_API_KEY", API_KEY);
      vi.stubEnv("SHOPIFY_APP_URL", APP_URL);
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const plan = { subscriptionActive: true, subscriptionPlan: "growth" };
      for (const [shop, shopId] of [
        [SHOP_A_DOMAIN, shopAId],
        [SHOP_B_DOMAIN, shopBId],
      ]) {
        await prisma.shopSettings.upsert({
          where: { shop },
          create: { shop, shopId, ...plan },
          update: { shopId, ...plan },
        });
      }
    });

    afterEach(async () => {
      await prisma.shopSettings.deleteMany({
        where: { shop: { in: [SHOP_A_DOMAIN, SHOP_B_DOMAIN] } },
      });
    });

    it("returns the calling shop's match and stock, never the other shop's", async () => {
      const a = await seedCatalogVariant(prisma, shopAId, "1001", BARCODE, { available: 3 });
      const b = await seedCatalogVariant(prisma, shopBId, "2001", BARCODE, { available: 99 });

      const responseA = await scan(
        signedRequest(`/api/pos/scan?code=${BARCODE}&location=1001`, signSessionToken(SHOP_A_DOMAIN)),
      );
      expect(responseA.status).toBe(200);
      expect(responseA.headers.get("Access-Control-Allow-Origin")).toBe("*");
      expect(responseA.headers.get("Cache-Control")).toBe("no-store");
      const bodyA = await responseA.json();
      expect(bodyA.resolution).toMatchObject({
        status: "matched",
        variant: { variantGid: a.variantGid },
      });
      expect(bodyA.stock.locations).toEqual([
        expect.objectContaining({ locationGid: a.locationGid, available: 3 }),
      ]);

      const responseB = await scan(
        signedRequest(`/api/pos/scan?code=${BARCODE}`, signSessionToken(SHOP_B_DOMAIN)),
      );
      const bodyB = await responseB.json();
      expect(bodyB.resolution.variant.variantGid).toBe(b.variantGid);
      expect(bodyB.stock.totals.available).toBe(99);

      const crossShop = await stock(
        signedRequest(
          `/api/pos/stock?variant=${encodeURIComponent(b.variantGid)}`,
          signSessionToken(SHOP_A_DOMAIN),
        ),
      );
      expect(crossShop.status).toBe(404);
    });

    it.each([
      ["no token", () => null],
      ["a token signed with another secret", () => signSessionToken(SHOP_A_DOMAIN, {}, "wrong-secret")],
      ["an expired token", () => {
        const past = Math.floor(Date.now() / 1000) - 3600;
        return signSessionToken(SHOP_A_DOMAIN, { exp: past, nbf: past - 60, iat: past - 60 });
      }],
      ["an unsigned token", () => {
        const [, payload] = signSessionToken(SHOP_A_DOMAIN).split(".");
        return `${base64url({ alg: "none", typ: "JWT" })}.${payload}.`;
      }],
    ])("rejects %s with a CORS-readable 401", async (_label, token) => {
      await seedCatalogVariant(prisma, shopAId, "1001", BARCODE);
      const response = await scan(signedRequest(`/api/pos/scan?code=${BARCODE}`, token()));
      expect(response.status).toBe(401);
      expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
      expect(await response.text()).toBe("");
    });

    it.each([
      ["minted for another app", SHOP_A_DOMAIN, { aud: "another-app" }],
      ["for a shop that never installed", "never-installed.myshopify.com", {}],
    ])("refuses a valid token %s", async (_label, shopDomain, claims) => {
      const response = await scan(
        signedRequest(`/api/pos/scan?code=${BARCODE}`, signSessionToken(shopDomain, claims)),
      );
      expect(response.status).toBe(403);
      expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
      expect((await response.json()).error.code).toBe("forbidden");
    });

    it("closes POS to a shop that moves down to Essentials, keeps its records, and opens it again on Growth", async () => {
      await seedCatalogVariant(prisma, shopAId, "1001", BARCODE);
      await seedCatalogVariant(prisma, shopBId, "2001", BARCODE);
      const { db } = await requirePosTenant({
        request: posRequest(),
        authenticatePos: posAuth(),
        apiKey: API_KEY,
      });
      const move = (subscriptionPlan: string) =>
        persistEntitlementSnapshot(db, {
          subscriptionActive: true,
          subscriptionPlan,
          subscriptionEndsAt: null,
          trialEndsAt: null,
        });
      const scanAs = (shopDomain: string) =>
        scan(signedRequest(`/api/pos/scan?code=${BARCODE}`, signSessionToken(shopDomain)));
      const count = await prisma.stocktake.create({
        data: { shop: SHOP_A_DOMAIN, shopId: shopAId, locationId: "1001", name: "Shelf count" },
      });
      try {
        await move("growth");
        expect((await scanAs(SHOP_A_DOMAIN)).status).toBe(200);

        await move("essentials");
        const refused = await scanAs(SHOP_A_DOMAIN);
        expect(refused.status).toBe(403);
        expect(refused.headers.get("Access-Control-Allow-Origin")).toBe("*");
        expect((await refused.json()).error.code).toBe("plan_not_included");
        // One shop's plan never decides for another.
        expect((await scanAs(SHOP_B_DOMAIN)).status).toBe(200);
        expect(await db.stocktake.findUnique({ where: { id: count.id } })).toMatchObject({
          name: "Shelf count",
        });

        await move("growth");
        expect((await scanAs(SHOP_A_DOMAIN)).status).toBe(200);
      } finally {
        await prisma.stocktake.deleteMany({ where: { id: count.id } });
      }
    });

    it("looks up no stock for a shop without an active plan (R349-1)", async () => {
      const a = await seedCatalogVariant(prisma, shopAId, "1001", BARCODE);
      await seedCatalogVariant(prisma, shopBId, "2001", BARCODE);
      await prisma.shopSettings.update({
        where: { shop: SHOP_A_DOMAIN },
        data: { subscriptionActive: false, subscriptionPlan: null },
      });

      const refusals = [
        await scan(signedRequest(`/api/pos/scan?code=${BARCODE}`, signSessionToken(SHOP_A_DOMAIN))),
        await stock(
          signedRequest(
            `/api/pos/stock?variant=${encodeURIComponent(a.variantGid)}`,
            signSessionToken(SHOP_A_DOMAIN),
          ),
        ),
      ];
      for (const response of refusals) {
        expect(response.status).toBe(403);
        expect((await response.json()).error).toEqual({
          code: "forbidden",
          message: POS_NO_PLAN_MESSAGE,
        });
      }

      const otherShop = await scan(
        signedRequest(`/api/pos/scan?code=${BARCODE}`, signSessionToken(SHOP_B_DOMAIN)),
      );
      expect(otherShop.status).toBe(200);
    });

    it("refuses an uninstalled shop even with a still-valid token", async () => {
      await seedCatalogVariant(prisma, shopAId, "1001", BARCODE);
      await prisma.shop.update({
        where: { id: shopAId },
        data: {
          processingEnabled: false,
          processingDisabledReason: "UNINSTALLED",
          processingDisabledAt: new Date(),
        },
      });
      const response = await scan(
        signedRequest(`/api/pos/scan?code=${BARCODE}`, signSessionToken(SHOP_A_DOMAIN)),
      );
      expect(response.status).toBe(403);
    });

    it("rate limits one staff member without affecting other staff or shops", async () => {
      await seedCatalogVariant(prisma, shopAId, "1001", BARCODE);
      await seedCatalogVariant(prisma, shopBId, "2001", BARCODE);
      const redis = new IORedis(requireRedisUrl(), { maxRetriesPerRequest: 1 });
      const keys = posRateLimitKeys(shopAId, "4242");
      try {
        const store = createRedisRateLimitStore(redis);
        await Promise.all(
          Array.from({ length: POS_STAFF_LIMIT.limit }, () =>
            store.hit(keys.staff, POS_STAFF_LIMIT.windowSeconds * 1000),
          ),
        );

        const limited = await scan(
          signedRequest(`/api/pos/scan?code=${BARCODE}`, signSessionToken(SHOP_A_DOMAIN)),
        );
        expect(limited.status).toBe(429);
        expect(limited.headers.get("Access-Control-Allow-Origin")).toBe("*");
        const retryAfter = Number(limited.headers.get("Retry-After"));
        expect(retryAfter).toBeGreaterThanOrEqual(1);
        expect(retryAfter).toBeLessThanOrEqual(POS_STAFF_LIMIT.windowSeconds);
        const body = await limited.json();
        expect(body.error.code).toBe("rate_limited");
        expect(JSON.stringify(body)).not.toContain(BARCODE);

        const otherStaff = await scan(
          signedRequest(
            `/api/pos/scan?code=${BARCODE}`,
            signSessionToken(SHOP_A_DOMAIN, { sub: "5151" }),
          ),
        );
        expect(otherStaff.status).toBe(200);

        const otherShop = await scan(
          signedRequest(`/api/pos/scan?code=${BARCODE}`, signSessionToken(SHOP_B_DOMAIN)),
        );
        expect(otherShop.status).toBe(200);
      } finally {
        await redis.del(`propo:rate-limit:${keys.staff}`, `propo:rate-limit:${keys.shop}`);
        await redis.quit();
      }
    });

    it("answers the CORS preflight without a token", async () => {
      const response = await scan(signedRequest("/api/pos/scan?code=1", null, "OPTIONS"));
      expect(response.status).toBe(204);
      expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
      expect(response.headers.get("Access-Control-Allow-Headers")).toContain("Authorization");
    });
  });
});
