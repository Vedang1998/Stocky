import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PrismaClient } from "@prisma/client";
import type { CatalogAdminReadClient } from "../../../app/lib/catalog-facts/admin-read";
import { nominateAbsenceCandidates } from "../../../app/jobs/workers/catalog-facts/absence";
import { settleExistence } from "../../../app/jobs/workers/catalog-facts/absence-confirmation";
import { recoverPendingCompatibilityProjection } from "../../../app/jobs/workers/catalog-facts/projection";
import {
  applyCatalogFactWebhookRefetch,
  type CatalogFactAtomicWebhookTopic,
} from "../../../app/jobs/workers/catalog-facts/resource-refetch";
import {
  abandonDirectObservation,
  beginDirectObservation,
} from "../../../app/lib/catalog-facts/ingest/direct-observation";
import { countActiveVariants } from "../../../app/billing/usage.server";
import { reconcileCatalogDiagnostics } from "../../../app/jobs/workers/catalog-facts/diagnostic-reconciler";
import { lookupInventory } from "../../../app/services/inventory-lookup.server";
import { recordInventoryOperation } from "../../../app/services/inventory-writes/ledger.server";
import { findVariantInventoryItems } from "../../../app/services/inventory-writes/variant-items.server";
import { createTenantDb } from "../../../app/tenant/tenant-db.server";
import {
  completeInventoryItemData,
  completeInventoryLevelData,
  completeLocationData,
  completeProductData,
  completeVariantData,
  eightQuantities,
  resetF3Rows,
  setupF3Database,
} from "./pr5-f3-test-helpers";

const AT = "2026-09-01T00:00:00Z";
const SWITCH = "FEATURE_PR5_ABSENCE_TOMBSTONE";

const gid = (kind: string, id: number | string) =>
  `gid://shopify/${kind}/${id}`;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const numberOf = (id: unknown) => Number(String(id).split("/").pop());

type Answer = Record<string, unknown>;

/**
 * What Shopify has. Product n has the variants n1, n2 and so on; a variant's
 * inventory item has the same number and is stocked at location 5.
 */
class FakeShopify implements CatalogAdminReadClient {
  readonly variants = new Map<number, number[]>();
  readonly queries: string[] = [];
  readonly witnesses: string[] = [];
  scopes = ["read_products", "write_inventory", "read_locations"];
  /** What its own counts say beyond the products and variants it has. */
  uncounted = 0;
  precision = "EXACT";
  locations = [5];
  /** What location 5 still stocks when a sync saw no levels at all. */
  levelsLeft: unknown[] = [];
  /** Replaces the answer to the queries whose name contains the key. */
  readonly answers = new Map<string, () => Answer>();
  /** Runs before a query is answered, with its name and what it asks for. */
  before?: (name: string, ids: string[]) => Promise<void> | void;
  /** The queries that are answered with an error. */
  refuses: (name: string, ids: string[]) => boolean = () => false;

  async graphql(query: string, options?: { variables?: unknown }) {
    const name = /(?:query|mutation) (\w+)/.exec(query)![1];
    this.queries.push(name);
    const ids = ((options?.variables as Answer)?.ids ?? []) as string[];
    await this.before?.(name, ids);
    if (this.refuses(name, ids)) {
      return {
        json: async () => ({ errors: [{ message: "Internal error" }] }),
      };
    }
    for (const [part, answer] of this.answers) {
      if (name.includes(part)) return { json: async () => answer() };
    }
    const data = this.answer(name, (options?.variables ?? {}) as Answer);
    return { json: async () => ({ data }) };
  }

  asked(part: string): number {
    return this.queries.filter((name) => name.includes(part)).length;
  }

  installation() {
    return {
      currentAppInstallation: {
        accessScopes: this.scopes.map((handle) => ({ handle })),
      },
    };
  }

  private productOf(variantId: number): number | undefined {
    return [...this.variants].find(([, ids]) => ids.includes(variantId))?.[0];
  }

  private has(id: string): boolean {
    if (id.includes("/Location/")) return this.locations.includes(numberOf(id));
    if (id.includes("/Product/")) return this.variants.has(numberOf(id));
    const variantId = numberOf(id.replace("InventoryLevel/", "").split("-")[0]);
    return this.productOf(variantId) !== undefined;
  }

  private variant(id: number) {
    const product = this.productOf(id);
    if (product === undefined) return null;
    return {
      id: gid("ProductVariant", id),
      legacyResourceId: String(id),
      title: `Variant ${id}`,
      displayName: `Product ${product} - Variant ${id}`,
      sku: `SKU-${id}`,
      barcode: null,
      position: 1,
      price: "1.00",
      compareAtPrice: null,
      selectedOptions: [{ name: "Title", value: String(id) }],
      product: { id: gid("Product", product) },
      inventoryItem: { id: gid("InventoryItem", id) },
      createdAt: AT,
      updatedAt: AT,
    };
  }

