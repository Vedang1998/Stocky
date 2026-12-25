import { afterEach, describe, expect, it, vi } from "vitest";
import { ADMIN_READ_TIMEOUT_MS } from "./admin-read-timeout";
import { executeAdminReadQuery as readCatalog } from "./catalog-facts/admin-read/execute";
import { executeAdminReadQuery as readOrders } from "./order-facts/admin-read/execute";

type RequestOptions = {
  variables?: Record<string, unknown>;
  signal?: AbortSignal;
};

const QUERY = "query Name { shop { name } }";
const abortAfter = AbortSignal.timeout.bind(AbortSignal);

describe.each([
  ["catalog", readCatalog],
  ["order", readOrders],
])("a %s read that Shopify does not answer (issue 545)", (_name, read) => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("ends when its time is up", async () => {
    const limit = vi
      .spyOn(AbortSignal, "timeout")
      .mockImplementation(() => abortAfter(10));
    const graphql = vi.fn(
      (_query: string, options?: RequestOptions) =>
        new Promise<never>((_resolve, reject) => {
          options?.signal?.addEventListener("abort", () =>
            reject(options.signal?.reason),
          );
        }),
    );

    await expect(read({ graphql }, QUERY)).rejects.toThrow(/timeout/);
    expect(limit).toHaveBeenCalledWith(ADMIN_READ_TIMEOUT_MS);
    expect(graphql).toHaveBeenCalledTimes(1);
  });

  it("gives each try after throttling its own time", async () => {
    const signals: Array<AbortSignal | undefined> = [];
    const answers = [
      {
        errors: [{ message: "Throttled" }],
        extensions: {
          cost: {
            requestedQueryCost: 1,
            throttleStatus: { currentlyAvailable: 1, restoreRate: 100 },
          },
        },
      },
      { data: { shop: { name: "Shop" } } },
    ];
    const graphql = vi.fn(
      async (_query: string, options?: RequestOptions) => {
        signals.push(options?.signal);
        const answer = answers[signals.length - 1];
        return { json: async () => answer };
      },
    );

    await read({ graphql }, QUERY);

    expect(signals).toHaveLength(2);
    expect(signals[0]).toBeInstanceOf(AbortSignal);
    expect(signals[1]).not.toBe(signals[0]);
  });
});
