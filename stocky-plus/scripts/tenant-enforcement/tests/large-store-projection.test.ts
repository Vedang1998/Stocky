import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { Prisma, type PrismaClient } from "@prisma/client";
import {
  projectAppliedCanonicalFacts,
  recoverPendingCompatibilityProjection,
} from "../../../app/jobs/workers/catalog-facts/projection";
import type { CanonicalApplyDb } from "../../../app/lib/catalog-facts";
import { projectVariantPage } from "../../../app/lib/catalog-facts/compatibility-projection";
import {
  takePendingLevels,
  takePendingVariants,
} from "../../../app/lib/catalog-facts/apply/projection-queue";
import { createTenantDb } from "../../../app/tenant/tenant-db.server";
import {
  completeInventoryItemData,
  completeInventoryLevelData,
  completeLocationData,
  completeProductData,
  completeVariantData,
  resetF3Rows,
  setupF3Database,
} from "./pr5-f3-test-helpers";

vi.mock(
  "../../../app/lib/catalog-facts/compatibility-projection",
  async (original) => {
    const actual =
      await original<
        typeof import("../../../app/lib/catalog-facts/compatibility-projection")
      >();
    return { ...actual, projectVariantPage: vi.fn(actual.projectVariantPage) };
  },
);

type State = "PROJECTION_PENDING" | "HEALTHY" | "DEGRADED";
type Authority = Awaited<ReturnType<typeof setupF3Database>>["authority"];

const range = (from: number, count: number) =>
  Array.from({ length: count }, (_, index) => String(from + index));

