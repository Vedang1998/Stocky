/**
 * Fills stocky-test-store with a synthetic catalogue and realistic daily sales.
 *
 *   npx tsx scripts/test-store-data/run.ts catalogue [--dry-run]
 *   npx tsx scripts/test-store-data/run.ts sell [--day YYYY-MM-DD | --from D --to D]
 *       [--orders 300] [--max-minutes 720] [--no-restock] [--dry-run]
 *
 * Runs on the owner's Mac as the "ProPo test data (test store only)" app. Its
 * client ID and secret are Keychain passwords for service
 * "propo-test-store-data", accounts "client-id" and "client-secret".
 * With no day given, sell fills the last seven shop-local days up to
 * yesterday, so days the Mac was off are caught up on the next run. daily.sh
 * is the entry point for a daily launchd job.
 *
 * Only one run at a time: a lock in the temp folder refuses a second run.
 *
 * Every write is add-only and tagged: products carry "propo-sample", orders
 * carry "propo-sim" and "propo-sim-<day>". Reruns skip what already exists.
 */
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";

import { buildCatalogue, MAX_VARIANTS_PER_PRODUCT, SAMPLE_TAG, type CatalogueProduct } from "./catalogue";
import {
  addLocalDays,
  assertLocalDate,
  enumerateLocalDates,
  localDateOf,
  startOfLocalDay,
} from "../../app/lib/analytics/shop-calendar";
import { planDay, weekdayOf } from "./sales-plan";
import {
  assertTestStore,
  collectAll,
  createAdminClient,
  fetchAccessToken,
  readAppKey,
  sleep,
  UncertainWriteError,
  type AdminClient,
  type ShopInfo,
} from "./shopify";
import { allocateOrder, MAIN_LOCATION_SHARE, openingStock, restockDeltas } from "./stock";
import { createRandom } from "./random";
import { acquireRunLock } from "./run-lock";

/** Dev stores accept 5 new orders a minute; stay under it. */
const ORDER_INTERVAL_MS = 12_500;
const ORDER_LIMIT_PAUSE_MS = 65_000;
const MAX_FAILED_ORDERS = 20;
const SIM_TAG = "propo-sim";
const CATCH_UP_DAYS = 7;

type Location = { id: string; name: string };
type VariantRecord = { variantId: string; inventoryItemId: string; levels: number[] };

const { positionals, values: args } = parseArgs({
  allowPositionals: true,
  options: {
    day: { type: "string" },
    from: { type: "string" },
    to: { type: "string" },
    orders: { type: "string", default: "300" },
    "max-minutes": { type: "string", default: "720" },
    "no-restock": { type: "boolean", default: false },
    "dry-run": { type: "boolean", default: false },
  },
});

function positiveInt(name: string, value: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`--${name} must be a positive whole number`);
  return n;
}

async function connect(): Promise<{ client: AdminClient; shop: ShopInfo }> {
  const client = createAdminClient(await fetchAccessToken(await readAppKey()));
  return { client, shop: await assertTestStore(client) };
}

/** The first two active locations, oldest first: main (most stock and sales) and second. */
async function stockLocations(client: AdminClient): Promise<Location[]> {
  const { locations } = await client.graphql<{ locations: { nodes: (Location & { isActive: boolean })[] } }>(
    `{ locations(first: 20, sortKey: ID) { nodes { id name isActive } } }`,
  );
  const active = locations.nodes.filter((l) => l.isActive).slice(0, 2);
  if (active.length === 0) throw new Error("The test store has no active location");
  return active.map(({ id, name }) => ({ id, name }));
}