  private answer(name: string, variables: Answer): unknown {
    const ids = (variables.ids ?? []) as string[];
    const installation = this.installation();
    const count = (value: number) => ({
      count: value + this.uncounted,
      precision: this.precision,
    });
    const counts = {
      productsCount: count(this.variants.size),
      productVariantsCount: count([...this.variants.values()].flat().length),
      locationsCount: count(1),
    };
    switch (name) {
      case "CatalogFactAccessScopes":
        return installation;
      case "CatalogFactCounts":
        return counts;
      case "CatalogFactShopCurrency":
        return { shop: { currencyCode: "USD" } };
      case "CatalogFactProduct": {
        const id = numberOf(variables.id);
        if (!this.variants.has(id)) return { product: null };
        return {
          product: {
            id: gid("Product", id),
            legacyResourceId: String(id),
            title: `Product ${id}`,
            handle: `product-${id}`,
            vendor: "Vendor",
            productType: "Type",
            tags: [],
            status: "ACTIVE",
            featuredMedia: null,
            createdAt: AT,
            updatedAt: AT,
          },
        };
      }
      case "CatalogFactProductVariantIds":
        return {
          product: {
            id: variables.id,
            variants: {
              pageInfo: { hasNextPage: false, endCursor: null },
              edges: (this.variants.get(numberOf(variables.id)) ?? []).map(
                (id) => ({
                  cursor: String(id),
                  node: { id: gid("ProductVariant", id) },
                }),
              ),
            },
          },
        };
      case "CatalogFactProductVariants":
        return { nodes: ids.map((id) => this.variant(numberOf(id))) };
      case "CatalogFactProductVariant":
        return { productVariant: this.variant(numberOf(variables.id)) };
      case "CatalogFactInventoryItem": {
        const id = String(variables.id);
        if (!this.has(id)) return { inventoryItem: null };
        return {
          inventoryItem: {
            id,
            legacyResourceId: String(numberOf(id)),
            sku: `SKU-${numberOf(id)}`,
            tracked: true,
            requiresShipping: true,
            measurement: null,
            unitCost: null,
            variants: {
              nodes: [{ id: gid("ProductVariant", numberOf(id)) }],
            },
            createdAt: AT,
            updatedAt: AT,
          },
        };
      }
      case "CatalogFactInventoryLevelByPair": {
        const item = String(variables.inventoryItemId);
        if (!this.has(item)) return { inventoryItem: null };
        return {
          inventoryItem: {
            id: item,
            inventoryLevel: {
              id: gid("InventoryLevel", `${numberOf(item)}-5`),
              isActive: true,
              createdAt: AT,
              updatedAt: AT,
              location: { id: variables.locationId },
              item: { id: item },
              quantities: eightQuantities({ available: 9, onHand: 9 }),
            },
          },
        };
      }
      case "CatalogFactExistence":
      case "CatalogFactStockedItems": {
        const node = (id: string) => (this.has(id) ? { id } : null);
        this.witnesses.push(String(variables.witnessId));
        return {
          ...installation,
          ...(variables.noneSeen === true && {
            ...counts,
            location: this.locations.includes(numberOf(variables.locationId))
              ? { inventoryLevels: { nodes: this.levelsLeft } }
              : null,
          }),
          witness: node(String(variables.witnessId)),
          nodes: ids.map((id) =>
            variables.locationId && node(id)
              ? { id, inventoryLevel: { id: `${id}-level` } }
              : node(id),
          ),
        };
      }
      default:
        throw new Error(`unexpected query ${name}`);
    }
  }
}

