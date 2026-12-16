/**
 * App Store requirement 1.2.2 (owner decision 2026-12-11): opening the app
 * (Home) without a plan goes to Shopify's plan selection page.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { LoaderFunctionArgs } from "react-router";

const { db, noPlanRedirectUrl, redirect, admin } = vi.hoisted(() => ({
  db: {
    authority: { shopId: "shop-home", myshopifyDomain: "home.myshopify.com" },
    shopSettings: { findUnique: vi.fn(async () => null) },
    purchaseOrder: { count: vi.fn(async () => 0) },
    supplier: { count: vi.fn(async () => 0) },
    shopifyVariantCache: { count: vi.fn(async () => 0) },
  },
  noPlanRedirectUrl: vi.fn(),
  redirect: vi.fn(
    (url: string, init: { target: string }) =>
      new Response(null, {
        status: 302,
        headers: { Location: url, "X-Target": init.target },
      }),
  ),
  admin: { graphql: vi.fn() },
}));

vi.mock("../tenant/require-admin-tenant.server", () => ({
  requireAdminTenant: vi.fn(async () => ({
    admin,
    tenant: { shopId: "shop-home", myshopifyDomain: "home.myshopify.com" },
    db,
    redirect,
  })),
}));
vi.mock("../billing/plan-selection.server", () => ({ noPlanRedirectUrl }));
vi.mock("../lib/analytics/low-stock.server", () => ({
  loadLowStockPreview: vi.fn(async () => ({
    worksheet: null,
    outOfStockCount: 0,
    lowCount: 0,
    lines: [],
  })),
}));
vi.mock("../services/setup-guide.server", () => ({
  loadSetupGuide: vi.fn(async () => ({
    steps: [],
    doneCount: 0,
    complete: true,
  })),
}));
vi.mock("../sync/sync-status.server", () => ({
  readCatalogSyncStatus: vi.fn(async () => []),
}));

async function load(): Promise<unknown> {
  const { loader } = await import("../routes/app._index");
  try {
    return await loader({
      request: new Request("https://app.example/app"),
      params: {},
      context: {},
    } as unknown as LoaderFunctionArgs);
  } catch (thrown) {
    return thrown;
  }
}

const PLAN_PAGE =
  "https://admin.shopify.com/store/home/charges/propo/pricing_plans";

beforeEach(() => {
  noPlanRedirectUrl.mockReset();
  redirect.mockClear();
});

describe("Home without a plan (1.2.2)", () => {
  it("sends the merchant to Shopify's plan selection, outside the app frame", async () => {
    noPlanRedirectUrl.mockResolvedValue(PLAN_PAGE);
    const result = await load();
    expect(noPlanRedirectUrl).toHaveBeenCalledWith({ admin, db });
    expect(redirect).toHaveBeenCalledWith(PLAN_PAGE, { target: "_top" });
    expect(result).toBeInstanceOf(Response);
    expect((result as Response).headers.get("Location")).toBe(PLAN_PAGE);
    expect(db.purchaseOrder.count).not.toHaveBeenCalled();
  });

  it("shows Home when the shop has a plan", async () => {
    noPlanRedirectUrl.mockResolvedValue(null);
    const result = await load();
    expect(redirect).not.toHaveBeenCalled();
    expect(result).toMatchObject({ planActive: false });
  });
});
