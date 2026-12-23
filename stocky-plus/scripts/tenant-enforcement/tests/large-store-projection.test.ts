import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PrismaClient } from "@prisma/client";
import {
  projectAppliedCanonicalFacts,
  recoverPendingCompatibilityProjection,
} from "../../../app/jobs/workers/catalog-facts/projection";
import { createTenantDb } from "../../../app/tenant/tenant-db.server";
import {
  completeInventoryItemData,
  completeInventoryLevelData,
  completeLocationData,
  completeProductData,
  completeVariantData,
  resetF3Rows,
  setupF3Database,
  SHOP_A,
} from "./pr5-f3-test-helpers";

type State = "PROJECTION_PENDING" | "HEALTHY" | "DEGRADED";
type Authority = Awaited<ReturnType<typeof setupF3Database>>["authority"];

const range = (from: number, count: number) =>
  Array.from({ length: count }, (_, index) => String(from + index));

describe("copying synced facts for a store of any size", () => {
  let prisma: PrismaClient;
  let shopAId: string;
  let authority: Authority;

  beforeAll(async () => {
    ({ prisma, shopAId, authority } = await setupF3Database());
  }, 120_000);

  beforeEach(async () => {
    await resetF3Rows(prisma);
  });

  afterAll(async () => {
    await prisma?.$disconnect();
  });

  /** One item per variant, one level per item and location, ids shared. */
  async function seedStore(input: {
    products: number;
    variantsPerProduct: number;
    locations: number;
    state?: State;
    parentState?: State;
  }) {
    const state = input.state ?? "PROJECTION_PENDING";
    const parentState = input.parentState ?? state;
    const productIds = range(1, input.products);
    const variants = productIds.flatMap((productId) =>
      range(Number(productId) * 10_000, input.variantsPerProduct).map((id) => ({
        id,
        productId,
      })),
    );
    const locationIds = range(1, input.locations);
    await prisma.shopifyProductFact.createMany({
      data: productIds.map((id) =>
        completeProductData({
          id,
          shopId: shopAId,
          compatibilityProjectionState: parentState,
        }),
      ),
    });
    await prisma.shopifyLocationFact.createMany({
      data: locationIds.map((id) =>
        completeLocationData({
          id,
          shopId: shopAId,
          compatibilityProjectionState: parentState,
        }),
      ),
    });
    await prisma.shopifyVariantFact.createMany({
      data: variants.map(({ id, productId }) =>
        completeVariantData({
          id,
          productId,
          shopId: shopAId,
          compatibilityProjectionState: state,
        }),
      ),
    });
    await prisma.shopifyInventoryItemFact.createMany({
      data: variants.map(({ id }) =>
        completeInventoryItemData({
          id,
          variantId: id,
          shopId: shopAId,
          compatibilityProjectionState: parentState,
        }),
      ),
    });
    await prisma.shopifyInventoryLevelFact.createMany({
      data: variants.flatMap(({ id }) =>
        locationIds.map((locationId) =>
          completeInventoryLevelData({
            id: `level-${id}-${locationId}`,
            shopId: shopAId,
            itemId: id,
            locationId,
            available: Number(id) % 97,
            compatibilityProjectionState: state,
          }),
        ),
      ),
    });
    return { variants, locationIds };
  }

  async function countState(state: State): Promise<number> {
    const where = { compatibilityProjectionState: state };
    const counts = await Promise.all([
      prisma.shopifyProductFact.count({ where }),
      prisma.shopifyLocationFact.count({ where }),
      prisma.shopifyVariantFact.count({ where }),
      prisma.shopifyInventoryItemFact.count({ where }),
      prisma.shopifyInventoryLevelFact.count({ where }),
    ]);
    return counts.reduce((sum, value) => sum + value, 0);
  }

  it("finishes a location that stocks far more than 100 variants", async () => {
    await seedStore({ products: 4, variantsPerProduct: 300, locations: 2 });

    const result = await recoverPendingCompatibilityProjection({ authority });

    expect(result).toEqual({
      handedOver: 4 + 1200 + 2,
      projected: 1200 + 2400,
      failed: 0,
      finished: true,
    });
    expect(await countState("PROJECTION_PENDING")).toBe(0);
    expect(await countState("DEGRADED")).toBe(0);
    expect(await prisma.shopifyVariantCache.count()).toBe(1200);
    expect(await prisma.inventorySnapshot.count()).toBe(2400);
    const wrong = await prisma.$queryRaw<Array<{ count: number }>>`
      SELECT count(*)::int AS count
      FROM "ShopifyInventoryLevelFact" fact
      JOIN "ShopifyInventoryItemFact" item
        ON item."shopifyGid" = fact."inventoryItemGid"
      LEFT JOIN "InventorySnapshot" snap
        ON snap."shopifyVariantId" = item."shopifyVariantGid"
       AND snap."locationId" = fact."locationGid"
      WHERE snap."quantityAvailable" IS DISTINCT FROM fact."availableQuantity"`;
    expect(wrong[0]?.count).toBe(0);
  });

  it("copies everything that shows one changed product, item or location", async () => {
    await seedStore({
      products: 1,
      variantsPerProduct: 260,
      locations: 2,
      state: "HEALTHY",
    });

    const product = await projectAppliedCanonicalFacts({
      authority,
      canonicalIdentities: [
        {
          shopId: shopAId,
          resourceKind: "Product",
          shopifyGid: "gid://shopify/Product/1",
        },
      ],
    });
    expect(product).toMatchObject({ status: "SUCCEEDED", projected: 260 });

    const location = await projectAppliedCanonicalFacts({
      authority,
      canonicalIdentities: [
        {
          shopId: shopAId,
          resourceKind: "Location",
          shopifyGid: "gid://shopify/Location/2",
        },
      ],
    });
    expect(location).toMatchObject({ status: "SUCCEEDED", projected: 260 });
    expect(await prisma.inventorySnapshot.count()).toBe(260);

    const item = await projectAppliedCanonicalFacts({
      authority,
      canonicalIdentities: [
        {
          shopId: shopAId,
          resourceKind: "InventoryItem",
          shopifyGid: "gid://shopify/InventoryItem/10000",
        },
      ],
    });
    expect(item).toMatchObject({ status: "SUCCEEDED", projected: 1 + 2 });
    expect(await countState("PROJECTION_PENDING")).toBe(0);
  });

  it("gets one page further each time its time is up, and copies no row twice", async () => {
    await seedStore({
      products: 3,
      variantsPerProduct: 400,
      locations: 1,
      parentState: "HEALTHY",
    });
    await prisma.shopifyVariantFact.updateMany({
      data: { compatibilityProjectionState: "HEALTHY" },
    });

    const pages: number[] = [];
    for (let finished = false; !finished; ) {
      const result = await recoverPendingCompatibilityProjection({
        authority,
        deadline: Date.now() - 1,
      });
      pages.push(result.projected);
      finished = result.finished;
    }

    expect(pages).toEqual([500, 500, 200, 0]);
    expect(await countState("PROJECTION_PENDING")).toBe(0);
  });

  it("sets aside only the row that cannot be copied", async () => {
    await seedStore({ products: 2, variantsPerProduct: 300, locations: 1 });
    await prisma.shopifyInventoryLevelFact.update({
      where: { id: "level-10007-1" },
      data: { availableQuantity: null },
    });

    const result = await recoverPendingCompatibilityProjection({ authority });

    expect(result).toMatchObject({ failed: 1, finished: true });
    expect(await countState("DEGRADED")).toBe(1);
    expect(await prisma.inventorySnapshot.count()).toBe(599);
    expect(
      await prisma.inventorySnapshot.count({
        where: { shopifyVariantId: "gid://shopify/ProductVariant/10007" },
      }),
    ).toBe(0);
  });

  it("recovers a store left with locations and levels marked pending or failed", async () => {
    await seedStore({
      products: 1,
      variantsPerProduct: 450,
      locations: 1,
      state: "HEALTHY",
      parentState: "HEALTHY",
    });
    // How the old sync left a store: the location failed as a whole.
    await prisma.shopifyLocationFact.updateMany({
      data: { compatibilityProjectionState: "DEGRADED" },
    });

    const result = await recoverPendingCompatibilityProjection({ authority });

    expect(result).toEqual({
      handedOver: 1,
      projected: 450,
      failed: 0,
      finished: true,
    });
    expect(await countState("DEGRADED")).toBe(0);
    expect(await prisma.inventorySnapshot.count()).toBe(450);
  });

  it("reads zero everywhere a deleted variant was stocked", async () => {
    await seedStore({ products: 1, variantsPerProduct: 1, locations: 3 });
    await recoverPendingCompatibilityProjection({
      authority,
      now: new Date("2026-09-01T12:00:00Z"),
    });
    await prisma.shopifyVariantFact.updateMany({
      data: {
        existenceState: "ABSENT",
        existenceKind: "ABSENT_CONFIRMED_QUERY",
        deletedAt: new Date(),
        deletionSource: "CONFIRMED_QUERY",
        compatibilityProjectionState: "PROJECTION_PENDING",
      },
    });

    await recoverPendingCompatibilityProjection({
      authority,
      now: new Date("2026-09-02T12:00:00Z"),
    });

    expect(await prisma.shopifyVariantCache.count()).toBe(0);
    const today = await prisma.inventorySnapshot.findMany({
      where: { snapshotDate: new Date("2026-09-02T00:00:00Z") },
    });
    expect(today).toHaveLength(3);
    expect(today.every((row) => row.quantityAvailable === 0)).toBe(true);
    expect(today.every((row) => row.shop === SHOP_A)).toBe(true);
    expect(today.every((row) => row.shopId === shopAId)).toBe(true);
  });

  it("copies the newer title when a product changes while its page is being copied", async () => {
    await seedStore({ products: 1, variantsPerProduct: 200, locations: 1 });
    const rename = async () => {
      const db = createTenantDb(authority);
      await db.shopifyProductFact.updateMany({
        where: { shopifyGid: "gid://shopify/Product/1" },
        data: {
          title: "Renamed",
          compatibilityProjectionState: "PROJECTION_PENDING",
        },
      });
      await projectAppliedCanonicalFacts({
        authority,
        canonicalIdentities: [
          {
            shopId: shopAId,
            resourceKind: "Product",
            shopifyGid: "gid://shopify/Product/1",
          },
        ],
      });
    };
    for (let round = 0; round < 5; round += 1) {
      await prisma.shopifyProductFact.updateMany({
        data: { title: "Before", compatibilityProjectionState: "PROJECTION_PENDING" },
      });
      await prisma.shopifyVariantFact.updateMany({
        data: { compatibilityProjectionState: "PROJECTION_PENDING" },
      });
      await Promise.all([
        recoverPendingCompatibilityProjection({ authority }),
        rename(),
      ]);
      expect(
        await prisma.shopifyVariantCache.count({
          where: { NOT: { title: { startsWith: "Renamed" } } },
        }),
      ).toBe(0);
      expect(await countState("PROJECTION_PENDING")).toBe(0);
    }
  });
});
