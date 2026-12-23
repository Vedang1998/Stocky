/** Creates sample orders and finds the ones already on the store, so none is made twice. */
import { collectAll, RateLimitError, sleep, UncertainWriteError, type AdminClient } from "./shopify";

export const SIM_TAG = "propo-sim";
const ORDER_LIMIT_PAUSE_MS = 65_000;
const UNCERTAIN_RECHECK_MS = 15_000;
const MAX_ATTEMPTS = 6;

export type OrderInput = Record<string, unknown> & { sourceIdentifier: string };

export async function existingOrderIndexes(client: AdminClient, day: string): Promise<Set<string>> {
  type Node = { sourceIdentifier: string | null };
  const nodes = await collectAll<{ orders: { nodes: Node[]; pageInfo: never } }, Node>(
    client,
    `query($after: String, $q: String!) {
      orders(first: 100, after: $after, query: $q) { nodes { sourceIdentifier } pageInfo { hasNextPage endCursor } }
    }`,
    { q: `tag:'${SIM_TAG}-${day}'` },
    (data) => data.orders,
  );
  return new Set(nodes.map((n) => n.sourceIdentifier).filter((s): s is string => Boolean(s)));
}

type CreateResult = "created" | "limit" | "failed";

async function createOrder(client: AdminClient, order: OrderInput): Promise<CreateResult> {
  const { orderCreate } = await client.graphql<{
    orderCreate: { order: { id: string } | null; userErrors: { message: string }[] };
  }>(
    `mutation($order: OrderCreateOrderInput!, $options: OrderCreateOptionsInput) {
      orderCreate(order: $order, options: $options) { order { id } userErrors { message } }
    }`,
    {
      order,
      options: { inventoryBehaviour: "DECREMENT_OBEYING_POLICY", sendReceipt: false, sendFulfillmentReceipt: false },
    },
    { notIdempotent: true },
  );
  if (orderCreate.order) return "created";
  const message = orderCreate.userErrors.map((e) => e.message).join("; ");
  if (/too many|limit|exceeded|throttl/i.test(message)) return "limit";
  console.warn(`Order ${order.sourceIdentifier} refused: ${message}`);
  return "failed";
}

/**
 * Creates one order, waiting out the dev-store order limit; false when Shopify
 * did not take it. orderCreate has no idempotency key, so after any error it
 * looks the order up by its source identifier: it is never sent twice blind.
 * Throws when Shopify answered with an error and the order is not there, since
 * the next order would fail the same way.
 */
export async function placeOrder(client: AdminClient, order: OrderInput, day: string): Promise<boolean> {
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    try {
      const result = await createOrder(client, order);
      if (result !== "limit") return result === "created";
      await sleep(ORDER_LIMIT_PAUSE_MS);
    } catch (error) {
      if (error instanceof RateLimitError) {
        await sleep(ORDER_LIMIT_PAUSE_MS);
        continue;
      }
      if (!(error instanceof UncertainWriteError)) throw error;
      await sleep(UNCERTAIN_RECHECK_MS);
      if ((await existingOrderIndexes(client, day)).has(order.sourceIdentifier)) {
        console.warn(`Order ${order.sourceIdentifier} was created, but Shopify answered: ${error.message}`);
        return true;
      }
      if (error.answered) throw new Error(error.message);
    }
  }
  return false;
}

/** Orders left uncreated fail the run, so the daily job reports them instead of looking successful. */
export function assertAllCreated(failures: number) {
  if (failures > 0) throw new Error(`${failures} orders could not be created; the next run tries them again`);
}
