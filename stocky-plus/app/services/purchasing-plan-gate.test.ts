/**
 * The purchasing and bundle actions refuse a shop without an active plan on
 * the server, before they reach a service. Steps that finish a purchase
 * order already under way are let through (owner decision 5).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ActionFunctionArgs } from "react-router";

const { db, services } = vi.hoisted(() => ({
  db: {
    authority: {
      shopId: "shop-no-plan",
      myshopifyDomain: "no-plan.myshopify.com",
    },
    shopSettings: { findUnique: vi.fn() },
    shopifyVariantCache: { findMany: vi.fn() },
    bomComponent: { upsert: vi.fn(), deleteMany: vi.fn() },
  },
  services: {
    createSupplierFromForm: vi.fn(),
    runSupplierIntent: vi.fn(),
    createPurchaseOrderDraft: vi.fn(),
    runPurchaseOrderIntent: vi.fn(),
    receiveDelivery: vi.fn(),
  },
}));

const tenant = { myshopifyDomain: "no-plan.myshopify.com" };

vi.mock("../tenant/require-admin-tenant.server", () => ({
  requireAdminTenant: vi.fn(async () => ({ tenant, db, admin: {} })),
}));
vi.mock("./purchasing/actor.server", () => ({
  requirePurchasingContext: vi.fn(async () => ({
    tenant,
    db,
    admin: {},
    actor: { type: "STAFF", id: "42" },
    inventoryActor: null,
  })),
}));
vi.mock("./purchasing/supplier-actions.server", () => ({
  createSupplierFromForm: services.createSupplierFromForm,
  runSupplierIntent: services.runSupplierIntent,
}));
vi.mock("./purchasing/purchase-order-actions.server", () => ({
  runPurchaseOrderIntent: services.runPurchaseOrderIntent,
  receiveDelivery: services.receiveDelivery,
}));
vi.mock("./purchasing/purchase-orders.server", () => ({
  createPurchaseOrderDraft: services.createPurchaseOrderDraft,
  MAX_EXCHANGE_RATE: 1_000_000,
}));
vi.mock("./purchasing/shop-profile.server", () => ({
  readShopProfile: vi.fn(async () => ({ today: "2026-11-19" })),
}));

type RouteModule = {
  action: (args: ActionFunctionArgs) => Promise<unknown>;
};

interface Write {
  name: string;
  route: () => Promise<RouteModule>;
  params: Record<string, string>;
  fields: Record<string, string>;
}

const WRITES: Write[] = [
  {
    name: "create a supplier",
    route: () => import("../routes/app.suppliers_.new"),
    params: {},
    fields: { name: "Acme", currency: "USD" },
  },
  {
    name: "change a supplier",
    route: () => import("../routes/app.suppliers_.$id"),
    params: { id: "supplier-1" },
    fields: { intent: "archive" },
  },
  {
    name: "create a purchase order",
    route: () => import("../routes/app.purchase-orders_.new"),
    params: {},
    fields: {
      supplierId: "supplier-1",
      locationGid: "gid://shopify/Location/1",
      creationKey: "key-1",
      currency: "USD",
    },
  },
  // Extra units are new work (R237-1): asking for them at all needs a plan.
  ...["on", "", "off"].map((allowOverReceipt) => ({
    name: `receive a delivery with allowOverReceipt=${JSON.stringify(allowOverReceipt)}`,
    route: () => import("../routes/app.purchase-orders_.$id_.receive"),
    params: { id: "po-1" },
    fields: { idempotencyKey: "key-3", allowOverReceipt },
  })),
  ...[
    "delete",
    "markSent",
    "markOrdered",
    "duplicate",
    "reverseReceipt",
    "saveDetails",
    "addLine",
    "cancelUnits",
    "saveCharges",
    // Not a step of the page: a misspelt or missing step is not finishing.
    "Close",
    "",
  ].map(purchaseOrderStep),
  {
    name: "add a bundle component",
    route: () => import("../routes/app.bundles"),
    params: {},
    fields: {
      intent: "add",
      bundleVariantId: "gid://shopify/ProductVariant/1",
      componentVariantId: "gid://shopify/ProductVariant/2",
      quantity: "2",
    },
  },
  {
    name: "delete a bundle component",
    route: () => import("../routes/app.bundles"),
    params: {},
    fields: { intent: "delete", id: "component-1" },
  },
];

/** The step on the purchase order page. */
function purchaseOrderStep(intent: string): Write {
  return {
    name: `change a purchase order (${JSON.stringify(intent)})`,
    route: () => import("../routes/app.purchase-orders_.$id"),
    params: { id: "po-1" },
    fields: { intent, version: "1", receiptId: "receipt-1" },
  };
}

