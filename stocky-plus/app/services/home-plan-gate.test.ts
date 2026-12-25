/**
 * SEC-18: the Home page's actions (start a catalog sync) refuse a shop without an active plan on the server.
 */
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { buildSetupGuide } from "../lib/setup-guide";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { forgetPlanLimitCountsForTests } from "../billing/plan-limits.server";

const {
  db,
  enqueueCatalogSync,
  enqueueOrderFactsSync,
  loadActivitySummary,
  loadLowStockPreview,
  loadOverdueOrdersPreview,
  loadSmallWins,
  readOrderHistoryStatus,
  readShopReportingProfile,
} = vi.hoisted(() => ({
    db: {
      authority: {
        shopId: "shop-home",
        myshopifyDomain: "home.myshopify.com",
      },
      shopSettings: {
        findUnique: vi.fn(),
        upsert: vi.fn(),
        updateMany: vi.fn(async () => ({ count: 1 })),
      },
      purchaseOrder: { count: vi.fn(async () => 0) },
      supplier: { count: vi.fn(async () => 0) },
      shopifyVariantCache: { count: vi.fn(async () => 0) },
      // Within every plan's location and active variant limits.
      shopifyLocationFact: { count: vi.fn(async () => 1) },
      shopifyVariantFact: { count: vi.fn(async () => 1) },
    },
    enqueueCatalogSync: vi.fn(),
    enqueueOrderFactsSync: vi.fn(),
    loadActivitySummary: vi.fn(),
    loadLowStockPreview: vi.fn(),
    loadOverdueOrdersPreview: vi.fn(),
    loadSmallWins: vi.fn(),
    readOrderHistoryStatus: vi.fn(async () => "ready"),
    readShopReportingProfile: vi.fn(),
  }));

const page = vi.hoisted(() => ({ loaderData: undefined as unknown }));

vi.mock("react-router", async () => {
  const actual =
    await vi.importActual<typeof import("react-router")>("react-router");
  return {
    ...actual,
    useLoaderData: () => page.loaderData,
    useNavigation: () => ({ state: "idle" }),
    useFetcher: () => ({ state: "idle", submit: vi.fn() }),
    useRevalidator: () => ({ revalidate: vi.fn() }),
    Form: (props: { children?: ReactNode }) =>
      createElement("form", null, props.children),
  };
});

vi.mock("../tenant/require-admin-tenant.server", () => ({
  requireAdminTenant: vi.fn(async () => ({
    tenant: { shopId: "shop-home", myshopifyDomain: "home.myshopify.com" },
    db,
  })),
}));
vi.mock("../jobs/queue.server", () => ({
  enqueueCatalogSync,
  enqueueOrderFactsSync,
}));
vi.mock("../lib/analytics/low-stock.server", () => ({ loadLowStockPreview }));
vi.mock("../lib/analytics/overdue-orders.server", () => ({
  loadOverdueOrdersPreview,
}));
vi.mock("../lib/analytics/small-wins.server", () => ({ loadSmallWins }));
vi.mock("../lib/analytics/activity-summary.server", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../lib/analytics/activity-summary.server")
  >()),
  loadActivitySummary,
}));
vi.mock("../tenant/bootstrap.server", () => ({ readShopReportingProfile }));
vi.mock("../services/setup-guide.server", () => ({
  loadSetupGuide: vi.fn(async () => ({
    steps: [],
    doneCount: 0,
    complete: true,
  })),
}));
vi.mock("../sync/sync-status.server", () => ({
  readCatalogSyncStatus: vi.fn(async () => []),
  readOrderHistoryStatus,
}));
vi.mock("../lib/order-facts/sync/history-state", () => ({
  readOrderHistoryState: vi.fn(async () => ({ state: null })),
}));

async function load() {
  const { loader } = await import("../routes/app._index");
  return loader({
    request: new Request("https://app.example/app"),
    params: {},
    context: {},
  } as unknown as LoaderFunctionArgs);
}

async function post(fields: Record<string, string>): Promise<unknown> {
  const { action } = await import("../routes/app._index");
  try {
    return await action({
      request: new Request("https://app.example/app", {
        method: "POST",
        body: new URLSearchParams(fields),
      }),
      params: {},
      context: {},
    } as unknown as ActionFunctionArgs);
  } catch (thrown) {
    return thrown;
  }
}

