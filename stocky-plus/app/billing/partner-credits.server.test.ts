import { describe, expect, it, vi } from "vitest";
import { PartnerApiError } from "./partner-api.server";
import {
  cancelSubscriptionAtPeriodEnd,
  createAppCredit,
  listCreditEvents,
} from "./partner-credits.server";

const config = {
  organizationId: "4242",
  accessToken: "prtapi_fixture_token_value",
  appGid: "gid://shopify/App/1234",
};

function answering(body: unknown, status = 200) {
  const fetchImpl = vi.fn<
    (url: string, init: RequestInit) => Promise<Response>
  >(async () => new Response(JSON.stringify(body), { status }));
  return {
    fetchImpl: fetchImpl as unknown as typeof fetch,
    variables: () =>
      JSON.parse(String(fetchImpl.mock.calls[0][1].body)).variables,
  };
}

async function failure(run: Promise<unknown>): Promise<PartnerApiError> {
  const error = await run.then(
    () => null,
    (reason: unknown) => reason,
  );
  if (error instanceof PartnerApiError) return error;
  throw new Error("expected a PartnerApiError");
}

describe("createAppCredit", () => {
  const create = (fetchImpl: typeof fetch) =>
    createAppCredit({
      config,
      shopifyShopId: "5678",
      amount: { amount: "39.50", currencyCode: "USD" },
      description: "ProPo: 50% back",
      test: true,
      fetchImpl,
    });

  it("asks for one credit under the Partner API's own ids", async () => {
    const { fetchImpl, variables } = answering({
      data: { appCreditCreate: { appCredit: { id: "1" }, userErrors: [] } },
    });
    expect(await create(fetchImpl)).toEqual({ created: true });
    expect(variables()).toEqual({
      appId: "gid://partners/App/1234",
      shopId: "gid://partners/Shop/5678",
      amount: { amount: "39.50", currencyCode: "USD" },
      description: "ProPo: 50% back",
      test: true,
    });
  });

  it("reports a refusal with Shopify's reason", async () => {
    const { fetchImpl } = answering({
      data: {
        appCreditCreate: {
          appCredit: null,
          userErrors: [{ field: ["amount"], message: "Amount is too high" }],
        },
      },
    });
    expect(await create(fetchImpl)).toEqual({
      created: false,
      reason: "Amount is too high",
    });
  });

  it("tells a request that never ran from one that may have", async () => {
    const throttled = answering({ errors: [{ message: "Too many requests" }] });
    const refused = answering({}, 401);
    const broken = answering({}, 502);
    const partial = answering({ errors: [{ message: "Internal error" }] });
    const empty = answering({
      data: { appCreditCreate: { appCredit: null, userErrors: [] } },
    });
    const lost = vi.fn(async () => {
      throw new TypeError("socket closed");
    }) as unknown as typeof fetch;

    expect((await failure(create(throttled.fetchImpl))).notRun).toBe(true);
    expect((await failure(create(refused.fetchImpl))).notRun).toBe(true);
    for (const fetchImpl of [
      broken.fetchImpl,
      partial.fetchImpl,
      empty.fetchImpl,
      lost,
    ]) {
      expect((await failure(create(fetchImpl))).notRun).toBe(false);
    }
  });
});

describe("listCreditEvents", () => {
  const since = new Date("2027-01-10T00:00:00Z");
  const list = (fetchImpl: typeof fetch) =>
    listCreditEvents({ config, shopifyShopId: "5678", since, fetchImpl });
  const event = {
    eventType: "CREDIT_APPLIED",
    description: "ProPo: 50% back",
    money: { amount: "39.5", currencyCode: "USD" },
  };

  it("reads this app's credits to this shop", async () => {
    const { fetchImpl, variables } = answering({
      data: { events: { edges: [{ node: event }] } },
    });
    expect(await list(fetchImpl)).toEqual([
      {
        type: "CREDIT_APPLIED",
        description: "ProPo: 50% back",
        money: { amount: "39.5", currencyCode: "USD" },
      },
    ]);
    expect(variables().filter).toMatchObject({
      subjectId: "gid://shopify/App/1234",
      shopId: "gid://shopify/Shop/5678",
      occurredAtMin: "2027-01-10T00:00:00.000Z",
    });
  });

  it("never passes an unreadable list for one without the credit", async () => {
    for (const data of [
      {},
      { events: null },
      { events: { edges: [{ node: { ...event, money: null } }] } },
      { events: { edges: [{ node: event }, { node: { eventType: "NEW" } }] } },
    ]) {
      const { fetchImpl } = answering({ data });
      expect((await failure(list(fetchImpl))).code).toBe("malformed_response");
    }
  });
});

describe("cancelSubscriptionAtPeriodEnd", () => {
  const cancel = (payload: unknown) => {
    const { fetchImpl } = answering({
      data: { appSubscriptionCancel: payload },
    });
    return cancelSubscriptionAtPeriodEnd({
      config,
      shopGid: "gid://shopify/Shop/5678",
      fetchImpl,
    });
  };

  it("accepts a plan that ends with its cycle or has ended", async () => {
    expect(
      await cancel({
        appSubscription: { cancelAtEndOfCycle: true, cancelledAt: null },
        userErrors: [],
      }),
    ).toEqual({ cancelled: true });
    expect(
      await cancel({
        appSubscription: {
          cancelAtEndOfCycle: false,
          cancelledAt: "2026-12-23T12:00:00Z",
        },
        userErrors: [],
      }),
    ).toEqual({ cancelled: true });
  });

  it("does not call a plan that still renews cancelled", async () => {
    expect(
      await cancel({
        appSubscription: null,
        userErrors: [{ message: "No active subscription" }],
      }),
    ).toEqual({ cancelled: false, reason: "No active subscription" });
    const still = cancel({
      appSubscription: { cancelAtEndOfCycle: false, cancelledAt: null },
      userErrors: [],
    });
    expect((await failure(still)).code).toBe("malformed_response");
  });
});