describe("copying synced facts for a store of any size", () => {
  let prisma: PrismaClient;
  let shopAId: string;
  let shopBId: string;
  let authority: Authority;

  beforeAll(async () => {
    ({ prisma, shopAId, shopBId, authority } = await setupF3Database());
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

  /** The rows these variants are copied to belong to another shop. */
  async function damageCopies(...variantIds: number[]): Promise<void> {
    await prisma.shopifyVariantCache.createMany({
      data: variantIds.map((id) => ({
        shop: authority.myshopifyDomain,
        shopId: shopBId,
        shopifyVariantId: `gid://shopify/ProductVariant/${id}`,
        shopifyProductId: "gid://shopify/Product/1",
        title: "Of the other shop",
      })),
    });
  }

  function countLevels(state: State): Promise<number> {
    return prisma.shopifyInventoryLevelFact.count({
      where: { compatibilityProjectionState: state },
    });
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
    expect(await countLevels("HEALTHY")).toBe(2400);
    // Screens read the levels themselves; no copy of them is kept (#364).
    expect(await prisma.inventorySnapshot.count()).toBe(0);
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
    expect(await countLevels("PROJECTION_PENDING")).toBe(0);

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
    expect(await countLevels("HEALTHY")).toBe(599);
    expect(
      await prisma.shopifyInventoryLevelFact.findUnique({
        where: { id: "level-10007-1" },
      }),
    ).toMatchObject({ compatibilityProjectionState: "DEGRADED" });
  });

  it("sets aside only the row the database refuses, however large its page", async () => {
    await seedStore({ products: 2, variantsPerProduct: 300, locations: 1 });
    await damageCopies(10007);
    vi.mocked(projectVariantPage).mockClear();

    const result = await recoverPendingCompatibilityProjection({ authority });

    // About ten halvings, and then pages that grow again.
    expect(vi.mocked(projectVariantPage).mock.calls.length).toBeLessThan(40);

    expect(result).toMatchObject({
      projected: 599 + 600,
      failed: 1,
      finished: true,
    });
    expect(
      await prisma.shopifyVariantFact.findMany({
        where: { compatibilityProjectionState: { not: "HEALTHY" } },
        select: { shopifyGid: true, compatibilityProjectionState: true },
      }),
    ).toEqual([
      {
        shopifyGid: "gid://shopify/ProductVariant/10007",
        compatibilityProjectionState: "DEGRADED",
      },
    ]);
    expect(
      await prisma.shopifyVariantCache.count({ where: { shopId: shopAId } }),
    ).toBe(599);
    expect(
      await prisma.shopifyVariantCache.findMany({ where: { shopId: shopBId } }),
    ).toMatchObject([{ title: "Of the other shop" }]);
  });

  it("sets aside the refused row, not one that is queued before it meanwhile", async () => {
    await seedStore({ products: 1, variantsPerProduct: 3, locations: 1 });
    await damageCopies(10001);
    const copied = { compatibilityProjectionState: "HEALTHY" } as const;
    await prisma.shopifyProductFact.updateMany({ data: copied });
    await prisma.shopifyInventoryItemFact.updateMany({ data: copied });
    await prisma.shopifyVariantFact.updateMany({
      where: { shopifyGid: "gid://shopify/ProductVariant/10000" },
      data: copied,
    });
    const copyPage = vi.mocked(projectVariantPage).getMockImplementation()!;
    let queued = false;
    vi.mocked(projectVariantPage).mockImplementation(async (tx, keys) => {
      const page = copyPage(tx, keys);
      if (keys.length === 1 && !queued) {
        await page.catch(() => undefined);
        queued = true;
        await prisma.shopifyVariantFact.updateMany({
          where: { shopifyGid: "gid://shopify/ProductVariant/10000" },
          data: { compatibilityProjectionState: "PROJECTION_PENDING" },
        });
      }
      return page;
    });
    try {
      await recoverPendingCompatibilityProjection({ authority });
    } finally {
      vi.mocked(projectVariantPage).mockImplementation(copyPage);
    }

    expect(queued).toBe(true);
    expect(
      await prisma.shopifyVariantFact.findMany({
        orderBy: { shopifyGid: "asc" },
        select: { compatibilityProjectionState: true },
      }),
    ).toEqual(
      ["HEALTHY", "DEGRADED", "HEALTHY"].map((state) => ({
        compatibilityProjectionState: state,
      })),
    );
  });

  it("stops when the database refuses one row after another", async () => {
    await seedStore({ products: 1, variantsPerProduct: 150, locations: 1 });
    await damageCopies(...range(10_000, 150).map(Number));

    await expect(
      recoverPendingCompatibilityProjection({ authority }),
    ).rejects.toThrow("row-level security");

    expect(
      await prisma.shopifyVariantFact.count({
        where: { compatibilityProjectionState: "PROJECTION_PENDING" },
      }),
    ).toBe(50);
  });

  it("sets no row aside for a failure that is not about a row", async () => {
    await seedStore({ products: 1, variantsPerProduct: 3, locations: 1 });
    const closed = new Prisma.PrismaClientKnownRequestError(
      "Server has closed the connection.",
      { code: "P1017", clientVersion: "test" },
    );
    vi.mocked(projectVariantPage).mockRejectedValueOnce(closed);

    await expect(
      recoverPendingCompatibilityProjection({ authority }),
    ).rejects.toBe(closed);

    expect(await countState("DEGRADED")).toBe(0);
    expect(await prisma.shopifyVariantCache.count()).toBe(0);
  });

  it("replaces what an earlier copy of the row says", async () => {
    await seedStore({ products: 1, variantsPerProduct: 1, locations: 1 });
    await recoverPendingCompatibilityProjection({ authority });
    const before = await prisma.shopifyVariantCache.findFirstOrThrow();
    await prisma.shopifyProductFact.updateMany({
      data: {
        title: "Renamed",
        compatibilityProjectionState: "PROJECTION_PENDING",
      },
    });
    await prisma.shopifyVariantFact.updateMany({
      data: { sku: "NEW-SKU", barcode: "4006381333931" },
    });

    await recoverPendingCompatibilityProjection({ authority });

    expect(await prisma.shopifyVariantCache.findMany()).toMatchObject([
      {
        id: before.id,
        title: expect.stringMatching(/^Renamed/),
        sku: "NEW-SKU",
        barcode: "4006381333931",
      },
    ]);
    expect(before.title).not.toMatch(/^Renamed/);
  });

  it("lets no changed product be handed over while a page is being copied", async () => {
    await seedStore({ products: 1, variantsPerProduct: 1, locations: 1 });
    await recoverPendingCompatibilityProjection({ authority });
    await prisma.shopifyVariantFact.updateMany({
      data: { compatibilityProjectionState: "PROJECTION_PENDING" },
    });

    let copy: ReturnType<typeof recoverPendingCompatibilityProjection>;
    await prisma.$transaction(async (tx) => {
      // Holds the page up in the middle, where it writes the copy.
      await tx.$queryRaw`SELECT id FROM "ShopifyVariantCache" FOR UPDATE`;
      copy = recoverPendingCompatibilityProjection({ authority });
      await vi.waitFor(
        async () => {
          const [{ waiting }] = await prisma.$queryRaw<[{ waiting: number }]>`
            SELECT count(*)::int AS waiting FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock'`;
          expect(waiting).toBe(1);
        },
        { timeout: 4_000 },
      );
      const [{ free }] = await tx.$queryRaw<[{ free: boolean }]>`
        SELECT pg_try_advisory_xact_lock(
          hashtextextended('catalog-projection:' || ${shopAId}, 0)) AS free`;
      expect(free).toBe(false);
    });

    expect(await copy!).toMatchObject({ projected: 1, finished: true });
  });

  it("takes only this shop's rows, also where row security would not stop it", async () => {
    await seedStore({ products: 1, variantsPerProduct: 1, locations: 1 });
    const take = { afterGid: "", limit: 10, scope: { by: "shop" } } as const;
    const after = { inventoryItemGid: "", locationGid: "" };
    // The owner of the tables reads every shop's rows.
    const owner = prisma as unknown as CanonicalApplyDb;

    expect(
      await takePendingVariants(owner, { ...take, shopId: shopAId }),
    ).toHaveLength(1);
    expect(
      await takePendingVariants(owner, { ...take, shopId: shopBId }),
    ).toEqual([]);
    expect(
      await takePendingLevels(owner, { ...take, after, shopId: shopAId }),
    ).toHaveLength(1);
    expect(
      await takePendingLevels(owner, { ...take, after, shopId: shopBId }),
    ).toEqual([]);
  });

  it("stops before the next page once another worker has the job", async () => {
    await seedStore({ products: 1, variantsPerProduct: 1, locations: 1 });
    const lost = new Error("lost");

    await expect(
      recoverPendingCompatibilityProjection({
        authority,
        signal: AbortSignal.abort(lost),
      }),
    ).rejects.toBe(lost);
    expect(await countState("HEALTHY")).toBe(0);
  });

  it("stops between two pages once another worker has the job", async () => {
    await seedStore({ products: 1, variantsPerProduct: 600, locations: 1 });
    const lost = new AbortController();
    const copyPage = vi.mocked(projectVariantPage).getMockImplementation()!;
    vi.mocked(projectVariantPage).mockImplementationOnce((tx, keys) => {
      lost.abort(new Error("lost"));
      return copyPage(tx, keys);
    });

    await expect(
      recoverPendingCompatibilityProjection({ authority, signal: lost.signal }),
    ).rejects.toThrow("lost");

    // The page it was copying is whole; the next one is left alone.
    expect(await prisma.shopifyVariantCache.count()).toBe(500);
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
    expect(await countLevels("HEALTHY")).toBe(450);
  });

  it("takes a deleted variant off the product list and writes no stock copy", async () => {
    await seedStore({ products: 1, variantsPerProduct: 1, locations: 3 });
    await recoverPendingCompatibilityProjection({ authority });
    expect(await prisma.shopifyVariantCache.count()).toBe(1);
    await prisma.shopifyVariantFact.updateMany({
      data: {
        existenceState: "ABSENT",
        existenceKind: "ABSENT_CONFIRMED_QUERY",
        deletedAt: new Date(),
        deletionSource: "CONFIRMED_QUERY",
        compatibilityProjectionState: "PROJECTION_PENDING",
      },
    });

    await recoverPendingCompatibilityProjection({ authority });

    expect(await prisma.shopifyVariantCache.count()).toBe(0);
    expect(await prisma.inventorySnapshot.count()).toBe(0);
    expect(await countState("PROJECTION_PENDING")).toBe(0);
    expect(await countState("DEGRADED")).toBe(0);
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