const WRITES: Record<string, string>[] = [{ intent: "syncCatalog" }];

// Each test counts afresh: the answer is reused per shop for a minute.
beforeEach(() => {
  forgetPlanLimitCountsForTests();
});

describe("Home page plan gate (SEC-18)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    loadLowStockPreview.mockResolvedValue({
      worksheet: null,
      outOfStockCount: 0,
      lowCount: 0,
      healthyCount: 0,
      notSellingCount: 0,
      overstockedCount: 0,
      lines: [],
    });
    readShopReportingProfile.mockResolvedValue({
      ianaTimezone: "America/New_York",
      currencyCode: "USD",
      installedAt: new Date("2026-01-01T00:00:00Z"),
    });
    loadOverdueOrdersPreview.mockResolvedValue({ count: 0, lines: [] });
    loadActivitySummary.mockResolvedValue({
      ordersPlaced: 0,
      receiptsPosted: 0,
      countsCompleted: 0,
    });
    loadSmallWins.mockResolvedValue({
      receivedOrders: { count: 0, lines: [] },
      backInStock: null,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it.each([
    ["an inactive plan", { subscriptionActive: false }],
    ["no settings row", null],
  ])("refuses every action with 403 for %s", async (_label, settings) => {
    db.shopSettings.findUnique.mockResolvedValue(settings);

    for (const fields of WRITES) {
      const result = await post(fields);
      expect(result).toBeInstanceOf(Response);
      expect((result as Response).status).toBe(403);
    }
    expect(enqueueCatalogSync).not.toHaveBeenCalled();
    expect(enqueueOrderFactsSync).not.toHaveBeenCalled();
  });

  it("lets the actions through with an active plan", async () => {
    db.shopSettings.findUnique.mockResolvedValue({ subscriptionActive: true });

    expect(await post(WRITES[0])).toEqual({ synced: true });
    expect(enqueueCatalogSync).toHaveBeenCalledTimes(1);
    expect(enqueueOrderFactsSync).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["an inactive plan", { subscriptionActive: false }],
    ["an active plan", { subscriptionActive: true }],
  ])("lets a shop with %s close the tour", async (_label, settings) => {
    db.shopSettings.findUnique.mockResolvedValue(settings);

    expect(await post({ intent: "closeTour" })).toEqual({ tourClosed: true });
    expect(db.shopSettings.updateMany).toHaveBeenCalledWith({
      where: { appTourClosedAt: null },
      data: { appTourClosedAt: expect.any(Date) },
    });
    expect(enqueueCatalogSync).not.toHaveBeenCalled();
  });

  it.each([
    ["has not closed it", null, true],
    ["closed it", new Date("2026-12-18T12:00:00Z"), false],
  ])(
    "Home shows the tour to a store that %s",
    async (_label, appTourClosedAt, shown) => {
      db.shopSettings.findUnique.mockResolvedValue({
        subscriptionActive: true,
        appTourClosedAt,
      });
      page.loaderData = await load();
      const { default: Dashboard } = await import("../routes/app._index");

      const html = renderToStaticMarkup(createElement(Dashboard));

      expect(html.includes('heading="Tour ProPo"')).toBe(shown);
      expect(html.includes("Take the tour")).toBe(!shown);
    },
  );

  it("ignores the retired alert dismissal: it changes nothing", async () => {
    db.shopSettings.findUnique.mockResolvedValue({ subscriptionActive: true });

    expect(await post({ intent: "ackAlert", alertId: "alert-1" })).toEqual({
      ok: false,
    });
  });

  it.each([
    ["no settings row", null, false, false],
    [
      "an inactive plan",
      { subscriptionActive: false, subscriptionPlan: null },
      false,
      false,
    ],
    [
      "an active plan",
      { subscriptionActive: true, subscriptionPlan: "growth" },
      true,
      false,
    ],
    [
      "an active plan set to end later",
      {
        subscriptionActive: true,
        subscriptionPlan: "growth",
        subscriptionEndsAt: new Date(Date.now() + 86_400_000),
      },
      true,
      false,
    ],
    [
      "a plan whose recorded end has passed",
      {
        subscriptionActive: true,
        subscriptionPlan: "growth",
        subscriptionEndsAt: new Date(Date.now() - 1_000),
      },
      false,
      true,
    ],
  ])(
    "Home's page load reads the plan for %s and writes nothing",
    async (_label, settings, active, ended) => {
      db.shopSettings.findUnique.mockResolvedValue(settings);

      const data = await load();

      expect(data.planActive).toBe(active);
      expect(data.planEnded).toBe(ended);
      expect(db.shopSettings.upsert).not.toHaveBeenCalled();
    },
  );

  it.each([
    [
      "ended",
      new Date(Date.now() - 1_000),
      "Your ProPo plan&#x27;s end date has passed",
    ],
    [
      "never had one",
      undefined,
      "An active ProPo plan is needed to make changes",
    ],
  ])(
    "Home shows the banner for a shop whose plan %s",
    async (_label, subscriptionEndsAt, heading) => {
      db.shopSettings.findUnique.mockResolvedValue(
        subscriptionEndsAt
          ? { subscriptionActive: true, subscriptionEndsAt }
          : null,
      );
      page.loaderData = await load();
      const { default: Dashboard } = await import("../routes/app._index");

      const html = renderToStaticMarkup(createElement(Dashboard));

      expect(html).toContain(`heading="${heading}"`);
    },
  );

  it.each([
    ["essentials", false],
    ["growth", true],
  ])("on %s, Home explains POS as included: %s", async (subscriptionPlan, included) => {
    db.shopSettings.findUnique.mockResolvedValue({
      subscriptionActive: true,
      subscriptionPlan,
    });
    page.loaderData = await load();
    const { default: Dashboard } = await import("../routes/app._index");

    const html = renderToStaticMarkup(createElement(Dashboard));

    expect(html.includes("tap Add tile")).toBe(included);
    expect(
      html.includes("ProPo in Shopify POS comes with the Growth and Pro plans."),
    ).toBe(!included);
    // The camera scan in the Shopify app is in the admin, on every plan.
    expect(html).toContain("open Inventory in the Shopify app");
  });

  describe("a shop over its plan's limits (owner decision 4)", () => {
    beforeEach(() => {
      db.shopSettings.findUnique.mockResolvedValue({
        subscriptionActive: true,
        subscriptionPlan: "essentials",
        subscriptionEndsAt: null,
      });
      db.shopifyLocationFact.count.mockResolvedValue(3);
    });
    afterEach(() => {
      db.shopifyLocationFact.count.mockResolvedValue(1);
    });

    it("shows why new work is paused and keeps the sync open", async () => {
      page.loaderData = await load();
      const { default: Dashboard } = await import("../routes/app._index");

      const html = renderToStaticMarkup(createElement(Dashboard));

      expect(page.loaderData).toMatchObject({ planActive: true });
      expect(html).toContain(
        'heading="This store is over its ProPo plan&#x27;s limits"',
      );
      expect(html).toContain(
        "Over the Essentials plan: 3 active locations (1 included).",
      );
    });

    it("may still sync the catalog, which brings the counts back down", async () => {
      expect(await post(WRITES[0])).toEqual({ synced: true });
      expect(enqueueCatalogSync).toHaveBeenCalledTimes(1);
      expect(db.shopifyLocationFact.count).not.toHaveBeenCalled();
    });
  });

  describe("a shop close to its plan's limits", () => {
    beforeEach(() => {
      db.shopSettings.findUnique.mockResolvedValue({
        subscriptionActive: true,
        subscriptionPlan: "essentials",
        subscriptionEndsAt: null,
      });
      db.shopifyVariantFact.count.mockResolvedValue(2_000);
    });
    afterEach(() => {
      db.shopifyVariantFact.count.mockResolvedValue(1);
    });

    it("warns before the block, without pausing anything", async () => {
      page.loaderData = await load();
      const { default: Dashboard } = await import("../routes/app._index");

      const html = renderToStaticMarkup(createElement(Dashboard));

      expect(page.loaderData).toMatchObject({
        planActive: true,
        overLimit: null,
      });
      expect(html).toContain(
        'heading="Close to your ProPo plan&#x27;s limits"',
      );
      expect(html).toContain(
        "Close to the Essentials plan&#x27;s limits: 2,000 active variants of 2,500.",
      );
      expect(html).not.toContain("over its ProPo plan");
      expect(html).toContain(
        '<s-link href="/app/billing">Open Billing</s-link>',
      );
      // One count per limit serves both the block check and the warning.
      expect(db.shopifyVariantFact.count).toHaveBeenCalledTimes(1);
      expect(await post(WRITES[0])).toEqual({ synced: true });
    });

    it("warns no one when every limit is below 80% (R267-2)", async () => {
      db.shopifyVariantFact.count.mockResolvedValue(1_999);

      page.loaderData = await load();
      const { default: Dashboard } = await import("../routes/app._index");
      const html = renderToStaticMarkup(createElement(Dashboard));

      expect(page.loaderData).toMatchObject({
        overLimit: null,
        nearLimit: null,
      });
      expect(html).not.toContain("Close to your ProPo plan");
    });

    it("shows only the block when one limit is over and another near (R267-2)", async () => {
      db.shopSettings.findUnique.mockResolvedValue({
        subscriptionActive: true,
        subscriptionPlan: "growth",
        subscriptionEndsAt: null,
      });
      // Growth: 6 of 5 locations is over; 12,000 of 15,000 variants is near.
      db.shopifyLocationFact.count.mockResolvedValue(6);
      db.shopifyVariantFact.count.mockResolvedValue(12_000);

      const data = await load();

      expect(data.overLimit).toContain("Over the Growth plan");
      expect(data.nearLimit).toBeNull();
      db.shopifyLocationFact.count.mockResolvedValue(1);
    });

    it("shows only the block once a limit is exceeded", async () => {
      db.shopifyVariantFact.count.mockResolvedValue(2_600);

      const data = await load();

      expect(data.overLimit).toContain("Over the Essentials plan");
      expect(data.nearLimit).toBeNull();
    });

    it("warns no one without an active plan", async () => {
      db.shopSettings.findUnique.mockResolvedValue({
        subscriptionActive: false,
        subscriptionPlan: "essentials",
      });

      const data = await load();

      expect(data.nearLimit).toBeNull();
      expect(db.shopifyVariantFact.count).not.toHaveBeenCalled();
    });
  });

  it("hands Home a few low-stock lines with a readable name, not the alert table", async () => {
    db.shopSettings.findUnique.mockResolvedValue({ subscriptionActive: true });
    loadLowStockPreview.mockResolvedValue({
      worksheet: {
        generatedAt: new Date("2026-12-04T10:00:00Z"),
        allLocations: false,
        locationName: "Main street",
        selection: { vendor: "Acme", productType: null, supplierId: null },
      },
      outOfStockCount: 2,
      lowCount: 7,
      healthyCount: 30,
      notSellingCount: 5,
      overstockedCount: 4,
      lines: [
        {
          variantGid: "gid://shopify/ProductVariant/1",
          productTitle: "Tea",
          variantTitle: "Default Title",
          sku: "TEA-1",
          status: "OUT_OF_STOCK",
          available: 0,
          daysOfStock: null,
        },
        {
          variantGid: "gid://shopify/ProductVariant/2",
          productTitle: "Mug",
          variantTitle: "Blue",
          sku: null,
          status: "LOW",
          available: 3,
          daysOfStock: { toFixed: () => "4.5" },
        },
      ],
    });

    const data = await load();

    expect(loadLowStockPreview).toHaveBeenCalledWith(db, 5, 120);
    expect(data.lowStock).toEqual({
      hasWorksheet: true,
      generatedAt: "2026-12-04T10:00:00.000Z",
      outOfStockCount: 2,
      lowCount: 7,
      healthyCount: 30,
      notSellingCount: 5,
      overstockedCount: 4,
      salesImport: null,
      limits: ["Main street only", "vendor Acme"],
      lines: [
        {
          variantGid: "gid://shopify/ProductVariant/1",
          name: "Tea",
          sku: "TEA-1",
          outOfStock: true,
          available: 0,
          daysOfStock: null,
        },
        {
          variantGid: "gid://shopify/ProductVariant/2",
          name: "Mug - Blue",
          sku: null,
          outOfStock: false,
          available: 3,
          daysOfStock: "4.5",
        },
      ],
    });
  });

  it("says there is no worksheet yet instead of showing zeros", async () => {
    db.shopSettings.findUnique.mockResolvedValue({ subscriptionActive: true });

    const data = await load();

    expect(data.lowStock).toMatchObject({ hasWorksheet: false, lines: [] });
    expect(data.lowStock.generatedAt).toBeNull();
  });

  it("warns that low stock is incomplete while a new store's orders are still being imported", async () => {
    db.shopSettings.findUnique.mockResolvedValue({ subscriptionActive: true });
    const { default: Dashboard } = await import("../routes/app._index");
    const heading = "Your order history is still being imported";
    const home = async (orderHistory: string, worksheet: object | null) => {
      readOrderHistoryStatus.mockResolvedValueOnce(orderHistory);
      loadLowStockPreview.mockResolvedValue({
        worksheet: worksheet && {
          generatedAt: new Date("2026-12-04T10:00:00Z"),
          allLocations: true,
          locationName: null,
          selection: { vendor: null, productType: null, supplierId: null },
          ...worksheet,
        },
        outOfStockCount: 0,
        lowCount: 0,
        healthyCount: 0,
        notSellingCount: 0,
        overstockedCount: 0,
        lines: [],
      });
      page.loaderData = await load();
      return renderToStaticMarkup(createElement(Dashboard));
    };

    expect(await home("importing", { orderHistory: "importing" })).toContain(heading);
    expect(await home("importing", null)).toContain(heading);
    expect(await home("ready", { orderHistory: "importing" })).toContain(
      "The forecast was run before your order history was in",
    );
    const complete = await home("ready", { orderHistory: "ready" });
    expect(complete).not.toContain(heading);
    expect(complete).not.toContain("before your order history was in");
  });

  it("asks for overdue orders on the shop's own calendar day, five at most", async () => {
    db.shopSettings.findUnique.mockResolvedValue({ subscriptionActive: true });
    // 02:00 UTC on the 11th is still the evening of the 10th in New York.
    vi.useFakeTimers({ now: new Date("2026-12-11T02:00:00Z") });

    await load();

    expect(loadOverdueOrdersPreview).toHaveBeenCalledWith(
      db,
      "2026-12-10",
      5,
    );
  });

  it("hands Home the overdue count and lines, and shows them with a link to each order", async () => {
    db.shopSettings.findUnique.mockResolvedValue({ subscriptionActive: true });
    loadOverdueOrdersPreview.mockResolvedValue({
      count: 7,
      lines: [
        {
          id: "po-1",
          poNumber: "PO-1001",
          supplierName: "Northwind",
          expectedOn: "2026-12-01",
          daysLate: 9,
        },
      ],
    });
    page.loaderData = await load();
    const { default: Dashboard } = await import("../routes/app._index");

    const html = renderToStaticMarkup(createElement(Dashboard));

    expect(html).toContain('heading="Overdue orders"');
    expect(html).toContain("7 purchase orders are past the expected date");
    expect(html).toContain('href="/app/purchase-orders/po-1"');
    expect(html).toContain("PO-1001");
    expect(html).toContain("Northwind");
    expect(html).toContain("2026-12-01");
    expect(html).toContain(">9<");
    // The list's Overdue view uses the same rule and has no date range, so
    // its count agrees with Home's (R262-1).
    expect(html).toContain('href="/app/purchase-orders?view=overdue"');
    expect(html).not.toContain("/app/reports/purchase-orders");
  });

  it("says nothing is overdue instead of showing an empty table", async () => {
    db.shopSettings.findUnique.mockResolvedValue({ subscriptionActive: true });
    page.loaderData = await load();
    const { default: Dashboard } = await import("../routes/app._index");

    const html = renderToStaticMarkup(createElement(Dashboard));

    expect(html).toContain("No purchase order is past its expected date");
    expect(html).not.toContain("Days late");
  });

  it("still loads Home, without overdue orders, until the shop's time zone is synced", async () => {
    db.shopSettings.findUnique.mockResolvedValue({ subscriptionActive: true });
    readShopReportingProfile.mockResolvedValue({
      ianaTimezone: null,
      currencyCode: null,
      installedAt: new Date("2026-01-01T00:00:00Z"),
    });
    page.loaderData = await load();
    const { default: Dashboard } = await import("../routes/app._index");

    const html = renderToStaticMarkup(createElement(Dashboard));

    expect((page.loaderData as { overdueOrders: unknown }).overdueOrders).toBeNull();
    expect(loadOverdueOrdersPreview).not.toHaveBeenCalled();
    expect(html).toContain("once your store&#x27;s time zone has been");
  });

  it("asks for the week's good news on the shop's own calendar day, three orders at most", async () => {
    db.shopSettings.findUnique.mockResolvedValue({ subscriptionActive: true });
    vi.useFakeTimers({ now: new Date("2026-12-11T02:00:00Z") });

    await load();

    expect(loadSmallWins).toHaveBeenCalledWith(
      db,
      new Date("2026-12-11T02:00:00Z"),
      "2026-12-10",
      3,
    );
  });

  it("shows received orders and items back in stock, and counts the orders it does not name", async () => {
    db.shopSettings.findUnique.mockResolvedValue({ subscriptionActive: true });
    loadSmallWins.mockResolvedValue({
      receivedOrders: {
        count: 4,
        lines: [
          {
            id: "po-9",
            poNumber: "PO-1042",
            supplierName: "Northwind",
            unitsReceived: 120,
          },
        ],
      },
      backInStock: { count: 3, from: "2026-12-03", to: "2026-12-10" },
    });
    page.loaderData = await load();
    const { default: Dashboard } = await import("../routes/app._index");

    const html = renderToStaticMarkup(createElement(Dashboard));

    expect(html).toContain('heading="Good news this week"');
    expect(html).toContain('href="/app/purchase-orders/po-9"');
    expect(html).toContain("PO-1042");
    expect(html).toContain("arrived in full");
    expect(html).toContain("120");
    expect(html).toContain("3 more arrived in full.");
    expect(html).toContain("3 items are");
    expect(html).toContain("back in stock since 2026-12-03");
  });

  it("shows no good-news card when there is none", async () => {
    db.shopSettings.findUnique.mockResolvedValue({ subscriptionActive: true });
    loadSmallWins.mockResolvedValue({
      receivedOrders: { count: 0, lines: [] },
      backInStock: { count: 0, from: "2026-12-03", to: "2026-12-10" },
    });
    page.loaderData = await load();
    const { default: Dashboard } = await import("../routes/app._index");

    expect(renderToStaticMarkup(createElement(Dashboard))).not.toContain(
      "Good news this week",
    );
  });

  it("asks for no good news until the shop's time zone is synced", async () => {
    db.shopSettings.findUnique.mockResolvedValue({ subscriptionActive: true });
    readShopReportingProfile.mockResolvedValue({
      ianaTimezone: null,
      currencyCode: null,
      installedAt: new Date("2026-01-01T00:00:00Z"),
    });

    const data = (await load()) as { smallWins: unknown };

    expect(data.smallWins).toBeNull();
    expect(loadSmallWins).not.toHaveBeenCalled();
  });

  it("asks for the last 30 days of activity up to the one clock Home uses", async () => {
    db.shopSettings.findUnique.mockResolvedValue({ subscriptionActive: true });
    vi.useFakeTimers({ now: new Date("2026-12-11T02:00:00Z") });

    await load();

    expect(loadActivitySummary).toHaveBeenCalledWith(
      db,
      new Date("2026-11-11T02:00:00Z"),
      new Date("2026-12-11T02:00:00Z"),
    );
  });

  it("tells the merchant what they did, with singular and plural wording", async () => {
    db.shopSettings.findUnique.mockResolvedValue({ subscriptionActive: true });
    loadActivitySummary.mockResolvedValue({
      ordersPlaced: 1,
      receiptsPosted: 3,
      countsCompleted: 1,
    });
    page.loaderData = await load();
    const { default: Dashboard } = await import("../routes/app._index");

    const html = renderToStaticMarkup(createElement(Dashboard));

    expect(html).toContain('heading="Your last 30 days"');
    expect(html).toContain("1 order placed");
    expect(html).toContain("3 deliveries");
    expect(html).toContain("1 stock count completed");
  });

  it("shows no activity card when nothing was done", async () => {
    db.shopSettings.findUnique.mockResolvedValue({ subscriptionActive: true });
    page.loaderData = await load();
    const { default: Dashboard } = await import("../routes/app._index");

    expect(renderToStaticMarkup(createElement(Dashboard))).not.toContain(
      "Your last 30 days",
    );
  });

  it("opens on Home with a plan-ended banner for a shop that had a plan (owner decision 2026-12-22)", async () => {
    // Only Shopify's own record can say that a plan is over (R219-6).
    vi.stubEnv("SHOPIFY_PARTNER_ORG_ID", "1234");
    vi.stubEnv("SHOPIFY_PARTNER_API_ACCESS_TOKEN", "fixture");
    vi.stubEnv("SHOPIFY_APP_GID", "gid://shopify/App/1");
    const render = async (
      hadPlan: boolean,
      subscriptionPlan: string | null = null,
    ) => {
      db.shopSettings.findUnique.mockResolvedValue({
        subscriptionActive: false,
        subscriptionPlan,
        subscriptionEndsAt: null,
        trialEndsAt: null,
        hadPlan,
      });
      page.loaderData = await load();
      const { default: Dashboard } = await import("../routes/app._index");
      return renderToStaticMarkup(createElement(Dashboard));
    };

    const ended = await render(true);
    expect(ended).toContain('heading="Your ProPo plan has ended"');
    expect(ended).toContain(
      "Your ProPo records can still be viewed and exported.",
    );
    expect(await render(false)).not.toContain("Your ProPo plan has ended");

    // Still subscribed, to a plan the catalog does not know (R219-6).
    const unknown = await render(true, "legacy-gold");
    expect(unknown).not.toContain("has ended");
    expect(unknown).toContain('heading="Subscription not recognized"');
    expect(unknown).not.toContain("No active plan.");
    expect(unknown).not.toContain("legacy-gold");

    vi.stubEnv("SHOPIFY_PARTNER_API_ACCESS_TOKEN", "");
    vi.stubEnv("SHOPIFY_PARTNER_ORG_ID", "");
    vi.stubEnv("SHOPIFY_APP_GID", "");
    const unsure = await render(true);
    expect(unsure).not.toContain("has ended");
    expect(unsure).toContain(
      'heading="An active ProPo plan is needed to make changes"',
    );
  });

  describe("trial-end reminder", () => {
    const NOW = new Date("2026-12-20T12:00:00Z");
    const settingsEndingIn = (hours: number | null) => ({
      subscriptionActive: true,
      subscriptionPlan: "growth",
      subscriptionEndsAt: null,
      trialEndsAt:
        hours === null ? null : new Date(NOW.getTime() + hours * 3_600_000),
    });

    it("hands Home a notice with the days left and what the shop did, in the last three days", async () => {
      vi.useFakeTimers({ now: NOW });
      db.shopSettings.findUnique.mockResolvedValue(settingsEndingIn(50));
      loadActivitySummary.mockResolvedValue({
        ordersPlaced: 2,
        receiptsPosted: 0,
        countsCompleted: 1,
      });

      page.loaderData = await load();
      const { default: Dashboard } = await import("../routes/app._index");
      const html = renderToStaticMarkup(createElement(Dashboard));

      expect(
        (page.loaderData as { trialNotice: unknown }).trialNotice,
      ).toEqual({
        daysLeft: 3,
        activitySummary: "2 orders placed and 1 stock count completed",
      });
      expect(html).toContain('heading="Your free trial ends in 3 days"');
      expect(html).toContain("2 orders placed and 1 stock count completed");
    });

    it("shows nothing more than three days out, after the end passed since the last plan read, or without a trial", async () => {
      vi.useFakeTimers({ now: NOW });
      for (const hours of [73, -2, null]) {
        db.shopSettings.findUnique.mockResolvedValue(settingsEndingIn(hours));
        page.loaderData = await load();
        const { default: Dashboard } = await import("../routes/app._index");

        expect(
          (page.loaderData as { trialNotice: unknown }).trialNotice,
        ).toBeNull();
        expect(renderToStaticMarkup(createElement(Dashboard))).not.toContain(
          "Your free trial",
        );
      }
    });

    it("shows nothing beside the plan-ended banner when a stale snapshot still holds a trial end", async () => {
      vi.useFakeTimers({ now: NOW });
      db.shopSettings.findUnique.mockResolvedValue({
        ...settingsEndingIn(50),
        subscriptionEndsAt: new Date(NOW.getTime() - 3_600_000),
      });

      page.loaderData = await load();
      const { default: Dashboard } = await import("../routes/app._index");
      const html = renderToStaticMarkup(createElement(Dashboard));

      expect(
        (page.loaderData as { planActive: boolean }).planActive,
      ).toBe(false);
      expect(
        (page.loaderData as { trialNotice: unknown }).trialNotice,
      ).toBeNull();
      expect(html).not.toContain("Your free trial");
    });

    it("shows nothing for a shop with no settings row yet", async () => {
      db.shopSettings.findUnique.mockResolvedValue(null);

      const data = (await load()) as { trialNotice: unknown };

      expect(data.trialNotice).toBeNull();
    });
  });
});