async function existingSampleVariants(
  client: AdminClient,
  locations: Location[],
): Promise<{ handles: Set<string>; variants: Map<string, VariantRecord> }> {
  type Node = {
    handle: string;
    variants: {
      nodes: {
        id: string;
        sku: string | null;
        inventoryItem: {
          id: string;
          main: { quantities: { quantity: number }[] } | null;
          second: { quantities: { quantity: number }[] } | null;
        };
      }[];
    };
  };
  const products = await collectAll<{ products: { nodes: Node[]; pageInfo: never } }, Node>(
    client,
    // Kept small: Shopify refuses a single query estimated above 1,000 points.
    `query($after: String, $main: ID!, $second: ID!) {
      products(first: 5, after: $after, query: "tag:${SAMPLE_TAG}") {
        nodes { handle variants(first: ${MAX_VARIANTS_PER_PRODUCT}) { nodes { id sku inventoryItem { id
          main: inventoryLevel(locationId: $main) { quantities(names: ["available"]) { quantity } }
          second: inventoryLevel(locationId: $second) { quantities(names: ["available"]) { quantity } } } } } }
        pageInfo { hasNextPage endCursor }
      }
    }`,
    { main: locations[0].id, second: (locations[1] ?? locations[0]).id },
    (data) => data.products,
  );
  const handles = new Set<string>();
  const variants = new Map<string, VariantRecord>();
  for (const product of products) {
    handles.add(product.handle);
    for (const v of product.variants.nodes) {
      if (!v.sku) continue;
      const levels = [v.inventoryItem.main, v.inventoryItem.second]
        .slice(0, locations.length)
        .map((level) => level?.quantities[0]?.quantity ?? 0);
      variants.set(v.sku, { variantId: v.id, inventoryItemId: v.inventoryItem.id, levels });
    }
  }
  return { handles, variants };
}

function productSetInput(product: CatalogueProduct, quantities: Map<string, number[]>, locations: Location[]) {
  const hasOptions = product.options.length > 0;
  return {
    handle: product.handle,
    title: product.title,
    vendor: product.vendor,
    productType: product.productType,
    tags: product.tags,
    status: "ACTIVE",
    productOptions: hasOptions
      ? product.options.map((o) => ({ name: o.name, values: o.values.map((name) => ({ name })) }))
      : [{ name: "Title", values: [{ name: "Default Title" }] }],
    variants: product.variants.map((v) => ({
      optionValues: hasOptions ? v.optionValues : [{ optionName: "Title", name: "Default Title" }],
      price: v.price,
      inventoryItem: { sku: v.sku, cost: v.cost, tracked: true },
      inventoryQuantities: locations.map((loc, i) => ({
        locationId: loc.id,
        name: "available",
        quantity: quantities.get(v.sku)?.[i] ?? 0,
      })),
    })),
  };
}

async function loadCatalogue(dryRun: boolean, baseOrders: number) {
  const catalogue = buildCatalogue();
  const variantCount = catalogue.reduce((s, p) => s + p.variants.length, 0);
  console.log(`Catalogue: ${catalogue.length} products, ${variantCount} variants, ${new Set(catalogue.map((p) => p.vendor)).size} suppliers`);
  if (dryRun) return;

  const { client, shop } = await connect();
  const locations = await stockLocations(client);
  console.log(`Stocking ${locations.map((l) => l.name).join(" and ")}`);
  const { handles } = await existingSampleVariants(client, locations);
  const today = localDateOf(new Date(), shop.ianaTimezone);
  const quantities = openingStock(catalogue, today, baseOrders, locations.length);

  let created = 0;
  for (const product of catalogue) {
    if (handles.has(product.handle)) continue;
    const { productSet } = await client.graphql<{
      productSet: { product: { id: string } | null; userErrors: { field: string[]; message: string }[] };
    }>(
      `mutation($input: ProductSetInput!) {
        productSet(synchronous: true, input: $input) { product { id } userErrors { field message } }
      }`,
      { input: productSetInput(product, quantities, locations) },
    );
    if (productSet.userErrors.length || !productSet.product) {
      throw new Error(`${product.handle}: ${productSet.userErrors.map((e) => e.message).join("; ")}`);
    }
    created++;
  }
  console.log(`Created ${created} products; ${handles.size} were already there`);
}

