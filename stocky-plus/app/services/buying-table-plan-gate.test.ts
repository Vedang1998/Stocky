/**
 * The Buying Table's actions refuse a shop without an active plan on the
 * server, not only by hiding the forms.
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";

const { db } = vi.hoisted(() => ({
  db: {
    authority: {
      shopId: "shop-no-plan",
      myshopifyDomain: "no-plan.myshopify.com",
    },
    shopSettings: { findUnique: vi.fn(), upsert: vi.fn() },
    supplier: { findFirst: vi.fn(), findMany: vi.fn(async () => []) },
    supplierSkuMapping: { findFirst: vi.fn() },
    purchaseOrder: { create: vi.fn() },
    forecastOverride: { upsert: vi.fn(), deleteMany: vi.fn() },
  },
}));

const page = vi.hoisted(() => ({ loaderData: undefined as unknown }));

vi.mock("react-router", async () => {
  const actual =
    await vi.importActual<typeof import("react-router")>("react-router");
  return {
    ...actual,
    useLoaderData: () => page.loaderData,
    useActionData: () => undefined,
    useNavigation: () => ({ state: "idle" }),
  };
});

vi.mock("../tenant/require-admin-tenant.server", () => ({
  requireAdminTenant: vi.fn(async () => ({
    tenant: { myshopifyDomain: "no-plan.myshopify.com" },
    db,
  })),
}));
vi.mock("./landed-cost.server", () => ({ resolveTieredUnitCost: vi.fn() }));
vi.mock("./shopify-gql.server", () => ({
  fetchInventoryLevels: vi.fn(),
  fetchLocations: vi.fn(async () => []),
}));
vi.mock("./forecasting.server", () => ({ computeForecast: vi.fn() }));

async function post(fields: Record<string, string>): Promise<unknown> {
  const { action } = await import("../routes/app.buying-table");
  try {
    return await action({
      request: new Request("https://app.example/app/buying-table", {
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

const WRITES: Array<Record<string, string>> = [
  {
    intent: "createPO",
    supplierId: "supplier-1",
    locationId: "gid://shopify/Location/1",
    "qty-map-a": "5",
  },
  {
    intent: "setLookback",
    variantId: "gid://shopify/ProductVariant/1",
    locationId: "gid://shopify/Location/1",
    lookbackStart: "2026-10-01",
    lookbackEnd: "2026-11-01",
  },
  {
    intent: "clearLookback",
    variantId: "gid://shopify/ProductVariant/1",
    locationId: "gid://shopify/Location/1",
  },
];

describe("Buying Table plan gate", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  for (const snapshot of [{ subscriptionActive: false }, null]) {
    it(`refuses every write with 403 when the plan snapshot is ${JSON.stringify(snapshot)}`, async () => {
      db.shopSettings.findUnique.mockResolvedValue(snapshot);

      for (const fields of WRITES) {
        const result = await post(fields);
        expect(result, fields.intent).toBeInstanceOf(Response);
        expect((result as Response).status, fields.intent).toBe(403);
      }

      expect(db.supplier.findFirst).not.toHaveBeenCalled();
      expect(db.purchaseOrder.create).not.toHaveBeenCalled();
      expect(db.forecastOverride.upsert).not.toHaveBeenCalled();
      expect(db.forecastOverride.deleteMany).not.toHaveBeenCalled();
    });
  }

  it("lets the writes through with an active plan", async () => {
    db.shopSettings.findUnique.mockResolvedValue({ subscriptionActive: true });

    expect(await post(WRITES[1])).toEqual({ ok: true });
    expect(await post(WRITES[2])).toEqual({ ok: true });
    expect(db.forecastOverride.upsert).toHaveBeenCalledTimes(1);
    expect(db.forecastOverride.deleteMany).toHaveBeenCalledTimes(1);
  });

  it("has no way to give a shop a plan: the retired development activation is refused and writes nothing", async () => {
    vi.stubEnv("ALLOW_DEV_SUBSCRIPTION_ACTIVATE", "true");
    vi.stubEnv("NODE_ENV", "development");
    try {
      db.shopSettings.findUnique.mockResolvedValue(null);
      const refused = await post({ intent: "devActivate" });
      expect(refused).toBeInstanceOf(Response);
      expect((refused as Response).status).toBe(403);

      db.shopSettings.findUnique.mockResolvedValue({
        subscriptionActive: true,
      });
      expect(await post({ intent: "devActivate" })).toEqual({ ok: false });
      expect(db.shopSettings.upsert).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each([
    ["no plan", null, false],
    [
      "a plan whose stored end has passed",
      {
        subscriptionActive: true,
        subscriptionEndsAt: new Date(Date.now() - 1_000),
      },
      true,
    ],
  ])(
    "locks the page for %s and says which (R211-1)",
    async (_label, settings, planEnded) => {
      db.shopSettings.findUnique.mockResolvedValue(settings);
      const { loader } = await import("../routes/app.buying-table");

      const data = await loader({
        request: new Request("https://app.example/app/buying-table"),
        params: {},
        context: {},
      } as unknown as LoaderFunctionArgs);

      expect(data).toMatchObject({ gated: true, planEnded });

      // The locked page says which (R211-5).
      page.loaderData = data;
      const { default: BuyingTable } =
        await import("../routes/app.buying-table");
      const html = renderToStaticMarkup(createElement(BuyingTable));
      expect(html).toContain('href="/app/billing"');
      if (planEnded) {
        expect(html).toContain(
          'heading="Your ProPo plan&#x27;s end date has passed"',
        );
        expect(html).toContain("Open Billing");
        expect(html).not.toContain("needs an active plan");
      } else {
        expect(html).toContain(
          'heading="The Buying Table needs an active plan"',
        );
        expect(html).toContain("View plans");
        expect(html).not.toContain("end date has passed");
      }
    },
  );
});
