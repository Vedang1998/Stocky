/**
 * Retention plan item 3: the receiving page asks for an App Store review only
 * after the shop's first delivery that Shopify confirmed in full and that
 * put stock in.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ActionFunctionArgs } from "react-router";

const { db, receiveDelivery } = vi.hoisted(() => ({
  db: {
    authority: { shopId: "shop-r", myshopifyDomain: "r.myshopify.com" },
    shopSettings: {
      findUnique: vi.fn(async () => ({ subscriptionActive: true })),
    },
    purchaseOrderReceipt: { count: vi.fn() },
  },
  receiveDelivery: vi.fn(),
}));

vi.mock("./purchasing/actor.server", () => ({
  requirePurchasingContext: vi.fn(async () => ({
    db,
    admin: {},
    actor: { type: "STAFF", id: "42" },
    inventoryActor: null,
  })),
}));
vi.mock("./purchasing/purchase-order-actions.server", () => ({
  receiveDelivery,
}));

const RECEIVED = {
  ok: true,
  notice: "Receipt 1: 4 units received.",
  warning: null,
  received: [{ variantGid: "gid://shopify/ProductVariant/1", units: 4 }],
};

async function receive(): Promise<unknown> {
  const { action } =
    await import("../routes/app.purchase-orders_.$id_.receive");
  return action({
    request: new Request("https://app.example/app", {
      method: "POST",
      body: new URLSearchParams({ idempotencyKey: "key-1" }),
    }),
    params: { id: "po-1" },
    context: {},
  } as unknown as ActionFunctionArgs);
}

describe("review prompt after receiving", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("asks after the shop's first receipt Shopify confirmed in full", async () => {
    receiveDelivery.mockResolvedValue(RECEIVED);
    db.purchaseOrderReceipt.count.mockResolvedValue(1);

    expect(await receive()).toEqual({ ...RECEIVED, askForReview: true });
    expect(db.purchaseOrderReceipt.count).toHaveBeenCalledWith({
      where: { status: "POSTED", lines: { some: { postedQty: { gt: 0 } } } },
      take: 2,
    });
  });

  it("does not ask once the shop has received in full before", async () => {
    receiveDelivery.mockResolvedValue(RECEIVED);
    db.purchaseOrderReceipt.count.mockResolvedValue(2);

    expect(await receive()).toMatchObject({ askForReview: false });
  });

  it("does not ask when Shopify has not confirmed all of the delivery", async () => {
    receiveDelivery.mockResolvedValue({
      ...RECEIVED,
      notice: "Receipt 1 recorded.",
      warning: "Shopify has not confirmed every line yet.",
    });

    expect(await receive()).toMatchObject({ askForReview: false });
    expect(db.purchaseOrderReceipt.count).not.toHaveBeenCalled();
  });

  it("does not ask when the delivery was rejected in full", async () => {
    receiveDelivery.mockResolvedValue({
      ...RECEIVED,
      notice: "Receipt 1: 6 units rejected. No stock changed.",
      received: [],
    });
    db.purchaseOrderReceipt.count.mockResolvedValue(1);

    expect(await receive()).toMatchObject({ askForReview: false });
    expect(db.purchaseOrderReceipt.count).not.toHaveBeenCalled();
  });

  it("still reports the posted receipt when the count fails", async () => {
    receiveDelivery.mockResolvedValue(RECEIVED);
    db.purchaseOrderReceipt.count.mockRejectedValue(
      new Error("connection lost"),
    );
    vi.spyOn(console, "error").mockImplementation(() => {});

    expect(await receive()).toEqual({ ...RECEIVED, askForReview: false });
  });

  it("passes a refused receipt through untouched", async () => {
    const refused = {
      ok: false,
      error: "Fix the highlighted fields.",
      fieldErrors: {},
      idempotencyKey: "key-1",
    };
    receiveDelivery.mockResolvedValue(refused);

    expect(await receive()).toEqual(refused);
    expect(db.purchaseOrderReceipt.count).not.toHaveBeenCalled();
  });
});