describe("something deleted in Shopify", () => {
  let prisma: PrismaClient;
  let shopId: string;
  let authority: Awaited<ReturnType<typeof setupF3Database>>["authority"];
  let shopify: FakeShopify;

  beforeAll(async () => {
    ({ prisma, shopAId: shopId, authority } = await setupF3Database());
  }, 120_000);

  beforeEach(async () => {
    process.env[SWITCH] = "true";
    await resetF3Rows(prisma);
    // The seeded facts were read with generations up to ten.
    await prisma.$queryRaw`
      SELECT nextval('stocky_catalog_observation_gen_seq')::text
      FROM generate_series(1, 20)`;
    shopify = new FakeShopify();
    await prisma.shopifyLocationFact.create({
      data: completeLocationData({ id: "5", ...HEALTHY() }),
    });
  });

  afterAll(async () => {
    delete process.env[SWITCH];
    await prisma?.$disconnect();
  });

  const HEALTHY = () => ({
    shopId,
    compatibilityProjectionState: "HEALTHY" as const,
  });

  /** A product that both ProPo and Shopify have. */
  async function product(id: number, variantIds: number[]) {
    shopify.variants.set(id, variantIds);
    await prisma.shopifyProductFact.create({
      data: {
        ...completeProductData({ id: String(id), ...HEALTHY() }),
        shopifyCreatedAt: new Date(AT),
      },
    });
    for (const variantId of variantIds) {
      const variant = String(variantId);
      await prisma.shopifyVariantFact.create({
        data: {
          ...completeVariantData({
            id: variant,
            productId: String(id),
            ...HEALTHY(),
          }),
          sku: `SKU-${variant}`,
        },
      });
      await prisma.shopifyInventoryItemFact.create({
        data: completeInventoryItemData({
          id: variant,
          variantId: variant,
          ...HEALTHY(),
        }),
      });
      await prisma.shopifyInventoryLevelFact.create({
        data: {
          ...completeInventoryLevelData({
            id: `level-${variant}`,
            itemId: variant,
            ...HEALTHY(),
          }),
          shopifyInventoryLevelGid: gid("InventoryLevel", `${variant}-5`),
        },
      });
      await prisma.shopifyVariantCache.create({
        data: {
          shop: authority.myshopifyDomain,
          shopId,
          shopifyVariantId: gid("ProductVariant", variant),
          shopifyProductId: gid("Product", id),
          title: `Variant ${variant}`,
          inventoryItemId: gid("InventoryItem", variant),
        },
      });
    }
  }

  let deliveries = 0;
  function webhook(
    topic: CatalogFactAtomicWebhookTopic,
    payload: Record<string, unknown>,
    leaseDurationMs = 60_000,
  ) {
    deliveries += 1;
    return applyCatalogFactWebhookRefetch({
      authority,
      admin: shopify,
      topic,
      payload,
      durableJobId: `job-${deliveries}`,
      rootDurableJobId: `job-${deliveries}`,
      attemptId: `attempt-${deliveries}`,
      correlationId: `correlation-${deliveries}`,
      signalDeliveryId: `delivery-${deliveries}`,
      signalReceivedAt: new Date(),
      applicationKey: `delivery-${deliveries}`,
      leaseDurationMs,
      canonicalBatchSize: 32,
      configuredWorstCaseConcurrentCanonicalTransactions: 50,
    });
  }

  /** The SKUs that Look up stock finds and the older lists hold. */
  async function listed(...variantIds: number[]) {
    const found: number[] = [];
    for (const id of variantIds) {
      const lookup = await lookupInventory(createTenantDb(authority), {
        query: `SKU-${id}`,
        variantGid: null,
      });
      if (lookup.kind === "stock") found.push(id);
    }
    const cached = await prisma.shopifyVariantCache.findMany({
      where: {
        shopifyVariantId: {
          in: variantIds.map((id) => gid("ProductVariant", id)),
        },
      },
      orderBy: { shopifyVariantId: "asc" },
    });
    expect(cached.map((row) => numberOf(row.shopifyVariantId))).toEqual(found);
    return found;
  }

  async function healthCode(syncDomain = "catalog") {
    return (await prisma.syncHealth.findFirst({ where: { syncDomain } }))
      ?.detailCode;
  }

  describe("when Shopify's webhook arrives", () => {
    it("leaves the lists with all of its variants, and the other products stay", async () => {
      await product(1, [11, 12, 13]);
      await product(2, [21]);
      shopify.variants.delete(1);

      await webhook("products/delete", { id: 1 });
      await webhook("inventory_levels/disconnect", {
        inventory_item_id: 11,
        location_id: 5,
      });
      await webhook("inventory_items/delete", { id: 11 });

      expect(await listed(11, 12, 13, 21)).toEqual([21]);
      expect(
        await prisma.shopifyProductFact.findMany({
          select: { shopifyGid: true, existenceState: true },
          orderBy: { shopifyGid: "asc" },
        }),
      ).toEqual([
        { shopifyGid: gid("Product", 1), existenceState: "ABSENT" },
        { shopifyGid: gid("Product", 2), existenceState: "LIVE" },
      ]);
      // Nothing is left waiting to be copied, or that cannot be.
      expect(
        await prisma.shopifyVariantFact.count({
          where: { compatibilityProjectionState: { not: "HEALTHY" } },
        }),
      ).toBe(0);
      expect(await healthCode()).not.toBe("compatibility_projection_failed");
      expect(await healthCode()).not.toBe("deletions_unsettled");
    });

    it("keeps a product that Shopify still has", async () => {
      await product(1, [11]);
      await webhook("products/delete", { id: 1 });
      expect(await listed(11)).toEqual([11]);
    });

    it("keeps everything while the app may not read products any more", async () => {
      await product(1, [11]);
      shopify.variants.delete(1);
      shopify.scopes = ["read_inventory", "read_locations"];
      await webhook("products/delete", { id: 1 });
      expect(await listed(11)).toEqual([11]);
      expect(await healthCode()).toBe("deletions_unsettled");
    });

    it("no longer counts toward the plan once it is removed", async () => {
      await product(1, [11, 12]);
      await product(2, [21]);
      shopify.variants.delete(1);
      const db = createTenantDb(authority);
      process.env[SWITCH] = "false";
      await webhook("products/delete", { id: 1 });
      expect(await countActiveVariants(db)).toBe(3);
      process.env[SWITCH] = "true";
      await webhook("products/delete", { id: 1 });
      expect(await countActiveVariants(db)).toBe(1);
    });

    it("takes a variant that was removed from its product off the lists", async () => {
      await product(1, [11, 12]);
      shopify.variants.set(1, [11]);
      await webhook("products/update", { id: 1 });
      expect(await listed(11, 12)).toEqual([11]);
    });

    it("keeps a variant that is missing from the list but answers to its id", async () => {
      await product(1, [11, 12]);
      shopify.answers.set("ProductVariantIds", () => ({
        data: {
          product: {
            id: gid("Product", 1),
            variants: {
              pageInfo: { hasNextPage: false, endCursor: null },
              edges: [],
            },
          },
        },
      }));
      await webhook("products/update", { id: 1 });
      expect(await listed(11, 12)).toEqual([11, 12]);
    });

    it("runs again when another read of the product got in its way", async () => {
      await product(1, [11]);
      shopify.variants.delete(1);
      const identity = {
        shopId,
        resourceKind: "Product" as const,
        shopifyGid: gid("Product", 1),
      };
      const open = await beginDirectObservation(authority, {
        identity,
        leaseDurationMs: 60_000,
      });
      // The other read ends while the deletion is being read.
      const last = await prisma.$queryRaw<Array<{ gen: bigint }>>`
        SELECT nextval('stocky_catalog_observation_gen_seq') + 1000 AS gen`;
      await prisma.shopifyProductFact.updateMany({
        data: {
          existenceRequestGen: open.requestGeneration,
          existenceResponseGen: last[0].gen,
        },
      });
      await abandonDirectObservation(authority, open);
      await expect(webhook("products/delete", { id: 1 })).rejects.toMatchObject(
        { code: "catalog_fact_not_stored", outcome: "conflict" },
      );

      await prisma.shopifyProductFact.updateMany({
        data: { existenceResponseGen: open.requestGeneration + 1n },
      });
      await webhook("products/delete", { id: 1 });
      expect(
        (await prisma.shopifyProductFact.findFirstOrThrow()).existenceState,
      ).toBe("ABSENT");
    });
  });

  describe("when something gets in the way of its webhook", () => {
    it("runs again when the read took longer than its lease", async () => {
      await product(1, [11]);
      shopify.variants.delete(1);
      shopify.before = async (name) => {
        if (name === "CatalogFactProduct") await sleep(1_200);
      };
      await expect(
        webhook("products/delete", { id: 1 }, 1_000),
      ).rejects.toMatchObject({
        code: "catalog_fact_not_stored",
        outcome: "lease_invalid",
      });

      shopify.before = undefined;
      await webhook("products/delete", { id: 1 });
      expect(
        (await prisma.shopifyProductFact.findFirstOrThrow()).existenceState,
      ).toBe("ABSENT");
    });

    it("takes its variants off the lists when the permission goes before the product is read", async () => {
      await product(1, [11, 12]);
      await product(2, [21]);
      shopify.variants.delete(1);
      shopify.before = (name) => {
        if (name === "CatalogFactProduct") shopify.scopes = [];
      };
      await webhook("products/delete", { id: 1 });
      expect(await listed(11, 12, 21)).toEqual([21]);
      expect(
        await prisma.shopifyProductFact.count({
          where: { existenceState: "ABSENT" },
        }),
      ).toBe(0);
      expect(await healthCode()).toBe("deletions_unsettled");
    });
  });

  describe("without anything else that says so", () => {
    it("is not taken for deleted because one read of an update found nothing", async () => {
      await product(1, [11]);
      shopify.variants.delete(1);
      const result = await webhook("products/update", { id: 1 });
      expect(result.applicationStatus).toBe("tombstone_held");
      expect(await listed(11)).toEqual([11]);
      expect(await healthCode()).toBe("deletions_unsettled");
    });

    it("is no longer in question once a later read finds it", async () => {
      await product(1, [11]);
      const variants = shopify.variants.get(1)!;
      shopify.variants.delete(1);
      await webhook("products/update", { id: 1 });
      expect(await healthCode()).toBe("deletions_unsettled");
      shopify.variants.set(1, variants);
      await webhook("products/update", { id: 1 });
      expect(await healthCode()).not.toBe("deletions_unsettled");
      expect(
        (await prisma.shopifyProductFact.findFirstOrThrow())
          .absenceNominationState,
      ).toBe("NONE");
    });

    it.each([
      ["an answer without the product", () => ({ data: {} })],
      ["an empty answer", () => ({ data: null })],
      [
        "an error",
        () => ({
          data: { product: null },
          errors: [{ message: "Internal error" }],
        }),
      ],
    ])("stays on the lists after %s", async (_case, answer) => {
      await product(1, []);
      shopify.answers.set("CatalogFactProduct", answer);
      await expect(webhook("products/delete", { id: 1 })).rejects.toThrow();
      expect(
        (await prisma.shopifyProductFact.findFirstOrThrow()).existenceState,
      ).toBe("LIVE");
    });
  });

  it("stays listed while the switch is off, and the sync status says so", async () => {
    process.env[SWITCH] = "false";
    await product(1, [11]);
    shopify.variants.delete(1);
    await webhook("products/delete", { id: 1 });
    expect(await listed(11)).toEqual([11]);
    expect(await healthCode()).toBe("deletions_unsettled");
  });

  describe("when only a full sync finds out", () => {
    /** The limit that the last sync was given. */
    let breakerAbsoluteCount: number | undefined;

    /**
     * A complete sync that saw what Shopify has, up to the settling. It began
     * at the hour and took five minutes.
     */
    async function sync(
      epochId: string,
      options: {
        domain?: "catalog" | "inventory_levels" | "locations";
        breakerAbsoluteCount?: number;
        hour?: number;
      } = {},
    ) {
      const domain = options.domain ?? "catalog";
      breakerAbsoluteCount = options.breakerAbsoluteCount;
      const [{ fenceGeneration }] = await prisma.$queryRaw<
        Array<{ fenceGeneration: bigint }>
      >`SELECT nextval('stocky_catalog_observation_gen_seq')
          AS "fenceGeneration"`;
      const start = Date.UTC(2026, 8, 6, options.hour ?? 0);
      const run = {
        status: "SUCCEEDED" as const,
        fenceGeneration,
        fenceAt: new Date(start),
        completedAt: new Date(start + 5 * 60_000),
      };
      await prisma.syncRun.upsert({
        where: { id: epochId },
        create: {
          ...run,
          id: epochId,
          shopId,
          syncDomain: domain,
          source: "test",
          correlationId: epochId,
        },
        update: run,
      });
      const seen = { lastSeenFullSyncRunId: epochId };
      const variants = [...shopify.variants.values()].flat();
      if (domain === "catalog") {
        await prisma.shopifyProductFact.updateMany({
          where: {
            shopifyGid: {
              in: [...shopify.variants.keys()].map((id) => gid("Product", id)),
            },
          },
          data: seen,
        });
        await prisma.shopifyVariantFact.updateMany({
          where: {
            shopifyGid: { in: variants.map((id) => gid("ProductVariant", id)) },
          },
          data: seen,
        });
        await prisma.shopifyInventoryItemFact.updateMany({
          where: {
            shopifyGid: { in: variants.map((id) => gid("InventoryItem", id)) },
          },
          data: seen,
        });
      } else {
        await prisma.syncRun.update({
          where: { id: epochId },
          data: {
            bulkObjectCount: String(variants.length * 2),
            bulkRootObjectCount: String(variants.length),
          },
        });
        await prisma.shopifyInventoryLevelFact.updateMany({
          where: {
            inventoryItemGid: {
              in: variants.map((id) => gid("InventoryItem", id)),
            },
          },
          data: seen,
        });
      }
      return nominateAbsenceCandidates({
        authority,
        domain,
        epochId,
        fenceGeneration,
        breakerAbsoluteCount: options.breakerAbsoluteCount,
        breakerProportionBps: 1,
      });
    }

    async function settle(
      epochId: string,
      domain: "catalog" | "inventory_levels" = "catalog",
      deadline = Date.now() + 60_000,
    ) {
      const run = await prisma.syncRun.findUniqueOrThrow({
        where: { id: epochId },
      });
      const result = await settleExistence({
        authority,
        admin: shopify,
        domain,
        epochId,
        fenceGeneration: run.fenceGeneration!,
        durableJobId: "sync-job",
        correlationId: "sync-job",
        canonicalBatchSize: 32,
        canonicalConcurrency: 50,
        assertMayGoOn: async () => undefined,
        deadline,
        breakerAbsoluteCount,
      });
      if (result.finished) {
        await recoverPendingCompatibilityProjection({
          authority,
          deadline: Date.now() + 60_000,
          through: "levels",
        });
      }
      return result;
    }

    async function healthCodeAfterCheck() {
      await reconcileCatalogDiagnostics(authority, "catalog");
      return healthCode();
    }

    /** Deletes a product in Shopify and in ProPo. */
    async function webhookRemoves(id: number) {
      shopify.variants.delete(id);
      await webhook("products/delete", { id });
    }

    const states = async (state: "LIVE" | "ABSENT") => ({
      products: await prisma.shopifyProductFact.count({
        where: { existenceState: state },
      }),
      variants: await prisma.shopifyVariantFact.count({
        where: { existenceState: state },
      }),
      items: await prisma.shopifyInventoryItemFact.count({
        where: { existenceState: state },
      }),
      levels: await prisma.shopifyInventoryLevelFact.count({
        where: { existenceState: state },
      }),
    });

    it("leaves the lists, with its item and stock levels", async () => {
      await product(1, [11, 12]);
      await product(2, [21]);
      shopify.variants.delete(1);
      await sync("run-1");
      await settle("run-1");
      await sync("run-1-levels", { domain: "inventory_levels" });
      await settle("run-1-levels", "inventory_levels");

      expect(await listed(11, 12, 21)).toEqual([21]);
      expect(await states("ABSENT")).toEqual({
        products: 1,
        variants: 2,
        items: 2,
        levels: 2,
      });

      // What is gone is no longer in question, and not asked for again.
      const { evidence } = await reconcileCatalogDiagnostics(
        authority,
        "catalog",
      );
      expect(evidence.absenceCandidateCount).toBe(0);
      const asked = shopify.queries.length;
      await sync("run-2");
      await settle("run-2");
      expect(shopify.queries.length).toBe(asked);
    });

    it("is found by the next sync when the webhook came before Shopify was done", async () => {
      await product(1, [11]);
      await product(2, [21]);
      await webhook("products/delete", { id: 1 });
      expect(await listed(11, 21)).toEqual([11, 21]);
      shopify.variants.delete(1);
      await sync("run-1");
      await settle("run-1");
      expect(await listed(11, 21)).toEqual([21]);
    });

    it("waits for the next sync when only one read has missed it since this one", async () => {
      await product(1, [11]);
      await product(2, [21]);
      await sync("run-1");
      shopify.variants.delete(2);
      await webhook("products/update", { id: 2 });
      await settle("run-1");
      expect((await states("ABSENT")).products).toBe(0);
      await sync("run-2");
      await settle("run-2");
      expect(await listed(11, 21)).toEqual([11]);
    });

    it("is not removed while the app may not read inventory any more", async () => {
      await product(1, [11]);
      await product(2, [21]);
      shopify.variants.delete(1);
      await sync("run-1");
      shopify.scopes = ["read_products", "read_locations"];
      await settle("run-1");
      expect(await listed(11, 21)).toEqual([11, 21]);
    });

    it("is asked for once in a sync when the app may not read all of it", async () => {
      await product(
        1,
        Array.from({ length: 60 }, (_, i) => 1100 + i),
      );
      await product(2, [21]);
      shopify.variants.delete(1);
      await sync("run-1");
      shopify.scopes = ["read_products", "read_locations"];
      expect(await settle("run-1", "catalog", 0)).toEqual({ finished: true });
      await settle("run-1");
      expect(shopify.asked("Existence")).toBe(1);
      expect((await states("ABSENT")).variants).toBe(0);
      expect(
        (await reconcileCatalogDiagnostics(authority, "catalog")).evidence,
      ).toMatchObject({ absenceCandidateCount: 121 });

      shopify.scopes.push("read_inventory");
      await sync("run-2");
      await settle("run-2");
      expect(await states("LIVE")).toMatchObject({ products: 1, variants: 1 });
    });

    it("is asked for a page at a time, and once each, while the answers cannot be trusted", async () => {
      await product(
        1,
        Array.from({ length: 60 }, (_, i) => 1100 + i),
      );
      await product(2, [21]);
      shopify.variants.delete(1);
      await sync("run-1");
      shopify.answers.set("Existence", () => ({
        data: { ...shopify.installation(), witness: null, nodes: [] },
      }));
      expect(await settle("run-1", "catalog", 0)).toEqual({ finished: false });
      expect(shopify.asked("Existence")).toBe(1);
      await settle("run-1");
      await settle("run-1");
      // Two pages of variants and two of items. The product waits for its
      // variants.
      expect(shopify.asked("Existence")).toBe(4);
      expect((await states("ABSENT")).variants).toBe(0);
    });

    it("is not held up by something else that was deleted after the sync had seen it", async () => {
      await product(1, [11]);
      await product(2, [21]);
      await product(3, [31]);
      shopify.variants.delete(1);
      await sync("run-1");
      shopify.variants.delete(2);
      await webhook("products/delete", { id: 2 });
      await webhook("inventory_items/delete", { id: 21 });
      await settle("run-1");
      expect(await listed(11, 21, 31)).toEqual([31]);
    });

    it("is not removed when the switch goes off while Shopify is asked", async () => {
      await product(1, [11]);
      await product(2, [21]);
      shopify.variants.delete(1);
      await sync("run-1");
      const { graphql } = shopify;
      shopify.graphql = async (query, options) => {
        if (query.includes("CatalogFactExistence")) {
          process.env[SWITCH] = "false";
        }
        return graphql.call(shopify, query, options);
      };
      await settle("run-1");
      expect(shopify.asked("Existence")).toBeGreaterThan(0);
      expect(await listed(11, 21)).toEqual([11, 21]);
    });

    it("stays with the sync that missed it when a read finds nothing meanwhile", async () => {
      await product(1, [11]);
      await product(2, [21]);
      shopify.variants.delete(1);
      await sync("run-1");
      await webhook("products/update", { id: 1 });
      await settle("run-1");
      expect((await states("ABSENT")).products).toBe(1);
    });

    it("is not removed when Shopify still answers to its id", async () => {
      await product(1, [11]);
      await product(2, [21]);
      const missed = shopify.variants.get(1)!;
      shopify.variants.delete(1);
      await sync("run-1");
      shopify.variants.set(1, missed);
      await settle("run-1");
      expect(await listed(11, 21)).toEqual([11, 21]);
      expect(
        await prisma.shopifyVariantFact.count({
          where: { absenceNominationState: { not: "NONE" } },
        }),
      ).toBe(0);
    });

    it("is not removed when Shopify does not even return what the sync has just seen", async () => {
      await product(1, [11]);
      await product(2, [21]);
      shopify.variants.delete(1);
      await sync("run-1");
      shopify.answers.set("Existence", () => ({
        data: {
          ...shopify.installation(),
          witness: null,
          nodes: [null],
        },
      }));
      expect(await settle("run-1")).toEqual({ finished: true });
      expect(await listed(11, 21)).toEqual([11, 21]);
    });

    it.each([
      ["no witness field", { nodes: [null] }],
      [
        "too few answers",
        { witness: { id: gid("ProductVariant", 21) }, nodes: [] },
      ],
      [
        "an error",
        { witness: { id: gid("ProductVariant", 21) }, nodes: [null] },
        [{ message: "Internal error" }],
      ],
    ])(
      "is not removed after an answer with %s",
      async (_case, answer, errors?: unknown) => {
        await product(1, [11]);
        await product(2, [21]);
        shopify.variants.delete(1);
        await sync("run-1");
        shopify.answers.set("Existence", () => ({
          data: { ...shopify.installation(), ...answer },
          errors,
        }));
        // The same answer may come every time: the sync goes on without it.
        expect(await settle("run-1")).toEqual({ finished: true });
        expect((await states("ABSENT")).variants).toBe(0);
        expect(await healthCodeAfterCheck()).toBe("deletions_unsettled");
        // The reads were given back, so the next sync is not blocked.
        shopify.answers.clear();
        await sync("run-2");
        await settle("run-2");
        expect(await listed(11, 21)).toEqual([21]);
      },
    );

    it("holds up neither the sync nor the other pages when Shopify refuses one page every time", async () => {
      const [first, second] = [1100, 1200].map((from) =>
        Array.from({ length: 50 }, (_, i) => from + i),
      );
      await product(1, first);
      await product(3, second);
      await product(2, [21]);
      shopify.variants.delete(1);
      shopify.variants.delete(3);
      await sync("run-1");
      shopify.refuses = (_name, ids) =>
        ids.includes(gid("ProductVariant", 1100));

      expect(await settle("run-1")).toEqual({ finished: true });
      expect(await listed(1100, 1200, 21)).toEqual([1100, 21]);
      // The product stays with the variants that are still listed.
      expect(await states("ABSENT")).toMatchObject({
        products: 1,
        variants: 50,
        items: 100,
      });

      shopify.refuses = () => false;
      await sync("run-2");
      await settle("run-2");
      expect(await states("LIVE")).toMatchObject({ products: 1, variants: 1 });
    });

    it("passes over something to bring back that Shopify refuses to read", async () => {
      await product(1, [11]);
      await webhookRemoves(1);
      shopify.variants.set(1, [11]);
      await sync("run-1");
      shopify.refuses = (name) => name.startsWith("CatalogFactProduct");
      expect(await settle("run-1")).toEqual({ finished: true });
      expect((await states("ABSENT")).products).toBe(1);

      shopify.refuses = () => false;
      await sync("run-2");
      await settle("run-2");
      expect(await listed(11)).toEqual([11]);
    });

    it("leaves a store that has nothing else, once Shopify counts none either", async () => {
      await product(1, [11]);
      shopify.variants.delete(1);
      await sync("run-1");
      shopify.uncounted = 1;
      await settle("run-1");
      expect(await listed(11)).toEqual([11]);

      shopify.uncounted = 0;
      await sync("run-2");
      await settle("run-2");
      expect(await listed(11)).toEqual([]);
      expect(new Set(shopify.witnesses)).toEqual(new Set([gid("Location", 5)]));

      await sync("run-1-levels", { domain: "inventory_levels" });
      shopify.levelsLeft = [{ id: "a level" }];
      await settle("run-1-levels", "inventory_levels");
      expect((await states("ABSENT")).levels).toBe(0);
      shopify.levelsLeft = [];
      await sync("run-2-levels", { domain: "inventory_levels" });
      await settle("run-2-levels", "inventory_levels");
      expect((await states("ABSENT")).levels).toBe(1);
    });

    it("takes its stock levels along when their location is deleted too", async () => {
      await product(1, [11]);
      await prisma.shopifyLocationFact.updateMany({
        data: {
          existenceState: "ABSENT",
          existenceKind: "ABSENT_CONFIRMED_QUERY",
          deletedAt: new Date(AT),
          deletionSource: "CONFIRMED_QUERY",
        },
      });
      await prisma.shopifyLocationFact.create({
        data: completeLocationData({ id: "4", ...HEALTHY() }),
      });
      shopify.locations = [4];
      shopify.variants.delete(1);
      await sync("run-1", { domain: "inventory_levels" });
      await settle("run-1", "inventory_levels");
      expect((await states("ABSENT")).levels).toBe(1);
      expect(shopify.witnesses).toEqual([gid("Location", 4)]);
    });

    it("is not asked for while the switch is off", async () => {
      process.env[SWITCH] = "false";
      await product(1, [11]);
      shopify.variants.delete(1);
      await sync("run-1");
      await settle("run-1");
      expect(shopify.asked("Existence")).toBe(0);
      expect((await states("ABSENT")).products).toBe(0);
    });

    describe("and very much is missing at once", () => {
      const LIMIT = { breakerAbsoluteCount: 3 };

      /** Product 1 is gone with its three variants and items. */
      async function missedOnce() {
        await product(1, [11, 12, 13]);
        await product(2, [21]);
        shopify.variants.delete(1);
        const first = await sync("run-1", LIMIT);
        expect(first.circuitBreakerHeldCount).toBe(7);
        await settle("run-1");
        expect(await listed(11, 12, 13, 21)).toEqual([11, 12, 13, 21]);
      }

      it("stays whole until a second sync misses it too, and that is written down", async () => {
        await missedOnce();
        // The same sync again, after a crash, is not a second opinion.
        await sync("run-1", LIMIT);
        await settle("run-1");
        expect(await listed(11, 12, 13, 21)).toEqual([11, 12, 13, 21]);

        await sync("run-2", { ...LIMIT, hour: 2 });
        await settle("run-2");
        expect(await listed(11, 12, 13, 21)).toEqual([21]);
        expect(await states("ABSENT")).toMatchObject({
          products: 1,
          variants: 3,
          items: 3,
        });
        expect(
          await prisma.dataIssue.findMany({
            where: { reasonCode: "CATALOG_BULK_DELETION_RELEASED" },
          }),
        ).toMatchObject([
          {
            shopId,
            syncRunId: "run-2",
            status: "RESOLVED",
            externalResourceType: "catalog",
            redactedEvidence: {
              missing: { Product: 1, ProductVariant: 3, InventoryItem: 3 },
              counts: {
                Product: { inProPo: 1, inShopify: 1 },
                ProductVariant: { inProPo: 1, inShopify: 1 },
                InventoryItem: { inProPo: 1, inShopify: 1 },
              },
              firstMissedBySyncs: ["run-1"],
            },
          },
        ]);
      });

      it("stays held when a second sync at once finds most of it again", async () => {
        await missedOnce();
        await product(3, []);
        shopify.variants.delete(3);
        shopify.variants.set(1, [11, 12]);
        const second = await sync("run-2", LIMIT);
        // The variant and its item, and the product that is missing since.
        expect(second).toMatchObject({
          nominatedCount: 0,
          circuitBreakerHeldCount: 3,
        });
        await settle("run-2");
        expect(shopify.asked("Existence")).toBe(0);
        expect(await listed(11, 12, 13, 21)).toEqual([11, 12, 13, 21]);
        expect(await states("ABSENT")).toMatchObject({ products: 0, items: 0 });
        expect(await prisma.dataIssue.count()).toBe(0);

        await sync("run-3", { ...LIMIT, hour: 2 });
        await settle("run-3");
        expect(await listed(11, 12, 13, 21)).toEqual([11, 12, 21]);
        expect(await states("LIVE")).toMatchObject({ products: 2 });
        expect(await prisma.dataIssue.count()).toBe(1);
      });

      it("goes by its id alone once only a few of them are left", async () => {
        await missedOnce();
        shopify.variants.set(1, [11, 12]);
        await sync("run-2", { ...LIMIT, hour: 2 });
        // A busy store: Shopify's count is never quite the same.
        shopify.uncounted = 5;
        await settle("run-2");
        expect(await listed(11, 12, 13, 21)).toEqual([11, 12, 21]);
        expect(shopify.asked("Counts")).toBe(0);
      });

      it("stays held, and the sync goes on, when Shopify refuses to count", async () => {
        await missedOnce();
        await sync("run-2", { ...LIMIT, hour: 2 });
        shopify.refuses = (name) => name === "CatalogFactCounts";
        expect(await settle("run-2")).toEqual({ finished: true });
        expect(await listed(11, 12, 13, 21)).toEqual([11, 12, 13, 21]);
      });

      it("counts from the next sync when the first one never succeeded", async () => {
        await missedOnce();
        await prisma.syncRun.update({
          where: { id: "run-1" },
          data: { status: "PARTIAL_FAILURE" },
        });
        await sync("run-2", { ...LIMIT, hour: 2 });
        await settle("run-2");
        expect(await listed(11, 12, 13, 21)).toEqual([11, 12, 13, 21]);
        await sync("run-3", { ...LIMIT, hour: 4 });
        await settle("run-3");
        expect(await listed(11, 12, 13, 21)).toEqual([21]);
        expect(await prisma.dataIssue.findFirstOrThrow()).toMatchObject({
          redactedEvidence: { firstMissedBySyncs: ["run-2"] },
        });
      });

      it("stays held when a read finds nothing meanwhile", async () => {
        await missedOnce();
        await webhook("products/update", { id: 1 });
        expect(
          await prisma.shopifyProductFact.findFirst({
            where: { shopifyGid: gid("Product", 1) },
          }),
        ).toMatchObject({
          absenceNominationState: "CIRCUIT_BREAKER_HELD",
          absenceCandidateEpochId: "run-1",
        });
      });

      it("keeps the product while its variants wait", async () => {
        await product(1, [11, 12, 13]);
        // Two of the items were read after the sync began: they stay below
        // the limit.
        await prisma.shopifyInventoryItemFact.updateMany({
          where: { id: { in: ["12", "13"] } },
          data: {
            existenceRequestGen: 1_000_000n,
            existenceResponseGen: 1_000_001n,
          },
        });
        shopify.variants.delete(1);
        await sync("run-1", LIMIT);
        await settle("run-1");
        expect(await states("ABSENT")).toMatchObject({
          products: 0,
          variants: 0,
          items: 0,
        });
      });

      it.each([
        ["the second sync follows within the hour", { hour: 1 }],
        ["the first sync did not succeed", { firstFailed: true }],
        ["Shopify counts more than would be left", { uncounted: 1 }],
        ["Shopify's count is not exact", { precision: "AT_LEAST" }],
      ])("stays listed when %s", async (_case, change) => {
        await missedOnce();
        const { hour, firstFailed, ...answers } = {
          hour: 2,
          firstFailed: false,
          ...change,
        };
        Object.assign(shopify, answers);
        if (firstFailed) {
          await prisma.syncRun.update({
            where: { id: "run-1" },
            data: { status: "PARTIAL_FAILURE" },
          });
        }
        await sync("run-2", { ...LIMIT, hour });
        await settle("run-2");
        expect(await listed(11, 12, 13, 21)).toEqual([11, 12, 13, 21]);
        expect(shopify.asked("Existence")).toBe(0);
        const { evidence } = await reconcileCatalogDiagnostics(
          authority,
          "catalog",
        );
        expect(evidence.absenceCandidateCount).toBe(7);
        expect(await healthCode()).toBe("deletions_unsettled");
      });

      it("is not let go by a second sync that did not succeed", async () => {
        await missedOnce();
        await sync("run-2", { ...LIMIT, hour: 2 });
        await prisma.syncRun.update({
          where: { id: "run-2" },
          data: { status: "PARTIAL_FAILURE" },
        });
        await settle("run-2");
        expect(shopify.asked("Existence")).toBe(0);
        expect(await listed(11, 12, 13, 21)).toEqual([11, 12, 13, 21]);
      });

      it("is still asked for by its id, and stays when Shopify answers", async () => {
        await missedOnce();
        await sync("run-2", { ...LIMIT, hour: 2 });
        const { graphql } = shopify;
        shopify.graphql = async (query, options) => {
          if (query.includes("CatalogFactExistence")) {
            shopify.variants.set(1, [11, 12, 13]);
          }
          return graphql.call(shopify, query, options);
        };
        await settle("run-2");
        expect(await listed(11, 12, 13, 21)).toEqual([11, 12, 13, 21]);
      });

      it("goes for stock levels too, once the export had every item", async () => {
        await product(1, [11, 12, 13]);
        await product(2, [21]);
        shopify.variants.delete(1);
        const levels = {
          ...LIMIT,
          domain: "inventory_levels" as const,
        };
        await sync("run-1", levels);
        await settle("run-1", "inventory_levels");
        await sync("run-2", { ...levels, hour: 2 });
        shopify.uncounted = 1;
        await settle("run-2", "inventory_levels");
        expect((await states("ABSENT")).levels).toBe(0);

        // What came after the sync does not speak against it.
        await product(3, [31, 32]);
        await prisma.shopifyInventoryItemFact.updateMany({
          where: { id: { in: ["31", "32"] } },
          data: { shopifyCreatedAt: new Date(Date.UTC(2026, 8, 6, 3)) },
        });
        shopify.uncounted = 0;
        await settle("run-2", "inventory_levels");
        expect((await states("ABSENT")).levels).toBe(3);
      });

      it("keeps stock levels when ProPo did not take in all that the export had", async () => {
        await product(1, [11, 12, 13]);
        await product(2, [21]);
        shopify.variants.delete(1);
        const levels = { ...LIMIT, domain: "inventory_levels" as const };
        await sync("run-1", levels);
        await sync("run-2", { ...levels, hour: 2 });
        await prisma.syncRun.update({
          where: { id: "run-2" },
          data: { bulkObjectCount: "3" },
        });
        await settle("run-2", "inventory_levels");
        expect((await states("ABSENT")).levels).toBe(0);
      });
    });

    it("goes on where it stopped when a store has too many for one attempt", async () => {
      await product(
        1,
        Array.from({ length: 60 }, (_, i) => 1100 + i),
      );
      await product(2, [21]);
      shopify.variants.delete(1);
      await sync("run-1");
      let attempts = 1;
      while (!(await settle("run-1", "catalog", 0)).finished) attempts += 1;
      expect(attempts).toBeGreaterThan(2);
      expect(await states("LIVE")).toMatchObject({ products: 1, variants: 1 });
      // Two pages of variants, one product, two pages of items.
      expect(shopify.asked("Existence")).toBe(5);
    });

    it("is asked for beside another live product each time", async () => {
      await product(
        1,
        Array.from({ length: 60 }, (_, i) => 1100 + i),
      );
      await product(2, [21, 22]);
      shopify.variants.delete(1);
      await sync("run-1");
      await settle("run-1");
      expect(shopify.witnesses).toEqual([
        gid("ProductVariant", 21),
        gid("ProductVariant", 22),
        gid("Product", 2),
        gid("InventoryItem", 21),
        gid("InventoryItem", 22),
      ]);
    });

    it("is no longer in question once a later sync sees it", async () => {
      await product(1, [11]);
      await product(2, [21]);
      const missed = shopify.variants.get(1)!;
      shopify.variants.delete(1);
      await sync("run-1");
      shopify.variants.set(1, missed);
      await sync("run-2");
      expect(
        await prisma.shopifyProductFact.count({
          where: { absenceNominationState: { not: "NONE" } },
        }),
      ).toBe(0);
    });

    it("comes back when it was removed by mistake", async () => {
      await product(1, [11]);
      const variants = shopify.variants.get(1)!;
      shopify.variants.delete(1);
      await webhook("products/delete", { id: 1 });
      expect(await listed(11)).toEqual([]);

      shopify.variants.set(1, variants);
      const before = shopify.queries.length;
      await sync("run-1");
      await settle("run-1");
      expect(await listed(11)).toEqual([11]);
      // The product first, so that no variant is there without it.
      expect(
        shopify.queries
          .slice(before)
          .filter((name) => /Product(Variant)?$/.test(name)),
      ).toEqual([
        "CatalogFactProduct",
        "CatalogFactProduct",
        "CatalogFactProductVariant",
        "CatalogFactProductVariant",
      ]);
    });

    it("keeps which sync found out while one read is not enough to bring it back", async () => {
      await product(1, [11]);
      await product(2, [21]);
      const variants = shopify.variants.get(1)!;
      shopify.variants.delete(1);
      await sync("run-1");
      await settle("run-1");
      const removed = () =>
        prisma.shopifyProductFact.findFirstOrThrow({
          where: { shopifyGid: gid("Product", 1) },
          select: {
            existenceState: true,
            absenceNominationState: true,
            absenceCandidateEpochId: true,
          },
        });
      const before = await removed();
      expect(before).toEqual({
        existenceState: "ABSENT",
        absenceNominationState: "CANDIDATE",
        absenceCandidateEpochId: "run-1",
      });

      shopify.variants.set(1, variants);
      await webhook("products/update", { id: 1 });

      expect(await removed()).toEqual(before);
    });

    it("is asked for once in a sync when it does not come back after all", async () => {
      await product(1, [11]);
      const variants = shopify.variants.get(1)!;
      shopify.variants.delete(1);
      await webhook("products/delete", { id: 1 });
      shopify.variants.set(1, variants);
      await sync("run-1");
      shopify.variants.delete(1);

      const before = shopify.queries.length;
      expect(await settle("run-1", "catalog", 0)).toEqual({ finished: false });
      expect(await settle("run-1", "catalog", 0)).toEqual({ finished: true });
      await settle("run-1");
      expect(shopify.queries.slice(before)).toEqual([
        "CatalogFactProduct",
        "CatalogFactProductVariant",
      ]);
      expect(await listed(11)).toEqual([]);

      shopify.variants.set(1, variants);
      await sync("run-2");
      await settle("run-2");
      expect(await listed(11)).toEqual([11]);
      const { evidence } = await reconcileCatalogDiagnostics(
        authority,
        "catalog",
      );
      expect(evidence.absenceCandidateCount).toBe(0);
    });

    it("is no longer in question when a stock level is connected again", async () => {
      await product(1, [11]);
      await product(2, [21]);
      const variants = shopify.variants.get(1)!;
      shopify.variants.delete(1);
      await sync("run-1", { domain: "inventory_levels" });
      await settle("run-1", "inventory_levels");
      expect((await states("ABSENT")).levels).toBe(1);
      shopify.variants.set(1, variants);
      await webhook("inventory_levels/connect", {
        inventory_item_id: 11,
        location_id: 5,
      });
      expect((await states("ABSENT")).levels).toBe(0);
      expect(
        await prisma.shopifyInventoryLevelFact.count({
          where: { absenceNominationState: { not: "NONE" } },
        }),
      ).toBe(0);
    });

    it("is not read again when it was deleted after the sync had seen it", async () => {
      await product(1, [11]);
      await sync("run-1");
      shopify.variants.delete(1);
      await webhook("products/delete", { id: 1 });
      const asked = shopify.queries.length;
      await settle("run-1");
      expect(shopify.queries.length).toBe(asked);
      expect(await listed(11)).toEqual([]);
    });

    it("takes no stock changes while it is gone, and comes back with today's stock", async () => {
      const db = createTenantDb(authority);
      const item = gid("InventoryItem", 11);
      const variant = gid("ProductVariant", 11);
      const stock = async () => {
        const lookup = await lookupInventory(db, {
          query: null,
          variantGid: variant,
        });
        return lookup.kind === "stock"
          ? lookup.stock.totals.available
          : lookup.kind;
      };
      const change = () =>
        recordInventoryOperation(db, {
          kind: "ADJUSTMENT",
          idempotencyKey: "adjustment:a",
          source: { type: "InventoryAdjustment", id: "a" },
          reason: "correction",
          quantityName: "available",
          referenceDocumentUri: null,
          actor: { shopifyUserId: null, displayName: null, channel: "SYSTEM" },
          note: null,
          lines: [
            {
              inventoryItemId: item,
              variantId: variant,
              locationId: gid("Location", 5),
              delta: 1,
              changeFromQuantity: null,
            },
          ],
        });
      await product(1, [11]);
      expect(await stock()).toBe(5);

      const variants = shopify.variants.get(1)!;
      shopify.variants.delete(1);
      await webhook("products/delete", { id: 1 });
      await webhook("inventory_items/delete", { id: 11 });
      await webhook("inventory_levels/disconnect", {
        inventory_item_id: 11,
        location_id: 5,
      });
      expect(await states("LIVE")).toEqual({
        products: 0,
        variants: 0,
        items: 0,
        levels: 0,
      });
      expect(await stock()).toBe("variant_missing");
      // What transfers, counts and receiving look an item up with.
      expect(await findVariantInventoryItems(db, [variant])).toEqual(new Map());
      await expect(change()).rejects.toThrow("not synced for this shop");
      expect(await prisma.inventoryOperation.count()).toBe(0);

      shopify.variants.set(1, variants);
      await sync("run-1");
      await settle("run-1");
      // Listed again, with the stock unknown until it is read.
      expect(await stock()).toBeNull();
      await sync("run-1-levels", { domain: "inventory_levels" });
      await settle("run-1-levels", "inventory_levels");
      expect(await stock()).toBe(9);
      expect(await states("ABSENT")).toEqual({
        products: 0,
        variants: 0,
        items: 0,
        levels: 0,
      });
      expect(
        (await findVariantInventoryItems(db, [variant])).get(variant),
      ).toMatchObject({ inventoryItemId: item });
      expect((await change()).created).toBe(true);
    });
  });
});