/**
 * Steps that finish an order already sent or ordered: receiving a delivery,
 * finishing a receipt Shopify has not confirmed, approving, closing short,
 * cancelling.
 * The services behind them refuse an order in the wrong status.
 */
const FINISHING: Write[] = [
  {
    name: "receive a delivery",
    route: () => import("../routes/app.purchase-orders_.$id_.receive"),
    params: { id: "po-1" },
    fields: { idempotencyKey: "key-2" },
  },
  ...["resumeReceipt", "approve", "close", "cancel"].map(purchaseOrderStep),
];

async function post(write: Write): Promise<unknown> {
  const { action } = await write.route();
  try {
    return await action({
      request: new Request("https://app.example/app", {
        method: "POST",
        body: new URLSearchParams(write.fields),
      }),
      params: write.params,
      context: {},
    } as unknown as ActionFunctionArgs);
  } catch (thrown) {
    return thrown;
  }
}

/** A 403, or the answer that keeps the merchant on the purchase order page. */
const refused = (result: unknown) =>
  result instanceof Response
    ? result.status === 403
    : (result as { needsPlan?: unknown } | null)?.needsPlan === true;

const reached = () =>
  [
    ...Object.values(services),
    db.shopifyVariantCache.findMany,
    db.bomComponent.upsert,
    db.bomComponent.deleteMany,
  ].filter((fn) => fn.mock.calls.length > 0).length;

describe("purchasing and bundle plan gate", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    db.shopifyVariantCache.findMany.mockResolvedValue([
      { shopifyVariantId: "gid://shopify/ProductVariant/1" },
      { shopifyVariantId: "gid://shopify/ProductVariant/2" },
    ]);
    services.createPurchaseOrderDraft.mockResolvedValue({ id: "po-2" });
  });

  for (const snapshot of [{ subscriptionActive: false }, null]) {
    it.each(WRITES)(
      `refuses to $name when the plan snapshot is ${JSON.stringify(snapshot)}`,
      async (write) => {
        db.shopSettings.findUnique.mockResolvedValue(snapshot);

        const result = await post(write);

        expect(refused(result)).toBe(true);
        expect(reached()).toBe(0);
      },
    );
  }

  for (const snapshot of [{ subscriptionActive: false }, null]) {
    it.each(FINISHING)(
      `lets a shop $name when the plan snapshot is ${JSON.stringify(snapshot)}`,
      async (write) => {
        const info = vi.spyOn(console, "info").mockImplementation(() => {});
        db.shopSettings.findUnique.mockResolvedValue(snapshot);

        const result = await post(write);

        expect(refused(result)).toBe(false);
        expect(reached()).toBe(1);
        expect(info).toHaveBeenCalledWith(
          "[billing] finishing a document without an active plan",
          expect.objectContaining({
            shopId: "shop-no-plan",
            document: expect.stringMatching(/^purchase order/),
          }),
        );
      },
    );
  }

  it.each([...WRITES, ...FINISHING])(
    "lets a shop with an active plan $name",
    async (write) => {
      db.shopSettings.findUnique.mockResolvedValue({
        subscriptionActive: true,
      });

      const result = await post(write);

      expect(refused(result)).toBe(false);
      expect(reached()).toBeGreaterThan(0);
    },
  );

  it("keeps a merchant without a plan on the purchase order, with the reason", async () => {
    db.shopSettings.findUnique.mockResolvedValue({ subscriptionActive: false });

    expect(await post(purchaseOrderStep("saveDetails"))).toEqual({
      ok: false,
      intent: "saveDetails",
      error:
        "An active ProPo plan is required for this feature. You can choose a plan from Billing.",
      fieldErrors: {},
      needsPlan: true,
    });
  });
});
