/**
 * #371, run against the real Shopify library: background work has the
 * store's token checked and renewed by the app before the library sees it,
 * and the library is never handed a token it would renew by itself.
 */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Session } from "@shopify/shopify-api";
import {
  LEAVE_TO_LIBRARY_MS,
  OfflineTokenRenewalError,
  REQUEST_RENEWAL_WAIT_MS,
} from "../lib/session-tokens/offline-token-renewal.server";

const { outboundFetch, loadSession, storeSession, requireUsableOfflineToken } =
  vi.hoisted(() => {
    process.env.SHOPIFY_API_KEY ||= "test-api-key";
    process.env.SHOPIFY_API_SECRET ||= "test-api-secret";
    process.env.SHOPIFY_APP_URL ||= "https://app.example";

    // The library binds `fetch` when its adapter is imported, so the stub has
    // to be in place before any import below is evaluated.
    const outboundFetch = vi.fn();
    vi.stubGlobal("fetch", outboundFetch);

    return {
      outboundFetch,
      loadSession: vi.fn(),
      storeSession: vi.fn(),
      requireUsableOfflineToken: vi.fn(),
    };
  });

vi.mock("../tenant/bootstrap.server", () => ({
  requireUsableOfflineToken,
  shopifySessionStorage: {
    loadSession,
    storeSession,
    findSessionsByShop: vi.fn(async () => []),
    deleteSession: vi.fn(async () => true),
    deleteSessions: vi.fn(async () => true),
  },
}));
vi.mock("../tenant/after-auth.server", () => ({
  runAfterAuthTenantBootstrap: vi.fn(),
}));
vi.mock("../jobs/queue.server", () => ({
  enqueueAfterAuthCatalogSync: vi.fn(),
  enqueueOrderFactsSync: vi.fn(),
}));

import { unauthenticated } from "../shopify.server";

const SHOP = "offline-admin.myshopify.com";
const ACCESS = "fixture-access-offline-admin_0123456789abcdef";
const REFRESH = "fixture-refresh-offline-admin_0123456789abcdef";

function offlineSession(lifeMs: number): Session {
  return new Session({
    id: `offline_${SHOP}`,
    shop: SHOP,
    state: "",
    isOnline: false,
    scope: "read_products",
    accessToken: ACCESS,
    refreshToken: REFRESH,
    expires: new Date(Date.now() + lifeMs),
    refreshTokenExpires: new Date(Date.now() + 90 * 24 * 3600 * 1000),
  });
}

describe("the access token for background work (#371)", () => {
  beforeEach(() => {
    outboundFetch.mockReset();
    outboundFetch.mockRejectedValue(new Error("no call to Shopify expected"));
    loadSession.mockReset();
    storeSession.mockReset();
    requireUsableOfflineToken.mockReset();
  });

  it("is checked by the app before the library reads the session", async () => {
    const order: string[] = [];
    requireUsableOfflineToken.mockImplementation(async (shop: string) => {
      order.push(`app checks ${shop}`);
    });
    loadSession.mockImplementation(async (id: string) => {
      order.push(`library reads ${id}`);
      return offlineSession(60 * 60_000);
    });

    const { session } = await unauthenticated.admin(SHOP);

    expect(order).toEqual([
      `app checks ${SHOP}`,
      `library reads offline_${SHOP}`,
    ]);
    expect(session.accessToken).toBe(ACCESS);
    expect(outboundFetch).not.toHaveBeenCalled();
  });

  it("fails with the app's readable reason, and the library does not try a renewal of its own", async () => {
    const refusal = new OfflineTokenRenewalError(
      "offline_token_renewal_throttled",
      `Shopify refused to renew the access token for ${SHOP} (429); trying again in 30 seconds`,
      30_000,
    );
    requireUsableOfflineToken.mockRejectedValue(refusal);
    loadSession.mockResolvedValue(offlineSession(-60_000));

    await expect(unauthenticated.admin(SHOP)).rejects.toBe(refusal);

    expect(loadSession).not.toHaveBeenCalled();
    expect(outboundFetch).not.toHaveBeenCalled();
    expect(storeSession).not.toHaveBeenCalled();
  });

  it("waits as long as a job may by default, and only briefly for a caller that someone is waiting on", async () => {
    requireUsableOfflineToken.mockResolvedValue(undefined);
    loadSession.mockResolvedValue(offlineSession(60 * 60_000));

    await unauthenticated.admin(SHOP);
    await unauthenticated.admin(SHOP, { whileRequestWaits: true });

    expect(requireUsableOfflineToken.mock.calls).toEqual([
      [SHOP, undefined],
      [SHOP, REQUEST_RENEWAL_WAIT_MS],
    ]);
    expect(REQUEST_RENEWAL_WAIT_MS).toBeLessThan(5_000);
  });

  it("is left to the library only with so much life that the library does not renew it", async () => {
    requireUsableOfflineToken.mockResolvedValue(undefined);
    loadSession.mockResolvedValue(offlineSession(LEAVE_TO_LIBRARY_MS));

    await unauthenticated.admin(SHOP);

    expect(outboundFetch).not.toHaveBeenCalled();
  });

  // The margin above rests on this: if a library upgrade moves its own
  // threshold, LEAVE_TO_LIBRARY_MS has to move with it.
  it("would be renewed by the library itself with less than five minutes of life", async () => {
    requireUsableOfflineToken.mockResolvedValue(undefined);
    loadSession.mockResolvedValue(offlineSession(5 * 60_000 - 1_000));

    await unauthenticated.admin(SHOP).catch(() => undefined);

    expect(outboundFetch).toHaveBeenCalledTimes(1);
    expect(String(outboundFetch.mock.calls[0][0])).toBe(
      `https://${SHOP}/admin/oauth/access_token`,
    );
    const withMoreLife = offlineSession(5 * 60_000 + 1_000);
    outboundFetch.mockClear();
    loadSession.mockResolvedValue(withMoreLife);
    await unauthenticated.admin(SHOP);
    expect(outboundFetch).not.toHaveBeenCalled();
  });

  it("is asked for with the short wait by every route and POS helper, where someone waits for the answer", () => {
    const calls = ["app/routes", "app/lib/pos"].flatMap((dir) =>
      readdirSync(dir, { recursive: true, encoding: "utf8" })
        .filter((file) => /\.tsx?$/.test(file) && !/\.test\./.test(file))
        .flatMap((file) => {
          const source = readFileSync(join(dir, file), "utf8");
          return [...source.matchAll(/unauthenticated\.admin\(([^)]*)\)/g)].map(
            (call) => ({ file: join(dir, file), args: call[1] }),
          );
        }),
    );

    expect(calls.length).toBeGreaterThanOrEqual(5);
    expect(
      calls.filter((call) => !call.args.includes("whileRequestWaits: true")),
    ).toEqual([]);
  });
});