describe("Home during and after a store's first sync", () => {
  type HomeData = {
    cachedVariants: number;
    setupGuide: ReturnType<typeof buildSetupGuide>;
    smallWins: unknown;
    syncStatus: {
      inProgress: boolean;
      rows: Record<string, unknown>[];
    };
  };

  async function render(change: (data: HomeData) => void): Promise<string> {
    vi.clearAllMocks();
    loadLowStockPreview.mockResolvedValue({
      worksheet: null,
      outOfStockCount: 0,
      lowCount: 0,
      healthyCount: 0,
      notSellingCount: 0,
      overstockedCount: 0,
      lines: [],
    });
    readShopReportingProfile.mockResolvedValue({
      ianaTimezone: "America/New_York",
      currencyCode: "USD",
      installedAt: new Date("2026-01-01T00:00:00Z"),
    });
    loadOverdueOrdersPreview.mockResolvedValue({ count: 0, lines: [] });
    loadActivitySummary.mockResolvedValue({
      ordersPlaced: 0,
      receiptsPosted: 0,
      countsCompleted: 0,
    });
    loadSmallWins.mockResolvedValue({
      receivedOrders: { count: 0, lines: [] },
      backInStock: null,
    });
    db.shopSettings.findUnique.mockResolvedValue({
      subscriptionActive: true,
      subscriptionPlan: "growth",
    });
    const data = (await load()) as unknown as HomeData;
    change(data);
    page.loaderData = data;
    const { default: Dashboard } = await import("../routes/app._index");
    return renderToStaticMarkup(createElement(Dashboard));
  }

  const syncedCatalog = (data: HomeData, inProgress: boolean) => {
    data.syncStatus = {
      ...data.syncStatus,
      inProgress,
      rows: [
        {
          domain: "catalog",
          label: "Products",
          badge: { tone: "success", text: "Up to date" },
          lastSucceededAt: inProgress ? null : "2026-12-25T00:00:00.000Z",
        },
      ],
    };
  };

  it("shows Syncing, not a 0, for the variants while the first sync runs", async () => {
    const html = await render((data) => {
      data.cachedVariants = 0;
      syncedCatalog(data, true);
    });

    expect(html).toContain("<s-heading>Syncing…</s-heading>");
    expect(html).toContain("Sync in progress");
  });

  it("shows the real count once there are variants", async () => {
    const html = await render((data) => {
      data.cachedVariants = 12;
      syncedCatalog(data, true);
    });

    expect(html).toContain("<s-heading>12</s-heading>");
    expect(html).not.toContain("Syncing…");
  });

  it("tells a store without products to add them in Shopify, not to sync again", async () => {
    const html = await render((data) => {
      data.cachedVariants = 0;
      data.setupGuide = buildSetupGuide({
        catalogSynced: false,
        locationNames: [],
        supplierCount: 0,
        orderPlaced: false,
        draftOrderId: null,
      });
      syncedCatalog(data, false);
    });

    expect(html).toContain("Your store has no products yet.");
    expect(html).toContain("Add products in Shopify");
  });

  it("says one unit, not 1 units, for a delivery received in full", async () => {
    const html = await render((data) => {
      data.smallWins = {
        receivedOrders: {
          count: 2,
          lines: [
            { id: "a", poNumber: "PO-1", supplierName: "Acme", unitsReceived: 1 },
            { id: "b", poNumber: "PO-2", supplierName: "Acme", unitsReceived: 12 },
          ],
        },
        backInStock: null,
      };
    });

    expect(html).toContain("(1 unit)");
    expect(html).toContain("(12 units)");
  });
});
