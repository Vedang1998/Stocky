import { describe, expect, it, vi } from "vitest";

const requireActivePlanSnapshot = vi.fn();
vi.mock("../../billing/entitlements.server", async () => ({
  ...(await vi.importActual<typeof import("../../billing/entitlements.server")>(
    "../../billing/entitlements.server",
  )),
  requireActivePlanSnapshot: (...args: unknown[]) => requireActivePlanSnapshot(...args),
}));

const { POS_NO_PLAN_MESSAGE, requirePosPlan, requirePosPlanFor } = await import("./pos-plan.server");
const { PosApiError } = await import("./pos-api.server");

const db = {} as never;

describe("requirePosPlan", () => {
  it("passes when the shop has an active plan", async () => {
    requireActivePlanSnapshot.mockResolvedValueOnce(undefined);
    await expect(requirePosPlan(db)).resolves.toBeUndefined();
  });

  it("turns the plain-text 403 into a POS error that carries a POS-readable message", async () => {
    requireActivePlanSnapshot.mockRejectedValueOnce(new Response("no plan", { status: 403 }));
    const error = await requirePosPlan(db).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(PosApiError);
    expect(error).toMatchObject({ status: 403, code: "forbidden", message: POS_NO_PLAN_MESSAGE });
  });

  it("lets the gate read an ended plan again with an Admin client for the shop's own domain (R180-5)", async () => {
    requireActivePlanSnapshot.mockResolvedValueOnce(undefined);
    const admin = { graphql: vi.fn() };
    const adminFor = vi.fn(async () => admin);
    const shopDb = { authority: { myshopifyDomain: "till.myshopify.com" } } as never;

    await requirePosPlan(shopDb, adminFor);

    const [gateDb, makeAdmin] = requireActivePlanSnapshot.mock.lastCall as [unknown, () => Promise<unknown>];
    expect(gateDb).toBe(shopDb);
    expect(adminFor).not.toHaveBeenCalled();
    await expect(makeAdmin()).resolves.toBe(admin);
    expect(adminFor).toHaveBeenCalledWith("till.myshopify.com");
  });

  it("lets any other failure through", async () => {
    const failure = new Error("database down");
    requireActivePlanSnapshot.mockRejectedValueOnce(failure);
    await expect(requirePosPlan(db)).rejects.toBe(failure);
  });
});

describe("requirePosPlanFor (owner decision 2026-12-11, 5)", () => {
  it("lets staff finish a document in progress without an active plan", async () => {
    vi.spyOn(console, "info").mockImplementation(() => {});
    requireActivePlanSnapshot.mockClear();
    const findUnique = vi.fn(async () => ({ subscriptionActive: false, subscriptionPlan: null, subscriptionEndsAt: null }));
    const shopDb = {
      authority: { shopId: "shop-till", myshopifyDomain: "till.myshopify.com" },
      shopSettings: { findUnique },
    } as never;
    const adminFor = vi.fn();

    await expect(requirePosPlanFor("finish", shopDb, adminFor)).resolves.toBeUndefined();
    expect(requireActivePlanSnapshot).not.toHaveBeenCalled();
    expect(adminFor).not.toHaveBeenCalled();
  });

  it("still refuses to start new work without a plan, as a POS error", async () => {
    requireActivePlanSnapshot.mockRejectedValueOnce(new Response("no plan", { status: 403 }));
    const error = await requirePosPlanFor("start", db).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(PosApiError);
    expect(error).toMatchObject({ status: 403, message: POS_NO_PLAN_MESSAGE });
  });
});
