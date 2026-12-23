/**
 * The Stocky import page's action with sign-in and the tenant context
 * replaced: it signs in before taking the one-at-a-time slot and reads
 * nothing while another export is being read (S251-5, S251-6).
 */
import type { ActionFunctionArgs } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  authenticate: vi.fn(),
  context: vi.fn(),
}));

vi.mock("../../shopify.server", () => ({ authenticate: { admin: mocks.authenticate } }));
vi.mock("../purchasing/actor.server", () => ({ requirePurchasingContext: mocks.context }));

const { action } = await import("../../routes/app.stocky-import");

const upload = () => {
  const body = new FormData();
  body.set("intent", "check");
  return action({
    request: new Request("https://app.example.test/app/stocky-import", { method: "POST", body }),
    params: {},
    context: {},
  } as unknown as ActionFunctionArgs);
};

afterEach(() => vi.clearAllMocks());

describe("Stocky import page action", () => {
  it("signs in first and refuses a second upload while one is being read", async () => {
    mocks.authenticate.mockResolvedValue({ session: { shop: "a.myshopify.com" } });
    let release!: () => void;
    mocks.context.mockReturnValueOnce(
      new Promise((_, reject) => (release = () => reject(new Response(null, { status: 403 })))),
    );

    const first = upload();
    await vi.waitFor(() => expect(mocks.context).toHaveBeenCalledTimes(1));
    const second = await upload();

    expect(second).toEqual({
      ok: false,
      message:
        "ProPo is reading another Stocky export right now. Try again in a minute; nothing was imported.",
    });
    expect(mocks.authenticate).toHaveBeenCalledTimes(2);
    expect(mocks.context).toHaveBeenCalledTimes(1);
    release();
    await expect(first).rejects.toBeInstanceOf(Response);
  });

  it("takes no slot and reads nothing when sign-in fails", async () => {
    mocks.authenticate.mockRejectedValue(new Response(null, { status: 401 }));

    await expect(upload()).rejects.toBeInstanceOf(Response);
    expect(mocks.context).not.toHaveBeenCalled();
  });
});
