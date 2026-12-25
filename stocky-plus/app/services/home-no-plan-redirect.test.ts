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
vi.mock("../billing/plan-selection.server", async () => {
  const actual = await vi.importActual<
    typeof import("../billing/plan-selection.server")
  >("../billing/plan-selection.server");
  return { isAppPageLoad: actual.isAppPageLoad, noPlanRedirectUrl };
});
vi.mock("../lib/analytics/low-stock.server", () => ({
  loadLowStockPreview: vi.fn(async () => ({
    worksheet: null,
    outOfStockCount: 0,
    lowCount: 0,
    lines: [],
  })),
}));
vi.mock("../lib/analytics/overdue-orders.server", () => ({
  loadOverdueOrdersPreview: vi.fn(async () => ({ count: 0, lines: [] })),
}));
vi.mock("../lib/analytics/small-wins.server", () => ({
  loadSmallWins: vi.fn(async () => ({
    receivedOrders: { count: 0, lines: [] },
    backInStock: null,
  })),
}));
vi.mock("../lib/analytics/activity-summary.server", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../lib/analytics/activity-summary.server")
  >()),
  loadActivitySummary: vi.fn(async () => ({
    ordersPlaced: 0,
    receiptsPosted: 0,
    countsCompleted: 0,
  })),
}));
vi.mock("../tenant/bootstrap.server", () => ({
  readShopReportingProfile: vi.fn(async () => ({
    ianaTimezone: "America/New_York",
    currencyCode: "USD",
    installedAt: new Date("2026-01-01T00:00:00Z"),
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
  readOrderHistoryStatus: vi.fn(async () => "ready"),
}));
vi.mock("../lib/order-facts/sync/history-state", () => ({
  readOrderHistoryState: vi.fn(async () => ({ state: null })),
}));

async function load(
  request = new Request("https://app.example/app?embedded=1"),
): Promise<unknown> {
  const { loader } = await import("../routes/app._index");
  try {
    return await loader({
      request,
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

  it("does not decide a redirect on the open page's own refresh, which cannot leave the frame (R219-3)", async () => {
    noPlanRedirectUrl.mockResolvedValue(PLAN_PAGE);
    const result = await load(
      new Request("https://app.example/app.data?embedded=1", {
        headers: { Authorization: "Bearer session-token" },
      }),
    );
    expect(noPlanRedirectUrl).not.toHaveBeenCalled();
    expect(redirect).not.toHaveBeenCalled();
    expect(result).toMatchObject({ planActive: false });
  });

  it("shows Home when the shop has a plan", async () => {
    noPlanRedirectUrl.mockResolvedValue(null);
    const result = await load();
    expect(redirect).not.toHaveBeenCalled();
    expect(result).toMatchObject({ planActive: false });
  });
});
