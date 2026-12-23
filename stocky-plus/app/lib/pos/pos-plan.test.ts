import { describe, expect, it, vi } from "vitest";

const requireActivePlanSnapshot = vi.fn();
vi.mock("../../billing/entitlements.server", async () => ({
  ...(await vi.importActual<typeof import("../../billing/entitlements.server")>(
    "../../billing/entitlements.server",
  )),
  requireActivePlanSnapshot: (...args: unknown[]) => requireActivePlanSnapshot(...args),
}));

const { POS_NO_PLAN_MESSAGE, POS_OVER_LIMIT_MESSAGE, requirePosPlanFor } = await import("./pos-plan.server");
const { PosApiError } = await import("./pos-api.server");

const db = {} as never;

describe("requirePosPlanFor(\"start\")", () => {
  it("passes when the shop has an active plan", async () => {
    requireActivePlanSnapshot.mockResolvedValueOnce(undefined);
    await expect(requirePosPlanFor("start", db)).resolves.toBeUndefined();
  });

  it("turns the plain-text 403 into a POS error that carries a POS-readable message", async () => {
    requireActivePlanSnapshot.mockRejectedValueOnce(new Response("no plan", { status: 403 }));
    const error = await requirePosPlanFor("start", db).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(PosApiError);
    expect(error).toMatchObject({ status: 403, code: "forbidden", message: POS_NO_PLAN_MESSAGE });
  });

  it("lets the gate read an ended plan again with an Admin client for the shop's own domain (R180-5)", async () => {
    requireActivePlanSnapshot.mockResolvedValueOnce(undefined);
    const admin = { graphql: vi.fn() };
    const adminFor = vi.fn(async () => admin);
    const shopDb = { authority: { myshopifyDomain: "till.myshopify.com" } } as never;

    await requirePosPlanFor("start", shopDb, adminFor);

    const [gateDb, makeAdmin] = requireActivePlanSnapshot.mock.lastCall as [unknown, () => Promise<unknown>];
    expect(gateDb).toBe(shopDb);
    expect(adminFor).not.toHaveBeenCalled();
    await expect(makeAdmin()).resolves.toBe(admin);
    expect(adminFor).toHaveBeenCalledWith("till.myshopify.com");
  });

  it("says the store is over its plan's limits, not that it has no plan (R228-2)", async () => {
    requireActivePlanSnapshot.mockRejectedValueOnce(
      new Response("Over the Essentials plan", {
        status: 403,
        headers: { "X-ProPo-Plan-Refusal": "over_limit" },
      }),
    );
    const error = await requirePosPlanFor("start", db).catch((reason: unknown) => reason);
    expect(error).toMatchObject({ status: 403, code: "forbidden", message: POS_OVER_LIMIT_MESSAGE });
    expect(requireActivePlanSnapshot.mock.lastCall?.[2]).toEqual({ limits: true });
  });

  it("leaves the plan's limits out for a request that only reads", async () => {
    requireActivePlanSnapshot.mockResolvedValueOnce(undefined);
    await requirePosPlanFor("start", db, undefined, { limits: false });
    expect(requireActivePlanSnapshot.mock.lastCall?.[2]).toEqual({ limits: false });
  });

  it("lets any other failure through", async () => {
    const failure = new Error("database down");
    requireActivePlanSnapshot.mockRejectedValueOnce(failure);
    await expect(requirePosPlanFor("start", db)).rejects.toBe(failure);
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

  it("names the document being finished in the log line", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const findUnique = vi.fn(async () => null);
    const shopDb = {
      authority: { shopId: "shop-till", myshopifyDomain: "till.myshopify.com" },
      shopSettings: { findUnique },
    } as never;

    await requirePosPlanFor("finish", shopDb, vi.fn(), { document: "purchase order receipt" });

    expect(info).toHaveBeenCalledWith("[billing] finishing a document without an active plan", {
      shopId: "shop-till",
      document: "purchase order receipt",
    });
  });

  it("still refuses to start new work without a plan, as a POS error", async () => {
    requireActivePlanSnapshot.mockRejectedValueOnce(new Response("no plan", { status: 403 }));
    const error = await requirePosPlanFor("start", db).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(PosApiError);
    expect(error).toMatchObject({ status: 403, message: POS_NO_PLAN_MESSAGE });
  });
});

describe("POS lists and sheets only read (R228-10)", () => {
  /** The function's own source, up to the next export of its file. */
  async function bodyOf(file: string, name: string): Promise<string> {
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const source = readFileSync(join(__dirname, file), "utf8");
    const start = source.indexOf(`export async function ${name}(`);
    expect(start).toBeGreaterThanOrEqual(0);
    const next = source.indexOf("\nexport ", start + 1);
    return source.slice(start, next < 0 ? undefined : next);
  }

  // A count already started, a transfer already shipped and a purchase order
  // already sent or ordered can be finished at the till without an active
  // plan (owner decision 5), so the lists and sheets that lead to those
  // steps ask for no plan at all.
  it.each([
    ["receiving-api.server.ts", "listReceivableOrders"],
    ["receiving-api.server.ts", "getReceivingSheet"],
    ["stocktake-api.server.ts", "listCountableStocktakes"],
    ["stocktake-api.server.ts", "getCountSheet"],
    ["transfer-receiving-api.server.ts", "listReceivableTransfers"],
    ["transfer-receiving-api.server.ts", "getTransferReceiveSheet"],
  ])("%s %s asks for no plan", async (file, name) => {
    expect(await bodyOf(file, name)).not.toMatch(/requirePosPlan/);
  });
});