async function existingOrderIndexes(client: AdminClient, day: string): Promise<Set<string>> {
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

async function restock(
  client: AdminClient,
  catalogue: CatalogueProduct[],
  variants: Map<string, VariantRecord>,
  stock: Map<string, number[]>,
  location: Location,
  day: string,
  baseOrders: number,
) {
  const deltas = restockDeltas(catalogue, stock, day, baseOrders).filter((d) => variants.has(d.sku));
  for (const { sku, delta } of deltas) {
    const record = variants.get(sku)!;
    const { inventoryAdjustQuantities: result } = await client.graphql<{
      inventoryAdjustQuantities: { userErrors: { message: string }[] };
    }>(
      `mutation($input: InventoryAdjustQuantitiesInput!, $key: String!) {
        inventoryAdjustQuantities(input: $input) @idempotent(key: $key) { userErrors { message } }
      }`,
      {
        key: `propo-sim-restock-${day}-${sku}`,
        input: {
          name: "available",
          reason: "received",
          referenceDocumentUri: `propo-sim://restock/${day}`,
          changes: [
            { inventoryItemId: record.inventoryItemId, locationId: location.id, delta, changeFromQuantity: record.levels[0] },
          ],
        },
      },
    );
    if (result.userErrors.length) {
      console.warn(`Restock ${sku} skipped: ${result.userErrors.map((e) => e.message).join("; ")}`);
      continue;
    }
    record.levels[0] += delta;
  }
  console.log(`${day}: supplier delivery restocked ${deltas.length} variants`);
}

type CreateResult = "created" | "limit" | "uncertain" | "failed";
const UNCERTAIN_RECHECK_MS = 15_000;

async function createOrder(
  client: AdminClient,
  order: Record<string, unknown>,
): Promise<CreateResult> {
  let data: { orderCreate: { order: { id: string } | null; userErrors: { message: string }[] } };
  try {
    data = await client.graphql(
      `mutation($order: OrderCreateOrderInput!, $options: OrderCreateOptionsInput) {
        orderCreate(order: $order, options: $options) { order { id } userErrors { message } }
      }`,
      {
        order,
        options: { inventoryBehaviour: "DECREMENT_OBEYING_POLICY", sendReceipt: false, sendFulfillmentReceipt: false },
      },
      { notIdempotent: true },
    );
  } catch (error) {
    if (error instanceof UncertainWriteError) return "uncertain";
    throw error;
  }
  const { orderCreate } = data;
  if (orderCreate.order) return "created";
  const message = orderCreate.userErrors.map((e) => e.message).join("; ");
  if (/too many|limit|exceeded|throttl/i.test(message)) return "limit";
  console.warn(`Order ${String(order.sourceIdentifier)} refused: ${message}`);
  return "failed";
}

/**
 * Creates one order, waiting out the dev-store order limit. orderCreate has no
 * idempotency key, so after a server error it looks the order up by its
 * source identifier before trying again; it is never sent twice blind.
 */
async function placeOrder(
  client: AdminClient,
  order: Record<string, unknown> & { sourceIdentifier: string },
  day: string,
): Promise<CreateResult> {
  for (let attempt = 0; attempt < 6; attempt++) {
    const result = await createOrder(client, order);
    if (result === "limit") {
      await sleep(ORDER_LIMIT_PAUSE_MS);
      continue;
    }
    if (result !== "uncertain") return result;
    await sleep(UNCERTAIN_RECHECK_MS);
    if ((await existingOrderIndexes(client, day)).has(order.sourceIdentifier)) return "created";
  }
  return "failed";
}

/** Orders left uncreated fail the run, so the daily job reports them instead of looking successful. */
function assertAllCreated(failures: number) {
  if (failures > 0) throw new Error(`${failures} orders could not be created; the next run tries them again`);
}

/** The days before `today` that a run with no day given fills. */
function catchUpDays(today: string): string[] {
  return enumerateLocalDates(addLocalDays(today, -CATCH_UP_DAYS), addLocalDays(today, -1));
}

async function sellDays(requestedDays: string[] | null, baseOrders: number, maxMinutes: number, withRestock: boolean, dryRun: boolean) {
  const catalogue = buildCatalogue();
  const prices = new Map(catalogue.flatMap((p) => p.variants.map((v) => [v.sku, v.price] as const)));

  if (dryRun) {
    for (const day of requestedDays ?? catchUpDays(new Date().toISOString().slice(0, 10))) {
      const plan = planDay(catalogue, day, baseOrders);
      const units = plan.reduce((s, o) => s + o.lines.reduce((t, l) => t + l.quantity, 0), 0);
      console.log(`${day}: ${plan.length} orders, ${units} units planned`);
    }
    return;
  }

  const deadline = Date.now() + maxMinutes * 60_000;
  const { client, shop } = await connect();
  const days = requestedDays ?? catchUpDays(localDateOf(new Date(), shop.ianaTimezone));
  const locations = await stockLocations(client);
  const { variants } = await existingSampleVariants(client, locations);
  if (variants.size === 0) throw new Error("No sample products found; run the catalogue command first");
  const stock = new Map([...variants].map(([sku, v]) => [sku, v.levels]));
  let failures = 0;

  for (const day of days) {
    if (withRestock && weekdayOf(day) === 1) {
      await restock(client, catalogue, variants, stock, locations[0], day, baseOrders);
    }
    const done = await existingOrderIndexes(client, day);
    const dayStart = startOfLocalDay(day, shop.ianaTimezone).getTime();
    const random = createRandom(`locations:${day}`);
    let created = 0;
    let lost = 0;

    for (const planned of planDay(catalogue, day, baseOrders)) {
      const sourceIdentifier = `${SIM_TAG}-${day}-${planned.index}`;
      const preferred = random.chance(MAIN_LOCATION_SHARE) ? 0 : Math.min(1, locations.length - 1);
      if (done.has(sourceIdentifier)) continue;
      // Minutes after local midnight; on a daylight-saving change day this shifts later hours by one.
      const processedAt = new Date(dayStart + planned.minuteOfDay * 60_000);
      if (processedAt.getTime() > Date.now()) continue;
      if (Date.now() > deadline) {
        console.log(`Time budget used up during ${day}; the next run resumes from here`);
        assertAllCreated(failures);
        return;
      }

      const allocation = allocateOrder(planned.lines, stock, preferred, locations.length);
      if (!allocation) {
        lost++;
        continue;
      }
      const lineItems = allocation.lines.map((line) => ({
        variantId: variants.get(line.sku)!.variantId,
        quantity: line.quantity,
        priceSet: { shopMoney: { amount: prices.get(line.sku)!, currencyCode: shop.currencyCode } },
      }));
      const total = allocation.lines
        .reduce((s, line) => s + Number(prices.get(line.sku)) * line.quantity, 0)
        .toFixed(2);
      const order = {
        lineItems,
        processedAt: processedAt.toISOString(),
        sourceIdentifier,
        tags: [SIM_TAG, `${SIM_TAG}-${day}`],
        financialStatus: "PAID",
        transactions: [
          {
            kind: "SALE",
            status: "SUCCESS",
            gateway: "manual",
            processedAt: processedAt.toISOString(),
            amountSet: { shopMoney: { amount: total, currencyCode: shop.currencyCode } },
          },
        ],
        fulfillment: { locationId: locations[allocation.locationIndex].id, notifyCustomer: false },
      };

      if ((await placeOrder(client, order, day)) === "created") {
        created++;
      } else {
        // Put the stock back: the order was not placed.
        for (const line of allocation.lines) stock.get(line.sku)![allocation.locationIndex] += line.quantity;
        if (++failures > MAX_FAILED_ORDERS) throw new Error("Too many refused orders; stopping");
      }
      await sleep(ORDER_INTERVAL_MS);
    }
    console.log(`${day}: ${created} orders created, ${done.size} already there, ${lost} lost to stockouts`);
  }
  assertAllCreated(failures);
}

async function main() {
  const baseOrders = positiveInt("orders", args.orders!);
  const command = positionals[0];
  if (!args["dry-run"]) process.on("exit", acquireRunLock(join(tmpdir(), "propo-test-store-data.lock")));
  if (command === "catalogue") return loadCatalogue(args["dry-run"]!, baseOrders);
  if (command !== "sell") throw new Error('Usage: run.ts catalogue|sell [options]; see the header of this file');

  // No day given: catch up the last week in the shop's time zone.
  let days: string[] | null = null;
  if (args.day) days = [assertLocalDate(args.day)];
  else if (args.from || args.to) days = enumerateLocalDates(args.from ?? "", args.to ?? args.from ?? "");
  await sellDays(days, baseOrders, positiveInt("max-minutes", args["max-minutes"]!), !args["no-restock"], args["dry-run"]!);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
