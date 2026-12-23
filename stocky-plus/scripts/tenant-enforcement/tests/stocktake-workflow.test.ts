/**
 * The stocktake workflow against the inventory ledger: starting full and
 * partial counts, counting by hand and by scan, missed items, movement
 * review, completion, cancellation and the read side — disposable
 * PostgreSQL 16 with RLS applied, and the in-memory Shopify double from the
 * ledger suite.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { MAX_OPERATION_LINES } from "../../../app/services/inventory-writes/payload";
import type { ReadLevelQuantities } from "../../../app/services/inventory-writes/shopify-levels.server";
import type { InventoryActor } from "../../../app/services/inventory-writes/types";
import { PDF_LINES_PER_PART } from "../../../app/lib/pdf/parts";
import { readCountSheet } from "../../../app/services/stocktakes/stocktake-count-sheet.server";
import { readStocktakeLabelRun } from "../../../app/services/stocktakes/stocktake-labels.server";
import {
  getStocktake,
  getStocktakeLineRange,
  getStocktakeLines,
  getStocktakeProgress,
  getStocktakeRecountHistory,
  listStocktakeLinesForExport,
  listStocktakes,
  RECOUNT_HISTORY_LIMIT,
  STOCKTAKE_LINE_PAGE_SIZE,
} from "../../../app/services/stocktakes/stocktake-read.server";
import {
  addStocktakeItems,
  cancelStocktake,
  clearZeroFill,
  completeStocktake,
  createStocktake,
  MAX_ADDED_ITEMS,
  MAX_COUNTED_QUANTITY,
  recordStocktakeScan,
  requestStocktakeRecount,
  resolveStocktakeMovement,
  saveStocktakeCount,
  withdrawStocktakeRecount,
  zeroFillUncounted,
  type CompleteStocktakeOptions,
} from "../../../app/services/stocktakes/stocktake.server";
import {
  getStocktakeDifferenceValue,
  keepDifferenceCosts,
  listStocktakeLineValues,
} from "../../../app/services/stocktakes/stocktake-value.server";
import { resolveAuthorityAfterVerifiedAuth } from "../../../app/tenant/bootstrap.server";
import {
  createTenantDb,
  type TenantDb,
} from "../../../app/tenant/tenant-db.server";
import { FakeShopify, item, location } from "./fake-shopify-inventory";
import { resetSchemaAndApplyEnforcement } from "./helpers";
import {
  completeInventoryItemData,
  completeInventoryLevelData,
  completeLocationData,
  completeProductData,
  completeVariantData,
} from "./pr5-f3-test-helpers";
import { listCountSelectionChoices } from "../../../app/services/stocktakes/stocktake-selection.server";

const SHOP_A = "stocktake-workflow-a.myshopify.com";
const SHOP_B = "stocktake-workflow-b.myshopify.com";

const variant = (n: number) => `gid://shopify/ProductVariant/${n}`;
const productGid = (n: number) => `gid://shopify/Product/${n}`;
const RED = variant(1);
const WHITE = variant(2);
const ROSE = variant(3);
const CIDER = variant(4);
const PORT = variant(6);
const GIN = variant(7);
const TWIN_A = variant(8);
const TWIN_B = variant(9);
const OTHER_SHOPS = variant(99);

const CELLAR = location(11);
const SHOPFRONT = location(12);
const INACTIVE = location(13);
const EMPTY_ROOM = location(14);
const WAREHOUSE = location(15);
const OTHER_SHOPS_LOCATION = location(21);

const STAFF: InventoryActor = {
  shopifyUserId: "42",
  displayName: null,
  channel: "ADMIN",
};
const COUNTER: InventoryActor = { ...STAFF, shopifyUserId: "77" };
const NOW = new Date("2026-11-12T09:00:00.000Z");
const fixedClock = { now: () => NOW };

const CLOSED_MESSAGE =
  "This count is closed. Its lines can no longer be changed.";

/** Synced quantities at the start of every test: [item, location, on hand, available]. */
const SYNCED_LEVELS: Array<[number, number, number | null, number | null]> = [
  [101, 11, 10, 8],
  [102, 11, 20, 20],
  // Rosé is stocked in the cellar but its quantities have not synced yet.
  [103, 11, null, null],
  // Cider is not tracked for inventory.
  [104, 11, 3, 3],
  // Item 105 has no catalog variant.
  [105, 11, 4, 4],
  [101, 12, 99, 99],
  // Port is stocked at the shopfront only.
  [106, 12, 7, 7],
];

describe("stocktake workflow", () => {
  let prisma: PrismaClient;
  let dbA: TenantDb;
  let dbB: TenantDb;
  let shopAId: string;
  let shopify: FakeShopify;
  /** Items Shopify stocks in the cellar, for the live quantity read. */
  let stockedInShopify: Set<number>;
  /** `item@location` pairs Shopify does not stock outside the cellar. */
  let unstockedElsewhere: Set<string>;

  const readQuantities: ReadLevelQuantities = async (
    locationId,
    inventoryItemIds,
  ) =>
    new Map(
      inventoryItemIds.map((id) => {
        const itemNumber = Number(id.split("/").pop());
        const locationNumber = Number(locationId.split("/").pop());
        return [
          id,
          (
            locationNumber === 11
              ? stockedInShopify.has(itemNumber)
              : !unstockedElsewhere.has(`${itemNumber}@${locationNumber}`)
          )
            ? shopify.level(itemNumber, locationNumber)
            : null,
        ];
      }),
    );

  // Putting items on a sheet reads their expected quantity from the fake Shopify.
  const start = (
    db: TenantDb,
    input: Parameters<typeof createStocktake>[2],
    options: Parameters<typeof createStocktake>[3] = {},
  ) => createStocktake(db, null, input, { readQuantities, ...options });
  const scan = (
    db: TenantDb,
    input: Parameters<typeof recordStocktakeScan>[2],
    options: Parameters<typeof recordStocktakeScan>[3] = {},
  ) => recordStocktakeScan(db, null, input, { readQuantities, ...options });
  const saveCount = (
    db: TenantDb,
    input: Parameters<typeof saveStocktakeCount>[2],
    options: Parameters<typeof saveStocktakeCount>[3] = {},
  ) => saveStocktakeCount(db, null, input, { readQuantities, ...options });
  const addItems = (
    db: TenantDb,
    input: Parameters<typeof addStocktakeItems>[2],
  ) => addStocktakeItems(db, null, input, { readQuantities });

  const enabled = (
    extra: Partial<CompleteStocktakeOptions> = {},
  ): CompleteStocktakeOptions => ({
    sendBatch: shopify.send,
    isCapabilityEnabled: () => true,
    readQuantities,
    ...extra,
  });

  /** Shopify refuses the change at `index` of the next request and applies nothing. */
  function rejectNextChangeAt(index: number) {
    shopify.next(() => ({
      kind: "rejected",
      errors: [
        {
          code: "ITEM_NOT_STOCKED_AT_LOCATION",
          message: "The item is not stocked at the location.",
          changeIndex: index,
        },
      ],
    }));
  }

  const operations = (id: string) =>
    prisma.inventoryOperation.findMany({
      where: { sourceType: "Stocktake", sourceId: id },
      orderBy: { createdAt: "asc" },
      include: { lines: { orderBy: { lineNumber: "asc" } } },
    });

  const status = async (id: string) =>
    (await prisma.stocktake.findUniqueOrThrow({ where: { id } })).status;

  const lineOf = (stocktakeId: string, shopifyVariantId: string) =>
    prisma.stocktakeLineItem.findFirstOrThrow({
      where: { stocktakeId, shopifyVariantId },
    });

  async function setSynced(
    itemNumber: number,
    quantities: { onHand?: number | null; available?: number | null },
    locationNumber = 11,
  ) {
    await prisma.shopifyInventoryLevelFact.updateMany({
      where: {
        shopId: shopAId,
        inventoryItemGid: item(itemNumber),
        locationGid: location(locationNumber),
      },
      data: {
        ...(quantities.onHand !== undefined
          ? { onHandQuantity: quantities.onHand }
          : {}),
        ...(quantities.available !== undefined
          ? { availableQuantity: quantities.available }
          : {}),
      },
    });
  }

  /** A full count of the cellar: Red wine (10 expected) and White wine (20 expected). */
  async function startCount(
    extra: { blind?: boolean; name?: string | null } = {},
  ) {
    const created = await start(
      dbA,
      {
        shop: SHOP_A,
        locationId: CELLAR,
        name: extra.name ?? "Cellar",
        blind: extra.blind,
        actor: STAFF,
      },
      fixedClock,
    );
    if (!created.ok) throw new Error(created.error);
    const lines = await prisma.stocktakeLineItem.findMany({
      where: { stocktakeId: created.stocktakeId },
    });
    const lineFor = (shopifyVariantId: string) =>
      lines.find((l) => l.shopifyVariantId === shopifyVariantId)!.id;
    return { id: created.stocktakeId, lineFor, created };
  }

  async function startPartialCount() {
    const created = await start(dbA, {
      shop: SHOP_A,
      locationId: CELLAR,
      name: "Spot check",
      scope: "PARTIAL",
      actor: STAFF,
    });
    if (!created.ok) throw new Error(created.error);
    return created.stocktakeId;
  }

  async function count(lineId: string, countedQty: number | null) {
    expect(await saveCount(dbA, { lineId, countedQty })).toEqual({
      ok: true,
    });
  }

  const complete = (id: string, extra: Parameters<typeof enabled>[0] = {}) =>
    completeStocktake(dbA, null, STAFF, id, enabled(extra));

  /**
   * Complete a count while someone else does `meanwhile`: after the request
   * has read the count's lines, while it reads Shopify, and so before it has
   * recorded anything to send.
   */
  const completeWhile = (id: string, meanwhile: () => Promise<unknown>) => {
    let interfered = false;
    return complete(id, {
      readQuantities: async (...read) => {
        if (!interfered) {
          interfered = true;
          await meanwhile();
        }
        return readQuantities(...read);
      },
    });
  };

  /**
   * Someone else's request holds the count's lock for `ms`, as a save of many
   * lines does. `held` settles once it has the lock, `released` once it has
   * let go.
   */
  function holdCount(id: string, ms: number) {
    let gotLock!: () => void;
    const held = new Promise<void>((done) => (gotLock = done));
    const released = prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT 1 FROM "Stocktake" WHERE "id" = ${id} FOR UPDATE`;
        gotLock();
        await new Promise((done) => setTimeout(done, ms));
      },
      { timeout: ms + 10_000 },
    );
    return { held, released };
  }
  /** Short limits, so a step that waits for the lock above runs out of time. */
  const IMPATIENT = { maxWait: 5_000, timeout: 500 };
  const HOLD_MS = 1_500;

  beforeAll(async () => {
    ({ prisma } = await resetSchemaAndApplyEnforcement());
    const [shopA, shopB] = await Promise.all([
      prisma.shop.create({
        data: { myshopifyDomain: SHOP_A, processingEnabled: true },
      }),
      prisma.shop.create({
        data: { myshopifyDomain: SHOP_B, processingEnabled: true },
      }),
    ]);
    shopAId = shopA.id;

    await prisma.shopifyLocationFact.createMany({
      data: [
        ...["11", "12", "14", "15"].map((id) =>
          completeLocationData({ id, shopId: shopA.id }),
        ),
        {
          ...completeLocationData({ id: "13", shopId: shopA.id }),
          isActive: false,
        },
        completeLocationData({ id: "21", shopId: shopB.id }),
      ],
    });
    await prisma.shopifyInventoryItemFact.createMany({
      data: [
        ...[101, 102, 103, 104, 105, 106].map((n) => ({
          ...completeInventoryItemData({ id: String(n), shopId: shopA.id }),
          shopifyVariantGid: null,
          tracked: n !== 104,
        })),
        {
          ...completeInventoryItemData({ id: "201", shopId: shopB.id }),
          shopifyVariantGid: null,
        },
      ],
    });
    await prisma.shopifyVariantCache.createMany({
      data: [
        { id: RED, title: "Red wine", sku: "RED-750", barcode: "1111", n: 101 },
        {
          id: WHITE,
          title: "White wine",
          sku: "WHT-750",
          barcode: "2222",
          n: 102,
        },
        { id: ROSE, title: "Rosé", sku: "ROS-750", barcode: "3333", n: 103 },
        { id: CIDER, title: "Cider", sku: "CID-330", barcode: "4444", n: 104 },
        { id: PORT, title: "Port", sku: "PRT-500", barcode: "6666", n: 106 },
        {
          id: GIN,
          title: "Unlinked gin",
          sku: "GIN-700",
          barcode: "7777",
          n: null,
        },
        { id: TWIN_A, title: "Twin A", sku: "TWN-A", barcode: "8888", n: null },
        { id: TWIN_B, title: "Twin B", sku: "TWN-B", barcode: "8888", n: null },
      ].map((v) => ({
        shop: SHOP_A,
        shopId: shopA.id,
        shopifyVariantId: v.id,
        title: v.title,
        sku: v.sku,
        barcode: v.barcode,
        inventoryItemId: v.n === null ? null : item(v.n),
      })),
    });
    await prisma.shopifyVariantCache.create({
      data: {
        shop: SHOP_B,
        shopId: shopB.id,
        shopifyVariantId: OTHER_SHOPS,
        title: "Other shop's whisky",
        sku: "RED-750",
        barcode: "1111",
        inventoryItemId: item(201),
      },
    });
    await prisma.shopifyInventoryLevelFact.create({
      data: {
        ...completeInventoryLevelData({
          id: "level-b",
          shopId: shopB.id,
          itemId: "201",
          locationId: "21",
        }),
        onHandQuantity: 50,
      },
    });

    const authority = async (domain: string) =>
      (
        await resolveAuthorityAfterVerifiedAuth({
          verifiedDomain: domain,
          source: "verified_admin_request",
          correlationId: "stocktake-workflow-test",
          createIfMissing: false,
        })
      ).tenant;
    dbA = createTenantDb(await authority(SHOP_A));
    dbB = createTenantDb(await authority(SHOP_B));
  }, 180_000);

  beforeEach(async () => {
    await prisma.$executeRawUnsafe(
      `TRUNCATE TABLE "InventoryOperationLine", "InventoryOperation",
         "StocktakeLineItem", "Stocktake" CASCADE`,
    );
    await prisma.shopifyInventoryLevelFact.deleteMany({
      where: { shopId: shopAId, locationGid: { not: WAREHOUSE } },
    });
    await prisma.shopifyInventoryLevelFact.createMany({
      data: SYNCED_LEVELS.map(
        ([itemNumber, locationNumber, onHand, available]) => ({
          ...completeInventoryLevelData({
            id: `level-${itemNumber}-${locationNumber}`,
            shopId: shopAId,
            itemId: String(itemNumber),
            locationId: String(locationNumber),
            available,
          }),
          onHandQuantity: onHand,
        }),
      ),
    });
    shopify = new FakeShopify();
    shopify.setLevel(101, 10, 11);
    shopify.setLevel(102, 20, 11);
    shopify.setLevel(103, 5, 11);
    // Rosé has a synced level in the cellar, but Shopify no longer stocks it there.
    stockedInShopify = new Set([101, 102]);
    unstockedElsewhere = new Set();
    shopify.setLevel(101, 99, 12);
    shopify.setLevel(106, 7, 12);
    shopify.setLevel(201, 50, 21);
  });

  afterAll(async () => {
    await prisma?.$disconnect();
  });

  describe("starting a count", () => {
    it("lists every tracked, synced item stocked at the location with its on-hand quantity", async () => {
      const { id, created } = await startCount();

      expect(created).toEqual({
        ok: true,
        stocktakeId: id,
        lineCount: 2,
        expectedSource: "LIVE",
        skippedUnsynced: 1,
        skippedUnlinked: 1,
      });
      const lines = await prisma.stocktakeLineItem.findMany({
        where: { stocktakeId: id },
        orderBy: { shopifyVariantId: "asc" },
      });
      expect(
        lines.map((l) => [
          l.shopifyVariantId,
          l.expectedQty,
          l.countedQty,
          l.expectedReadAt,
        ]),
      ).toEqual([
        [RED, 10, null, NOW],
        [WHITE, 20, null, NOW],
      ]);
      expect(
        await prisma.stocktake.findUniqueOrThrow({ where: { id } }),
      ).toMatchObject({
        name: "Cellar",
        locationId: CELLAR,
        status: "IN_PROGRESS",
        scope: "FULL",
        quantityBasis: "ON_HAND",
        expectedSource: "LIVE",
        blind: false,
        startedAt: NOW,
        startedByUserId: "42",
      });
    });

    it("names an unnamed count after the day it started and remembers a blind count", async () => {
      const created = await start(
        dbA,
        { shop: SHOP_A, locationId: CELLAR, name: "  ", blind: true },
        fixedClock,
      );

      expect(created.ok).toBe(true);
      expect(await prisma.stocktake.findFirstOrThrow()).toMatchObject({
        name: "Count 2026-11-12",
        blind: true,
        startedByUserId: null,
      });
    });

    it("starts a partial count with an empty sheet", async () => {
      const id = await startPartialCount();

      expect(
        await prisma.stocktake.findUniqueOrThrow({ where: { id } }),
      ).toMatchObject({ scope: "PARTIAL", quantityBasis: "ON_HAND" });
      expect(await prisma.stocktakeLineItem.count()).toBe(0);
    });

    it.each([
      ["a deactivated location", { locationId: INACTIVE }],
      ["another shop's location", { locationId: OTHER_SHOPS_LOCATION }],
      ["no location", { locationId: null }],
      ["an unknown kind of count", { locationId: CELLAR, scope: "EVERYTHING" }],
      [
        "a name that is too long",
        { locationId: CELLAR, name: "x".repeat(121) },
      ],
    ])("does not start a count with %s", async (_label, input) => {
      const result = await start(dbA, {
        shop: SHOP_A,
        name: null,
        ...input,
      });

      expect(result.ok).toBe(false);
      expect(await prisma.stocktake.count()).toBe(0);
    });

    it("does not start a full count where nothing can be counted, and says why", async () => {
      expect(
        await start(dbA, {
          shop: SHOP_A,
          locationId: EMPTY_ROOM,
          name: null,
        }),
      ).toEqual({
        ok: false,
        error:
          "No tracked items are stocked at this location in Shopify, so there is nothing to count. To count specific items, start a partial count.",
      });

      unstockedElsewhere.add("101@12").add("106@12");
      expect(
        await start(dbA, {
          shop: SHOP_A,
          locationId: SHOPFRONT,
          name: null,
        }),
      ).toEqual({
        ok: false,
        error:
          "Shopify has no on-hand quantity for the items synced at this location. Choose Sync catalog on the Home page, then start the count again.",
      });
      expect(await prisma.stocktake.count()).toBe(0);
    });
  });

  describe("a count of one vendor, product type, collection or tag", () => {
    let shopBId: string;
    const SUMMER = "gid://shopify/Collection/501";
    const OTHER_SHOPS_COLLECTION = "gid://shopify/Collection/601";
    /** Long enough that the count's name is cut, with an emoji where the cut falls. */
    const LONG_TAG = `${"x".repeat(94)}\u{1F377} cellar`;

    const selected = (
      kind: "VENDOR" | "PRODUCT_TYPE" | "COLLECTION" | "TAG",
      value: string,
      locationId = CELLAR,
      db: TenantDb = dbA,
    ) =>
      start(
        db,
        {
          shop: db === dbA ? SHOP_A : SHOP_B,
          locationId,
          name: null,
          scope: "PARTIAL",
          selection: { kind, value },
          actor: STAFF,
        },
        fixedClock,
      );

    /** The items on the sheet of a count that started, with their expected quantities. */
    async function sheet(created: Awaited<ReturnType<typeof selected>>) {
      if (!created.ok) throw new Error(created.error);
      const lines = await prisma.stocktakeLineItem.findMany({
        where: { stocktakeId: created.stocktakeId },
        orderBy: { shopifyVariantId: "asc" },
      });
      return lines.map((l) => [l.shopifyVariantId, l.expectedQty]);
    }

    beforeAll(async () => {
      shopBId = (
        await prisma.shop.findUniqueOrThrow({
          where: { myshopifyDomain: SHOP_B },
        })
      ).id;
      const product = (
        id: string,
        shopId: string,
        vendor: string,
        productType: string,
        tags: string[],
      ) => ({
        ...completeProductData({ id, shopId }),
        vendor,
        productType,
        tags,
      });
      await prisma.shopifyProductFact.createMany({
        data: [
          product("8001", shopAId, "Vineyard One", "Wine", [
            "red",
            "cellar",
            LONG_TAG,
          ]),
          product("8002", shopAId, "Vineyard One", "Wine", ["white"]),
          product("8003", shopAId, "Vineyard Two", "Wine", ["cellar"]),
          product("8004", shopAId, "Orchard", "Cider", []),
          product("8005", shopAId, "Vineyard Two", "Fortified", []),
          // No longer in Shopify.
          {
            ...product("8006", shopAId, "Closed Winery", "Mead", ["cellar"]),
            existenceState: "ABSENT" as const,
            existenceKind: "ABSENT_CONFIRMED_QUERY" as const,
            deletedAt: NOW,
            deletionSource: "CONFIRMED_QUERY" as const,
          },
          // The other shop buys from a vendor of the same name.
          product("8101", shopBId, "Vineyard One", "Whisky", ["cellar"]),
        ],
      });
      const variantOf = (
        variantId: string,
        shopId: string,
        productId: string,
      ) => ({
        ...completeVariantData({
          id: `sel-${variantId.split("/").pop()}`,
          shopId,
          productId,
        }),
        shopifyGid: variantId,
      });
      await prisma.shopifyVariantFact.createMany({
        data: [
          variantOf(RED, shopAId, "8001"),
          variantOf(WHITE, shopAId, "8002"),
          variantOf(ROSE, shopAId, "8003"),
          variantOf(CIDER, shopAId, "8004"),
          variantOf(PORT, shopAId, "8005"),
          variantOf(GIN, shopAId, "8006"),
          variantOf(OTHER_SHOPS, shopBId, "8101"),
        ],
      });
      const member = (
        shopId: string,
        productId: string,
        shopifyCollectionGid: string,
        collectionTitleSnapshot: string,
      ) => ({
        shopId,
        shopifyProductGid: productGid(Number(productId)),
        shopifyCollectionGid,
        collectionTitleSnapshot,
      });
      await prisma.shopifyProductCollectionMembership.createMany({
        data: [
          member(shopAId, "8001", SUMMER, "Summer wines"),
          member(shopAId, "8003", SUMMER, "Summer wines"),
          member(shopAId, "8006", SUMMER, "Summer wines"),
          member(shopBId, "8101", OTHER_SHOPS_COLLECTION, "Whisky shelf"),
        ],
      });
    });

    afterAll(async () => {
      const products = [8001, 8002, 8003, 8004, 8005, 8006, 8101].map(
        productGid,
      );
      await prisma.shopifyProductCollectionMembership.deleteMany({
        where: { shopifyProductGid: { in: products } },
      });
      await prisma.shopifyVariantFact.deleteMany({
        where: { shopifyProductGid: { in: products } },
      });
      await prisma.shopifyProductFact.deleteMany({
        where: { shopifyGid: { in: products } },
      });
    });

    it("starts with the vendor's items that are stocked at the location, read from Shopify", async () => {
      const created = await selected("VENDOR", "Vineyard One");

      expect(created).toMatchObject({
        ok: true,
        lineCount: 2,
        expectedSource: "LIVE",
        skippedUnsynced: 0,
        skippedUnlinked: 0,
      });
      expect(await sheet(created)).toEqual([
        [RED, 10],
        [WHITE, 20],
      ]);
      if (!created.ok) throw new Error(created.error);
      expect(
        await prisma.stocktake.findUniqueOrThrow({
          where: { id: created.stocktakeId },
        }),
      ).toMatchObject({
        name: "Count of vendor Vineyard One 2026-11-12",
        // A partial count: items not on its sheet are left as they are.
        scope: "PARTIAL",
        quantityBasis: "ON_HAND",
        expectedSource: "LIVE",
        startedByUserId: "42",
      });
    });

    it("keeps the name the staff member typed", async () => {
      const created = await start(dbA, {
        shop: SHOP_A,
        locationId: CELLAR,
        name: "Vineyard One, aisle 3",
        scope: "PARTIAL",
        selection: { kind: "VENDOR", value: "Vineyard One" },
        actor: STAFF,
      });
      if (!created.ok) throw new Error(created.error);

      expect(
        (
          await prisma.stocktake.findUniqueOrThrow({
            where: { id: created.stocktakeId },
          })
        ).name,
      ).toBe("Vineyard One, aisle 3");
    });

    it("starts with the items of a product type, and reports the ones Shopify gave no quantity for", async () => {
      // Red, white and rosé are wine; Shopify no longer stocks the rosé in the cellar.
      const created = await selected("PRODUCT_TYPE", "Wine");

      expect(created).toMatchObject({ lineCount: 2, skippedUnsynced: 1 });
      expect(await sheet(created)).toEqual([
        [RED, 10],
        [WHITE, 20],
      ]);
    });

    it("starts with the items that carry a tag, written as in Shopify", async () => {
      stockedInShopify.add(103);

      expect(await sheet(await selected("TAG", "cellar"))).toEqual([
        [RED, 10],
        [ROSE, 5],
      ]);
      expect(await selected("TAG", "Cellar")).toEqual({
        ok: false,
        error:
          "No product in the synced catalog has the tag Cellar. Type the tag exactly as it is written in Shopify, capitals included. Choose Sync catalog on the Home page if it was added in Shopify recently, then start the count again.",
      });
    });

    it("cuts a long name at a whole character when it names the count", async () => {
      // Cut one unit later, the name would end in half the emoji and the database would refuse it.
      const created = await selected("TAG", LONG_TAG);

      if (!created.ok) throw new Error(created.error);
      expect(
        (
          await prisma.stocktake.findUniqueOrThrow({
            where: { id: created.stocktakeId },
          })
        ).name,
      ).toBe(`Count of tag ${"x".repeat(94)}… 2026-11-12`);
    });

    it("starts with the items of a collection and names the count after it", async () => {
      const created = await selected("COLLECTION", SUMMER);

      expect(await sheet(created)).toEqual([[RED, 10]]);
      if (!created.ok) throw new Error(created.error);
      expect(
        (
          await prisma.stocktake.findUniqueOrThrow({
            where: { id: created.stocktakeId },
          })
        ).name,
      ).toBe("Count of collection Summer wines 2026-11-12");
    });

    it("counts the items where they are stocked, and says so where none is", async () => {
      // Port is the only fortified wine and is stocked at the shopfront only.
      expect(await selected("PRODUCT_TYPE", "Fortified")).toEqual({
        ok: false,
        error:
          "No tracked item of the product type Fortified is stocked at this location in Shopify, so there is nothing to count.",
      });
      expect(
        await sheet(await selected("PRODUCT_TYPE", "Fortified", SHOPFRONT)),
      ).toEqual([[PORT, 7]]);
      // Cider is not tracked for inventory.
      expect(await selected("VENDOR", "Orchard")).toMatchObject({
        ok: false,
        error: expect.stringContaining(
          "No tracked item of the vendor Orchard is stocked at this location",
        ),
      });
      expect(await prisma.stocktake.count()).toBe(1);
    });

    it("starts nothing for a vendor no product has, or whose products are gone from Shopify", async () => {
      for (const vendor of ["Nobody", "Closed Winery", "vineyard one"]) {
        expect(await selected("VENDOR", vendor), vendor).toEqual({
          ok: false,
          error: `No product in the synced catalog has the vendor ${vendor}. Choose Sync catalog on the Home page if it was added in Shopify recently, then start the count again.`,
        });
      }
      expect(await prisma.stocktake.count()).toBe(0);
    });

    it("is a partial count: asking for it as a full count is refused", async () => {
      expect(
        await start(dbA, {
          shop: SHOP_A,
          locationId: CELLAR,
          name: null,
          scope: "FULL",
          selection: { kind: "VENDOR", value: "Vineyard One" },
          actor: STAFF,
        }),
      ).toEqual({
        ok: false,
        error:
          "A count of one vendor, product type, collection or tag is a partial count.",
      });
      expect(await prisma.stocktake.count()).toBe(0);
    });

    it("never puts another shop's items on the sheet, and never counts by another shop's collection", async () => {
      // Both shops have a vendor called Vineyard One.
      expect(await sheet(await selected("VENDOR", "Vineyard One"))).toEqual([
        [RED, 10],
        [WHITE, 20],
      ]);
      expect(
        await sheet(
          await selected("VENDOR", "Vineyard One", OTHER_SHOPS_LOCATION, dbB),
        ),
      ).toEqual([[OTHER_SHOPS, 50]]);
      expect(await selected("COLLECTION", OTHER_SHOPS_COLLECTION)).toEqual({
        ok: false,
        error: `No product in the synced catalog has the collection ${OTHER_SHOPS_COLLECTION}. Choose Sync catalog on the Home page if it was added in Shopify recently, then start the count again.`,
      });
      expect(
        await selected("COLLECTION", SUMMER, OTHER_SHOPS_LOCATION, dbB),
      ).toMatchObject({ ok: false });
    });

    it("offers the shop's own vendors, product types and collections of products still in Shopify", async () => {
      expect(await listCountSelectionChoices(dbA)).toEqual({
        vendors: ["Orchard", "Vineyard One", "Vineyard Two"],
        productTypes: ["Cider", "Fortified", "Wine"],
        collections: [{ id: SUMMER, title: "Summer wines" }],
        truncated: false,
      });
      expect(await listCountSelectionChoices(dbB)).toEqual({
        vendors: ["Vineyard One"],
        productTypes: ["Whisky"],
        collections: [{ id: OTHER_SHOPS_COLLECTION, title: "Whisky shelf" }],
        truncated: false,
      });
    });
  });

  describe("expected quantities", () => {
    const unreadable: ReadLevelQuantities = async () => {
      throw new Error("Throttled");
    };

    /** A full count of the cellar started without a live read, as a location too large to read is. */
    async function startFromSync() {
      const created = await createStocktake(
        dbA,
        null,
        { shop: SHOP_A, locationId: CELLAR, name: "Cellar", actor: STAFF },
        fixedClock,
      );
      if (!created.ok) throw new Error(created.error);
      expect(created.expectedSource).toBe("SYNC");
      return created.stocktakeId;
    }

    // Issue #119: one red was sold a moment ago. Shopify has 9; the sync still says 10.
    it("starts from Shopify's quantity when the synced quantity is behind, so Shopify ends at what was counted", async () => {
      shopify.setLevel(101, 9, 11);
      const { id, lineFor } = await startCount();
      expect((await lineOf(id, RED)).expectedQty).toBe(9);

      await count(lineFor(RED), 10);
      await count(lineFor(WHITE), 20);
      expect(await complete(id)).toEqual({ ok: true, alreadyCompleted: false });

      expect(shopify.level(101)).toBe(10);
      const [operation] = await operations(id);
      expect(operation.lines.map((l) => [l.inventoryItemGid, l.delta])).toEqual(
        [[item(101), 1]],
      );
    });

    it("does not start a count when Shopify cannot be read", async () => {
      expect(
        await start(
          dbA,
          { shop: SHOP_A, locationId: CELLAR, name: null },
          { readQuantities: unreadable },
        ),
      ).toEqual({
        ok: false,
        error:
          "Shopify's current quantities could not be read, so the count was not started. Try again in a moment.",
      });
      expect(await prisma.stocktake.count()).toBe(0);
    });

    it("reads a scanned or added item's quantity from Shopify, not from the sync", async () => {
      const id = await startPartialCount();
      await setSynced(101, { onHand: 10 });
      shopify.setLevel(101, 9, 11);
      shopify.setLevel(102, 18, 11);

      await scan(dbA, { stocktakeId: id, code: "1111" }, fixedClock);
      await addItems(dbA, { stocktakeId: id, codesText: "WHT-750" });

      expect(await lineOf(id, RED)).toMatchObject({
        expectedQty: 9,
        expectedReadAt: NOW,
      });
      expect((await lineOf(id, WHITE)).expectedQty).toBe(18);
      expect((await lineOf(id, WHITE)).expectedReadAt).not.toBeNull();
    });

    it("adds nothing to the sheet when Shopify cannot be read", async () => {
      const id = await startPartialCount();
      const error =
        "Shopify's current quantities could not be read. Nothing was changed. Try again in a moment.";

      expect(
        await recordStocktakeScan(
          dbA,
          null,
          { stocktakeId: id, code: "1111" },
          { readQuantities: unreadable },
        ),
      ).toEqual({ ok: false, error });
      expect(
        await addStocktakeItems(
          dbA,
          null,
          { stocktakeId: id, codesText: "1111" },
          { readQuantities: unreadable },
        ),
      ).toEqual({ ok: false, error, details: [] });
      expect(await prisma.stocktakeLineItem.count()).toBe(0);
    });

    it("keeps synced quantities unread until each item is counted, then measures from Shopify", async () => {
      const id = await startFromSync();
      expect(await lineOf(id, RED)).toMatchObject({
        expectedQty: 10,
        expectedReadAt: null,
      });
      // The sync is one red and two whites behind Shopify.
      shopify.setLevel(101, 9, 11);
      shopify.setLevel(102, 18, 11);

      await saveCount(
        dbA,
        { lineId: (await lineOf(id, RED)).id, countedQty: 10 },
        fixedClock,
      );
      await scan(dbA, { stocktakeId: id, code: "2222", quantity: 18 });

      expect(await lineOf(id, RED)).toMatchObject({
        expectedQty: 9,
        expectedReadAt: NOW,
        countedQty: 10,
      });
      expect(await lineOf(id, WHITE)).toMatchObject({
        expectedQty: 18,
        countedQty: 18,
      });
      expect(await complete(id)).toEqual({ ok: true, alreadyCompleted: false });
      expect([shopify.level(101), shopify.level(102)]).toEqual([10, 18]);
    });

    it("reads an item once: a later count does not move its expected quantity", async () => {
      const id = await startFromSync();
      const red = (await lineOf(id, RED)).id;
      shopify.setLevel(101, 9, 11);
      await count(red, 10);
      // Two reds are sold after the item was counted.
      shopify.setLevel(101, 7, 11);

      let reads = 0;
      const counting: ReadLevelQuantities = (locationId, ids) => {
        reads += 1;
        return readQuantities(locationId, ids);
      };
      await saveCount(
        dbA,
        { lineId: red, countedQty: 11 },
        { readQuantities: counting },
      );
      await scan(
        dbA,
        { stocktakeId: id, code: "1111" },
        { readQuantities: counting },
      );

      expect(reads).toBe(0);
      expect(await lineOf(id, RED)).toMatchObject({
        expectedQty: 9,
        countedQty: 12,
      });
      expect(await complete(id, { acceptUncounted: true })).toMatchObject({
        blocker: "MOVEMENT",
      });
      expect((await lineOf(id, RED)).movementDetectedQty).toBe(7);
    });

    it("saves a count while Shopify cannot be read, and reads the item when the count is completed", async () => {
      const id = await startFromSync();
      const red = (await lineOf(id, RED)).id;
      shopify.setLevel(101, 9, 11);

      expect(
        await saveStocktakeCount(
          dbA,
          null,
          { lineId: red, countedQty: 10 },
          { readQuantities: unreadable },
        ),
      ).toEqual({ ok: true });
      expect(await lineOf(id, RED)).toMatchObject({
        expectedQty: 10,
        expectedReadAt: null,
        countedQty: 10,
      });

      expect(await complete(id, { acceptUncounted: true })).toEqual({
        ok: true,
        alreadyCompleted: false,
      });
      expect((await lineOf(id, RED)).expectedQty).toBe(9);
      expect(shopify.level(101)).toBe(10);
    });

    it("takes items marked as zero to zero from Shopify's quantity, not the synced one", async () => {
      const id = await startFromSync();
      shopify.setLevel(101, 9, 11);
      shopify.setLevel(102, 23, 11);
      await zeroFillUncounted(dbA, { stocktakeId: id });

      expect(await complete(id)).toEqual({ ok: true, alreadyCompleted: false });

      expect([shopify.level(101), shopify.level(102)]).toEqual([0, 0]);
      const [operation] = await operations(id);
      expect(operation.lines.map((l) => l.delta).sort()).toEqual([-23, -9]);
    });

    it("does not keep asking for an item Shopify no longer stocks at the location", async () => {
      const id = await startFromSync();
      stockedInShopify.delete(101);
      await saveCount(dbA, {
        lineId: (await lineOf(id, RED)).id,
        countedQty: 10,
      });
      expect((await lineOf(id, RED)).expectedReadAt).toBeNull();

      expect(await complete(id, { acceptUncounted: true })).toEqual({
        ok: true,
        alreadyCompleted: false,
      });
      expect(await lineOf(id, RED)).toMatchObject({ expectedQty: 10 });
      expect((await lineOf(id, RED)).expectedReadAt).not.toBeNull();
      expect(shopify.requests).toHaveLength(0);
    });

    it("sends nothing while unread quantities cannot be read from Shopify", async () => {
      const id = await startFromSync();
      await zeroFillUncounted(dbA, { stocktakeId: id });

      const error =
        "Shopify's current quantities could not be read, so the count was not completed. Nothing was sent to Shopify. Try again in a moment.";
      expect(await complete(id, { readQuantities: unreadable })).toEqual({
        ok: false,
        error,
        problems: [],
        blocker: null,
      });
      // With no way to read Shopify at all, synced quantities are not trusted either.
      expect(
        await completeStocktake(dbA, null, STAFF, id, {
          sendBatch: shopify.send,
          isCapabilityEnabled: () => true,
        }),
      ).toMatchObject({ ok: false, error });

      expect(shopify.requests).toHaveLength(0);
      expect(await status(id)).toBe("IN_PROGRESS");
    });

    it("stops a count whose quantities were read when Shopify cannot be read at completion", async () => {
      const { id, lineFor } = await startCount();
      await count(lineFor(RED), 7);
      await count(lineFor(WHITE), 20);

      expect(await complete(id, { readQuantities: unreadable })).toMatchObject({
        ok: false,
        error: expect.stringContaining("could not be read"),
      });
      expect(shopify.requests).toHaveLength(0);
      expect(await complete(id)).toEqual({ ok: true, alreadyCompleted: false });
      expect(shopify.level(101)).toBe(7);
    });
  });

  describe("counting", () => {
    it("saves a count with who counted and when, and clears it again", async () => {
      const { id, lineFor } = await startCount();

      expect(
        await saveCount(
          dbA,
          {
            lineId: lineFor(RED),
            countedQty: 7,
            stocktakeId: id,
            actor: COUNTER,
          },
          fixedClock,
        ),
      ).toEqual({ ok: true });
      expect(await lineOf(id, RED)).toMatchObject({
        countedQty: 7,
        countSource: "MANUAL",
        countedAt: NOW,
        countedByUserId: "77",
      });

      await count(lineFor(RED), null);
      expect(await lineOf(id, RED)).toMatchObject({
        countedQty: null,
        countSource: null,
        countedAt: null,
        countedByUserId: null,
      });
    });

    it.each([-1, 1.5, MAX_COUNTED_QUANTITY + 1, Number.NaN])(
      "does not save %s as a count",
      async (countedQty) => {
        const { id, lineFor } = await startCount();

        const result = await saveCount(dbA, {
          lineId: lineFor(RED),
          countedQty,
        });

        expect(result).toEqual({
          ok: false,
          error:
            "Enter the counted quantity as a whole number from 0 to 1,000,000.",
        });
        expect((await lineOf(id, RED)).countedQty).toBeNull();
      },
    );

    it("does not save a count through another stocktake's page", async () => {
      const first = await startCount();
      const second = await startCount();

      expect(
        await saveCount(dbA, {
          lineId: first.lineFor(RED),
          countedQty: 3,
          stocktakeId: second.id,
        }),
      ).toEqual({ ok: false, error: "Stocktake line not found" });
      expect((await lineOf(first.id, RED)).countedQty).toBeNull();
    });

    it("adds each scan to the item's count, by barcode, SKU or variant ID", async () => {
      const { id, lineFor } = await startCount();

      expect(
        await scan(
          dbA,
          { stocktakeId: id, code: " 1111 ", actor: COUNTER },
          fixedClock,
        ),
      ).toEqual({
        ok: true,
        lineId: lineFor(RED),
        title: "Red wine",
        countedQty: 1,
        added: false,
        recounted: false,
      });
      await scan(dbA, {
        stocktakeId: id,
        code: "RED-750",
        quantity: 5,
      });
      const third = await scan(dbA, {
        stocktakeId: id,
        code: RED,
      });

      expect(third).toMatchObject({ ok: true, countedQty: 7 });
      expect(await lineOf(id, RED)).toMatchObject({
        countedQty: 7,
        countSource: "SCAN",
      });
      expect((await lineOf(id, WHITE)).countedQty).toBeNull();
    });

    it("puts a scanned item on a partial count with its on-hand quantity", async () => {
      const id = await startPartialCount();

      const scanned = await scan(
        dbA,
        { stocktakeId: id, code: "2222", quantity: 3, actor: COUNTER },
        fixedClock,
      );

      expect(scanned).toMatchObject({
        ok: true,
        title: "White wine",
        countedQty: 3,
        added: true,
      });
      expect(await prisma.stocktakeLineItem.findMany()).toEqual([
        expect.objectContaining({
          stocktakeId: id,
          shopifyVariantId: WHITE,
          expectedQty: 20,
          countedQty: 3,
          countSource: "SCAN",
          countedAt: NOW,
          countedByUserId: "77",
        }),
      ]);
    });

    it("keeps one line and every unit when the same item is scanned at once", async () => {
      const id = await startPartialCount();

      const scans = await Promise.all(
        Array.from({ length: 6 }, () =>
          scan(dbA, { stocktakeId: id, code: "1111" }),
        ),
      );

      expect(scans.every((scan) => scan.ok)).toBe(true);
      const lines = await prisma.stocktakeLineItem.findMany();
      expect(lines).toHaveLength(1);
      expect(lines[0].countedQty).toBe(6);
    });

    it.each([
      ["0000", "No item in this shop's catalog has the barcode or SKU 0000."],
      [
        "8888",
        "8888 matches 2 items (Twin A, Twin B). Use a barcode or SKU that only one item has.",
      ],
      [
        "GIN-700",
        "Shopify inventory is not linked yet for Unlinked gin. Choose Sync catalog on the Home page.",
      ],
      [
        "CID-330",
        "Cider is not tracked for inventory in Shopify, so it cannot be counted.",
      ],
      [
        "PRT-500",
        "Port is not stocked at this location in Shopify. Stock it at the location in Shopify first.",
      ],
      [
        "ROS-750",
        "Rosé is not stocked at this location in Shopify. Stock it at the location in Shopify first.",
      ],
      ["", "Scan or type a barcode or SKU."],
      ["x".repeat(192), "Scan or type a barcode or SKU."],
    ])("does not count a scan of %s", async (code, error) => {
      const { id } = await startCount();

      expect(await scan(dbA, { stocktakeId: id, code })).toEqual({
        ok: false,
        error,
      });
      expect(await prisma.stocktakeLineItem.count()).toBe(2);
      expect(
        await prisma.stocktakeLineItem.count({
          where: { countedQty: { not: null } },
        }),
      ).toBe(0);
    });

    it.each([0, -2, 1.5, MAX_COUNTED_QUANTITY + 1])(
      "does not count a scan of %s units",
      async (quantity) => {
        const { id } = await startCount();

        const scanned = await scan(dbA, {
          stocktakeId: id,
          code: "1111",
          quantity,
        });

        expect(scanned).toEqual({
          ok: false,
          error:
            "Enter the scanned quantity as a whole number from 1 to 1,000,000.",
        });
        expect((await lineOf(id, RED)).countedQty).toBeNull();
      },
    );

    it("does not let scans take a count above the limit", async () => {
      const { id, lineFor } = await startCount();
      await count(lineFor(RED), MAX_COUNTED_QUANTITY);

      expect(await scan(dbA, { stocktakeId: id, code: "1111" })).toEqual({
        ok: false,
        error: "Red wine would be counted above 1,000,000. Check its count.",
      });
      expect((await lineOf(id, RED)).countedQty).toBe(MAX_COUNTED_QUANTITY);
    });

    it("adds a pasted list of items once each, uncounted, with their on-hand quantities", async () => {
      const id = await startPartialCount();
      stockedInShopify.add(103);

      expect(
        await addItems(dbA, {
          stocktakeId: id,
          codesText: "RED-750\n\n  3333  \r\n1111\n",
        }),
      ).toEqual({ ok: true, added: 2, alreadyOnCount: 0 });
      expect(
        await addItems(dbA, {
          stocktakeId: id,
          codesText: `WHT-750\n${RED}`,
        }),
      ).toEqual({ ok: true, added: 1, alreadyOnCount: 1 });

      const lines = await prisma.stocktakeLineItem.findMany({
        orderBy: { shopifyVariantId: "asc" },
      });
      expect(
        lines.map((l) => [l.shopifyVariantId, l.expectedQty, l.countedQty]),
      ).toEqual([
        [RED, 10, null],
        [WHITE, 20, null],
        [ROSE, 5, null],
      ]);
    });

    it("adds nothing from a list with a line it cannot use, and names each one", async () => {
      const id = await startPartialCount();

      const result = await addItems(dbA, {
        stocktakeId: id,
        codesText: ["RED-750", "0000", "8888", "PRT-500", "GIN-700"].join("\n"),
      });

      expect(result).toEqual({
        ok: false,
        error: "Some lines could not be added. Nothing was added to the count.",
        details: [
          "Line 2: no item has the barcode or SKU 0000.",
          "Line 3: 8888 matches 2 items (Twin A, Twin B). Use a barcode or SKU that only one item has.",
          "Line 4: Port is not stocked at this location in Shopify. Stock it at the location in Shopify first.",
          "Line 5: Shopify inventory is not linked yet for Unlinked gin. Choose Sync catalog on the Home page.",
        ],
      });
      expect(await prisma.stocktakeLineItem.count()).toBe(0);
    });

    it("bounds a pasted list", async () => {
      const id = await startPartialCount();

      expect(
        await addItems(dbA, { stocktakeId: id, codesText: " \n " }),
      ).toMatchObject({
        ok: false,
        error: "Enter at least one barcode or SKU.",
      });
      expect(
        await addItems(dbA, {
          stocktakeId: id,
          codesText: Array.from(
            { length: MAX_ADDED_ITEMS + 1 },
            () => "RED-750",
          ).join("\n"),
        }),
      ).toMatchObject({
        ok: false,
        error: "Add at most 500 items at a time. This list has 501.",
      });
      expect(
        await addItems(dbA, { stocktakeId: id, codesText: 12 }),
      ).toMatchObject({ ok: false });
      expect(await prisma.stocktakeLineItem.count()).toBe(0);
    });

    it("marks uncounted items as zero and takes only those zeros back", async () => {
      const { id, lineFor } = await startCount();
      await count(lineFor(RED), 0);

      expect(
        await zeroFillUncounted(
          dbA,
          { stocktakeId: id, actor: COUNTER },
          fixedClock,
        ),
      ).toEqual({ ok: true, lines: 1 });
      expect(await lineOf(id, WHITE)).toMatchObject({
        countedQty: 0,
        countSource: "ZERO_FILL",
        countedAt: NOW,
        countedByUserId: "77",
      });
      expect(await lineOf(id, RED)).toMatchObject({
        countedQty: 0,
        countSource: "MANUAL",
      });

      expect(await clearZeroFill(dbA, { stocktakeId: id })).toEqual({
        ok: true,
        lines: 1,
      });
      expect(await lineOf(id, WHITE)).toMatchObject({
        countedQty: null,
        countSource: null,
        countedAt: null,
        countedByUserId: null,
      });
      expect((await lineOf(id, RED)).countedQty).toBe(0);
    });

    it("keeps a zero-filled item that was then found and counted", async () => {
      const { id, lineFor } = await startCount();
      await zeroFillUncounted(dbA, { stocktakeId: id });
      await count(lineFor(WHITE), 19);

      expect(await clearZeroFill(dbA, { stocktakeId: id })).toEqual({
        ok: true,
        lines: 1,
      });
      expect((await lineOf(id, WHITE)).countedQty).toBe(19);
      expect((await lineOf(id, RED)).countedQty).toBeNull();
    });
  });

  describe("completing a count", () => {
    it("applies each variance once, closes the count and records who did it", async () => {
      const { id, lineFor } = await startCount();
      await count(lineFor(RED), 7);
      await count(lineFor(WHITE), 20);

      const result = await complete(id, fixedClock);

      expect(result).toEqual({ ok: true, alreadyCompleted: false });
      expect(shopify.level(101)).toBe(7);
      expect(shopify.level(102)).toBe(20);
      expect(
        await prisma.stocktake.findUniqueOrThrow({ where: { id } }),
      ).toMatchObject({
        status: "COMPLETED",
        completedAt: NOW,
        completedByUserId: "42",
      });

      const [operation, ...rest] = await operations(id);
      expect(rest).toEqual([]);
      expect(operation).toMatchObject({
        kind: "STOCKTAKE",
        status: "APPLIED",
        reason: "cycle_count_available",
        quantityName: "available",
        actorShopifyUserId: "42",
        actorChannel: "ADMIN",
        idempotencyKey: `Stocktake:${id}:1`,
        referenceDocumentUri: `gid://propo/Stocktake/${id}`,
      });
      expect(
        operation.lines.map((l) => [
          l.inventoryItemGid,
          l.variantGid,
          l.locationGid,
          l.delta,
          l.status,
        ]),
      ).toEqual([[item(101), RED, CELLAR, -3, "APPLIED"]]);
    });

    it("does not complete while items have no count, unless they are left unchanged on purpose", async () => {
      const { id, lineFor } = await startCount();
      await count(lineFor(RED), 7);

      expect(await complete(id)).toEqual({
        ok: false,
        error:
          "1 item on this count has no count. Count it, mark it as zero, or complete the count leaving it unchanged.",
        problems: [],
        blocker: "UNCOUNTED",
      });
      expect(shopify.requests).toHaveLength(0);
      expect(await prisma.inventoryOperation.count()).toBe(0);
      expect(await status(id)).toBe("IN_PROGRESS");

      expect(await complete(id, { acceptUncounted: true })).toEqual({
        ok: true,
        alreadyCompleted: false,
      });
      expect({ red: shopify.level(101), white: shopify.level(102) }).toEqual({
        red: 7,
        white: 20,
      });
    });

    it("takes zero-filled items out of stock", async () => {
      const { id, lineFor } = await startCount();
      await count(lineFor(RED), 10);
      await zeroFillUncounted(dbA, { stocktakeId: id });

      expect(await complete(id)).toEqual({ ok: true, alreadyCompleted: false });

      expect({ red: shopify.level(101), white: shopify.level(102) }).toEqual({
        red: 10,
        white: 0,
      });
    });

    it("stops for review when stock moved during the count, and sends nothing", async () => {
      const { id, lineFor } = await startCount();
      await count(lineFor(RED), 12);
      await count(lineFor(WHITE), 20);
      // Four bottles of red were fulfilled while the count was open.
      shopify.setLevel(101, 6, 11);

      const result = await complete(id);

      expect(result).toEqual({
        ok: false,
        error:
          "Stock moved in Shopify for 1 item while this count was open. Review it, then complete the count again. Nothing was sent to Shopify.",
        problems: [],
        blocker: "MOVEMENT",
      });
      expect(shopify.requests).toHaveLength(0);
      expect(await prisma.inventoryOperation.count()).toBe(0);
      expect(await status(id)).toBe("IN_PROGRESS");
      expect(await lineOf(id, RED)).toMatchObject({
        movementDetectedQty: 6,
        movementBaselineQty: null,
        movementReviewedAt: null,
      });
      expect((await lineOf(id, WHITE)).movementDetectedQty).toBeNull();

      // Pressing complete again changes nothing until the line is reviewed.
      expect(await complete(id)).toMatchObject({ blocker: "MOVEMENT" });
      expect(shopify.requests).toHaveLength(0);
    });

    it("measures from the starting quantity when the item was counted before the stock moved", async () => {
      const { id, lineFor } = await startCount();
      await count(lineFor(RED), 12);
      await count(lineFor(WHITE), 20);
      shopify.setLevel(101, 6, 11);
      await complete(id);

      expect(
        await resolveStocktakeMovement(
          dbA,
          {
            stocktakeId: id,
            lineIds: [lineFor(RED)],
            resolution: "COUNTED_BEFORE",
          },
          fixedClock,
        ),
      ).toEqual({ ok: true, resolved: 1, remaining: 0 });
      expect(await lineOf(id, RED)).toMatchObject({
        movementDetectedQty: 6,
        movementBaselineQty: null,
        movementReviewedAt: NOW,
      });

      expect(await complete(id)).toEqual({ ok: true, alreadyCompleted: false });
      // 12 counted against 10 expected is two extra; the four sold stay sold.
      expect(shopify.level(101)).toBe(8);
    });

    it("measures from the moved quantity when the item was counted after the stock moved", async () => {
      const { id, lineFor } = await startCount();
      await count(lineFor(RED), 12);
      await count(lineFor(WHITE), 20);
      shopify.setLevel(101, 6, 11);
      await complete(id);

      expect(
        await resolveStocktakeMovement(dbA, {
          stocktakeId: id,
          lineIds: null,
          resolution: "COUNTED_AFTER",
        }),
      ).toEqual({ ok: true, resolved: 1, remaining: 0 });
      expect(await lineOf(id, RED)).toMatchObject({
        movementDetectedQty: 6,
        movementBaselineQty: 6,
      });

      expect(await complete(id)).toEqual({ ok: true, alreadyCompleted: false });
      // The shelf held 12 when Shopify said 6.
      expect(shopify.level(101)).toBe(12);
      const [operation] = await operations(id);
      expect(operation.lines.map((l) => l.delta)).toEqual([6]);
    });

    it("finds movement on an item whose count matched", async () => {
      const { id, lineFor } = await startCount();
      await count(lineFor(RED), 10);
      await count(lineFor(WHITE), 20);
      // A delivery of five whites was received; the sync has not caught up.
      shopify.setLevel(102, 25, 11);

      expect(await complete(id)).toMatchObject({ blocker: "MOVEMENT" });
      expect(await lineOf(id, WHITE)).toMatchObject({
        movementDetectedQty: 25,
      });

      await resolveStocktakeMovement(dbA, {
        stocktakeId: id,
        lineIds: null,
        resolution: "COUNTED_AFTER",
      });
      expect(await complete(id)).toEqual({ ok: true, alreadyCompleted: false });
      // Counted 20 after the delivery took Shopify to 25: five are missing.
      expect(shopify.level(102)).toBe(20);
    });

    it("asks again when a reviewed line is recounted to a different quantity, not when the same count is saved", async () => {
      const { id, lineFor } = await startCount();
      await count(lineFor(RED), 12);
      await count(lineFor(WHITE), 20);
      shopify.setLevel(101, 6, 11);
      await complete(id);
      await resolveStocktakeMovement(dbA, {
        stocktakeId: id,
        lineIds: null,
        resolution: "COUNTED_AFTER",
      });

      await count(lineFor(RED), 12);
      expect(await lineOf(id, RED)).toMatchObject({ movementBaselineQty: 6 });

      await count(lineFor(RED), 11);
      expect(await lineOf(id, RED)).toMatchObject({
        movementDetectedQty: null,
        movementBaselineQty: null,
        movementReviewedAt: null,
      });
      expect(await complete(id)).toMatchObject({ blocker: "MOVEMENT" });
      expect(shopify.requests).toHaveLength(0);
    });

    it("drops the flag when Shopify's quantity is back where the count started", async () => {
      const { id, lineFor } = await startCount();
      await count(lineFor(RED), 12);
      await count(lineFor(WHITE), 20);
      shopify.setLevel(101, 6, 11);
      await complete(id);
      // The fulfilment was cancelled and the bottles restocked.
      shopify.setLevel(101, 10, 11);

      expect(await complete(id)).toEqual({ ok: true, alreadyCompleted: false });
      expect(shopify.level(101)).toBe(12);
      expect((await lineOf(id, RED)).movementDetectedQty).toBeNull();
    });

    it("does not read an item Shopify no longer stocks as movement", async () => {
      const { id, lineFor } = await startCount();
      await count(lineFor(RED), 7);
      await count(lineFor(WHITE), 20);
      stockedInShopify.delete(101);

      expect(await complete(id)).toMatchObject({ ok: false, blocker: null });
      expect((await lineOf(id, RED)).movementDetectedQty).toBeNull();
    });

    it("reviews only lines that wait for review, and only with a known answer", async () => {
      const { id, lineFor } = await startCount();
      await count(lineFor(RED), 12);
      await count(lineFor(WHITE), 20);
      shopify.setLevel(101, 6, 11);
      await complete(id);

      expect(
        await resolveStocktakeMovement(dbA, {
          stocktakeId: id,
          lineIds: null,
          resolution: "IGNORE",
        }),
      ).toEqual({
        ok: false,
        error:
          "Choose whether the item was counted before or after the stock moved.",
      });
      expect(
        await resolveStocktakeMovement(dbA, {
          stocktakeId: id,
          lineIds: [],
          resolution: "COUNTED_AFTER",
        }),
      ).toEqual({ ok: false, error: "Choose the lines to review." });
      expect(
        await resolveStocktakeMovement(dbA, {
          stocktakeId: id,
          lineIds: [lineFor(WHITE)],
          resolution: "COUNTED_AFTER",
        }),
      ).toEqual({ ok: true, resolved: 0, remaining: 1 });
      expect(
        await resolveStocktakeMovement(dbB, {
          stocktakeId: id,
          lineIds: null,
          resolution: "COUNTED_AFTER",
        }),
      ).toEqual({ ok: false, error: "Stocktake not found" });

      expect(await lineOf(id, WHITE)).toMatchObject({
        movementBaselineQty: null,
        movementReviewedAt: null,
      });
      expect(await lineOf(id, RED)).toMatchObject({
        movementBaselineQty: null,
        movementReviewedAt: null,
      });
    });

    it("sends nothing when a completed count is completed again", async () => {
      const { id, lineFor } = await startCount();
      await count(lineFor(RED), 7);
      await count(lineFor(WHITE), 20);
      await complete(id);
      const sent = shopify.requests.length;

      const again = await complete(id);

      expect(again).toEqual({ ok: true, alreadyCompleted: true });
      expect(shopify.requests).toHaveLength(sent);
      expect(shopify.level(101)).toBe(7);
      expect(await operations(id)).toHaveLength(1);
    });

    it("applies the variance once when complete is pressed twice at the same time", async () => {
      const { id, lineFor } = await startCount();
      await count(lineFor(RED), 7);
      await count(lineFor(WHITE), 20);

      const results = await Promise.all([complete(id), complete(id)]);

      expect(results.some((r) => r.ok)).toBe(true);
      expect(shopify.requests).toHaveLength(1);
      expect(shopify.level(101)).toBe(7);
      expect(await status(id)).toBe("COMPLETED");
      expect(await operations(id)).toHaveLength(1);
      expect(await complete(id)).toEqual({ ok: true, alreadyCompleted: true });
    });

    it("tells a second press that the first is still sending, not that the count stays open", async () => {
      const { id, lineFor } = await startCount();
      await count(lineFor(RED), 7);
      await count(lineFor(WHITE), 20);
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      let reached!: () => void;
      const sending = new Promise<void>((resolve) => (reached = resolve));

      const first = complete(id, {
        sendBatch: async (request) => {
          reached();
          await held;
          return shopify.send(request);
        },
      });
      await sending;
      const second = await complete(id);
      release();

      expect(second).toEqual({
        ok: false,
        error:
          "These changes are being sent to Shopify right now, possibly by another request. Changes Shopify has confirmed are not sent twice. Reload the page in a moment to see the result, and try again if anything is left.",
        problems: [],
        blocker: null,
      });
      expect(await first).toEqual({ ok: true, alreadyCompleted: false });
      expect(shopify.requests).toHaveLength(1);
      expect(await status(id)).toBe("COMPLETED");
    });

    it("stays open after a partial failure and the retry sends only the refused line", async () => {
      const { id, lineFor } = await startCount();
      await count(lineFor(RED), 7);
      await count(lineFor(WHITE), 25);
      rejectNextChangeAt(1);

      const failed = await complete(id);

      expect(failed).toEqual({
        ok: false,
        error:
          "Shopify did not accept 1 of 2 changes. Lines it accepted are recorded and will not be sent again. The count stays open.",
        problems: [
          {
            shopifyVariantId: WHITE,
            title: "White wine",
            message: "The item is not stocked at the location.",
          },
        ],
        blocker: null,
      });
      expect(await status(id)).toBe("IN_PROGRESS");
      expect({ red: shopify.level(101), white: shopify.level(102) }).toEqual({
        red: 7,
        white: 20,
      });

      // Red is now 7 in Shopify because of this count; that is not movement.
      const before = shopify.requests.length;
      const retried = await complete(id);

      expect(retried).toEqual({ ok: true, alreadyCompleted: false });
      expect((await lineOf(id, RED)).movementDetectedQty).toBeNull();
      expect(shopify.requests).toHaveLength(before + 1);
      expect(shopify.requests.at(-1)!.changes).toEqual([
        expect.objectContaining({ inventoryItemId: item(102), delta: 5 }),
      ]);
      expect({ red: shopify.level(101), white: shopify.level(102) }).toEqual({
        red: 7,
        white: 25,
      });
      const recorded = await operations(id);
      expect(recorded.map((o) => o.status)).toEqual([
        "PARTIALLY_APPLIED",
        "APPLIED",
      ]);
      expect(recorded[1].idempotencyKey).toBe(`Stocktake:${id}:2`);
    });

    it("resends the same request after a lost response instead of adjusting twice", async () => {
      const { id, lineFor } = await startCount();
      await count(lineFor(RED), 7);
      await count(lineFor(WHITE), 20);
      shopify.loseNextResponse();

      const unknown = await complete(id);

      expect(unknown.ok).toBe(false);
      expect(await status(id)).toBe("IN_PROGRESS");
      expect(shopify.level(101)).toBe(7);

      const retried = await complete(id);

      expect(retried).toEqual({ ok: true, alreadyCompleted: false });
      expect(shopify.level(101)).toBe(7);
      expect(new Set(shopify.keys()).size).toBe(1);
      expect(await operations(id)).toHaveLength(1);
    });

    it("puts an applied variance back when the count is corrected after a partial failure", async () => {
      const { id, lineFor } = await startCount();
      await count(lineFor(RED), 7);
      await count(lineFor(WHITE), 25);
      rejectNextChangeAt(1);
      await complete(id);
      expect(shopify.level(101)).toBe(7);

      // Both lines are recounted and match the expected quantity after all.
      await count(lineFor(RED), 10);
      await count(lineFor(WHITE), 20);

      const result = await complete(id);

      expect(result).toEqual({ ok: true, alreadyCompleted: false });
      expect({ red: shopify.level(101), white: shopify.level(102) }).toEqual({
        red: 10,
        white: 20,
      });
      expect(await status(id)).toBe("COMPLETED");
    });

    it("stays open when a count is saved mid-completion, then applies it on the next attempt", async () => {
      const { id, lineFor } = await startCount();
      await count(lineFor(RED), 7);
      await count(lineFor(WHITE), 20);
      let interfered = false;

      const first = await complete(id, {
        sendBatch: async (request) => {
          if (!interfered) {
            interfered = true;
            await count(lineFor(WHITE), 18);
          }
          return shopify.send(request);
        },
      });

      expect(first).toEqual({
        ok: false,
        error:
          "A count was saved while this stocktake was being completed. Complete it again to apply the latest counts.",
        problems: [],
        blocker: null,
      });
      expect(await status(id)).toBe("IN_PROGRESS");
      expect({ red: shopify.level(101), white: shopify.level(102) }).toEqual({
        red: 7,
        white: 20,
      });

      expect(await complete(id)).toEqual({ ok: true, alreadyCompleted: false });
      expect({ red: shopify.level(101), white: shopify.level(102) }).toEqual({
        red: 7,
        white: 18,
      });
    });

    it("stays open when an item is added mid-completion and uncounted items were not accepted", async () => {
      const { id, lineFor } = await startCount();
      await count(lineFor(RED), 7);
      await count(lineFor(WHITE), 20);
      stockedInShopify.add(103);
      let interfered = false;

      const first = await complete(id, {
        sendBatch: async (request) => {
          if (!interfered) {
            interfered = true;
            await addItems(dbA, {
              stocktakeId: id,
              codesText: "ROS-750",
            });
          }
          return shopify.send(request);
        },
      });

      expect(first).toMatchObject({ ok: false, blocker: null });
      expect(await status(id)).toBe("IN_PROGRESS");
      expect(await complete(id)).toMatchObject({ blocker: "UNCOUNTED" });
    });

    describe("the count is busy for too long while it is being completed", () => {
      it("sends nothing and says to try again when the last check before sending runs out of time", async () => {
        const { id, lineFor } = await startCount();
        await count(lineFor(RED), 7);
        await count(lineFor(WHITE), 20);
        let busy: ReturnType<typeof holdCount> | undefined;

        const first = await complete(id, {
          transactionLimits: IMPATIENT,
          readQuantities: async (...read) => {
            if (!busy) {
              busy = holdCount(id, HOLD_MS);
              await busy.held;
            }
            return readQuantities(...read);
          },
        });

        expect(first).toEqual({
          ok: false,
          error:
            "This count could not be checked in time, so it was not completed and stays open. Try again in a moment; nothing is sent to Shopify twice.",
          problems: [],
          blocker: null,
        });
        expect(shopify.requests).toHaveLength(0);
        expect(await operations(id)).toHaveLength(0);
        expect(shopify.level(101)).toBe(10);
        expect(await status(id)).toBe("IN_PROGRESS");

        await busy?.released;
        expect(await complete(id)).toEqual({
          ok: true,
          alreadyCompleted: false,
        });
        expect(shopify.requests).toHaveLength(1);
        expect(shopify.level(101)).toBe(7);
      });

      it("sends nothing and says to try again when saving what Shopify now holds runs out of time", async () => {
        const { id, lineFor } = await startCount();
        await count(lineFor(RED), 7);
        await count(lineFor(WHITE), 20);
        let busy: ReturnType<typeof holdCount> | undefined;

        const first = await complete(id, {
          transactionLimits: IMPATIENT,
          readQuantities: async (...read) => {
            if (!busy) {
              // Stock moved in Shopify, so the check has a line to mark.
              shopify.setLevel(101, 12);
              busy = holdCount(id, HOLD_MS);
              await busy.held;
            }
            return readQuantities(...read);
          },
        });

        expect(first).toEqual({
          ok: false,
          error:
            "This count could not be checked in time, so it was not completed and stays open. Nothing was sent to Shopify. Try again in a moment.",
          problems: [],
          blocker: null,
        });
        expect(shopify.requests).toHaveLength(0);
        expect(await operations(id)).toHaveLength(0);
        expect(await status(id)).toBe("IN_PROGRESS");

        await busy?.released;
        // The next attempt finds the movement and asks for its review.
        expect(await complete(id)).toMatchObject({
          ok: false,
          blocker: "MOVEMENT",
        });
        expect(shopify.requests).toHaveLength(0);
      });

      it("keeps the count open when closing it runs out of time, and closes it on the next attempt without sending again", async () => {
        const { id, lineFor } = await startCount();
        await count(lineFor(RED), 7);
        await count(lineFor(WHITE), 20);
        let busy: ReturnType<typeof holdCount> | undefined;

        const first = await complete(id, {
          transactionLimits: IMPATIENT,
          sendBatch: async (request) => {
            const answer = await shopify.send(request);
            if (!busy) {
              busy = holdCount(id, HOLD_MS);
              await busy.held;
            }
            return answer;
          },
        });

        expect(first).toEqual({
          ok: false,
          error:
            "Shopify has the counted quantities, but the count could not be closed in time, so it stays open. Complete it again to close it; nothing is sent to Shopify twice.",
          problems: [],
          blocker: null,
        });
        expect(shopify.requests).toHaveLength(1);
        expect(shopify.level(101)).toBe(7);
        expect(await status(id)).toBe("IN_PROGRESS");

        await busy?.released;
        expect(await complete(id)).toEqual({
          ok: true,
          alreadyCompleted: false,
        });
        expect(shopify.requests).toHaveLength(1);
        expect(await status(id)).toBe("COMPLETED");
      });
    });

    describe("an item Shopify no longer stocks at the location", () => {
      const NOT_STOCKED =
        "Shopify does not stock this item at this location, so the count cannot change its stock there. Stock it at the location in Shopify first, or clear its count to leave it unchanged.";
      const refusedFor = (...problems: Array<[string, string]>) => ({
        ok: false,
        error:
          problems.length === 1
            ? "1 item on this count is not stocked at this location in Shopify. Nothing more was sent to Shopify and the count stays open. Stock it at the location in Shopify, or clear its count, then complete the count again."
            : `${problems.length} items on this count are not stocked at this location in Shopify. Nothing more was sent to Shopify and the count stays open. Stock them at the location in Shopify, or clear their counts, then complete the count again.`,
        problems: problems.map(([shopifyVariantId, title]) => ({
          shopifyVariantId,
          title,
          message: NOT_STOCKED,
        })),
        blocker: null,
      });

      it("sends nothing for any item, records nothing and names the item, and the count stays open", async () => {
        const { id, lineFor } = await startCount();
        await count(lineFor(RED), 7);
        await count(lineFor(WHITE), 25);
        // The location was unticked on the product in Shopify, which keeps
        // the 10 units on a level it no longer shows.
        stockedInShopify.delete(101);

        expect(await complete(id)).toEqual(refusedFor([RED, "Red wine"]));

        expect(shopify.requests).toHaveLength(0);
        expect(await operations(id)).toHaveLength(0);
        expect({ red: shopify.level(101), white: shopify.level(102) }).toEqual({
          red: 10,
          white: 20,
        });
        expect(await status(id)).toBe("IN_PROGRESS");
      });

      it("names every such item", async () => {
        const { id, lineFor } = await startCount();
        await count(lineFor(RED), 7);
        await count(lineFor(WHITE), 25);
        stockedInShopify.clear();

        const refused = await complete(id);

        expect(refused).toMatchObject({
          error: refusedFor([RED, "Red wine"], [WHITE, "White wine"]).error,
        });
        expect(
          (refused as { problems: Array<{ title: string }> }).problems
            .map((problem) => problem.title)
            .sort(),
        ).toEqual(["Red wine", "White wine"]);
        expect(shopify.requests).toHaveLength(0);
      });

      it("completes when the item's count matches, or it has no count and is left unchanged", async () => {
        const matching = await startCount();
        await count(matching.lineFor(RED), 10);
        await count(matching.lineFor(WHITE), 25);
        stockedInShopify.delete(101);

        expect(await complete(matching.id)).toEqual({
          ok: true,
          alreadyCompleted: false,
        });
        expect(shopify.requests).toHaveLength(1);
        expect(shopify.requests[0].changes).toEqual([
          expect.objectContaining({ inventoryItemId: item(102), delta: 5 }),
        ]);

        stockedInShopify.add(101);
        const uncounted = await startCount({ name: "Second" });
        await count(uncounted.lineFor(WHITE), 20);
        stockedInShopify.delete(101);

        expect(await complete(uncounted.id, { acceptUncounted: true })).toEqual(
          { ok: true, alreadyCompleted: false },
        );
        expect(shopify.level(101)).toBe(10);
      });

      it("applies the count once the item is stocked at the location again", async () => {
        const { id, lineFor } = await startCount();
        await count(lineFor(RED), 7);
        await count(lineFor(WHITE), 20);
        stockedInShopify.delete(101);
        expect(await complete(id)).toMatchObject({ ok: false });

        stockedInShopify.add(101);

        expect(await complete(id)).toEqual({
          ok: true,
          alreadyCompleted: false,
        });
        expect(shopify.level(101)).toBe(7);
        expect(shopify.requests).toHaveLength(1);
      });

      it("completes without changing the item once its count is cleared", async () => {
        const { id, lineFor } = await startCount();
        await count(lineFor(RED), 7);
        await count(lineFor(WHITE), 25);
        stockedInShopify.delete(101);
        expect(await complete(id)).toMatchObject({ ok: false });

        await count(lineFor(RED), null);

        expect(await complete(id, { acceptUncounted: true })).toEqual({
          ok: true,
          alreadyCompleted: false,
        });
        expect({ red: shopify.level(101), white: shopify.level(102) }).toEqual({
          red: 10,
          white: 25,
        });
      });

      it("refuses a line whose movement was reviewed before the item stopped being stocked", async () => {
        const { id, lineFor } = await startCount();
        await count(lineFor(RED), 12);
        await count(lineFor(WHITE), 20);
        shopify.setLevel(101, 6, 11);
        expect(await complete(id)).toMatchObject({ blocker: "MOVEMENT" });
        await resolveStocktakeMovement(dbA, {
          stocktakeId: id,
          lineIds: null,
          resolution: "COUNTED_AFTER",
        });
        stockedInShopify.delete(101);

        expect(await complete(id)).toEqual(refusedFor([RED, "Red wine"]));
        expect(shopify.requests).toHaveLength(0);
        expect(shopify.level(101)).toBe(6);
      });

      it("sends nothing when Shopify cannot be read for this check", async () => {
        const { id, lineFor } = await startCount();
        await count(lineFor(RED), 12);
        await count(lineFor(WHITE), 20);
        shopify.setLevel(101, 6, 11);
        expect(await complete(id)).toMatchObject({ blocker: "MOVEMENT" });
        await resolveStocktakeMovement(dbA, {
          stocktakeId: id,
          lineIds: null,
          resolution: "COUNTED_AFTER",
        });

        // Red was reviewed, so the check for stock that moved reads only
        // White. The read of Red before sending is the one that fails.
        const asked: string[][] = [];
        const refused = await complete(id, {
          readQuantities: async (locationId, ids) => {
            asked.push([...ids]);
            if (asked.length > 1) throw new Error("Throttled");
            return readQuantities(locationId, ids);
          },
        });

        expect(refused).toEqual({
          ok: false,
          error:
            "Shopify's current quantities could not be read, so the count was not completed. Nothing was sent to Shopify. Try again in a moment.",
          problems: [],
          blocker: null,
        });
        expect(asked).toEqual([[item(102)], [item(101)]]);
        expect(shopify.requests).toHaveLength(0);
        expect(await operations(id)).toHaveLength(0);
        expect(await status(id)).toBe("IN_PROGRESS");
      });

      it("does not read Shopify a second time for items it has just read", async () => {
        const { id, lineFor } = await startCount();
        await count(lineFor(RED), 7);
        await count(lineFor(WHITE), 25);

        let reads = 0;
        const result = await complete(id, {
          readQuantities: async (...read) => {
            reads += 1;
            return readQuantities(...read);
          },
        });

        expect(result).toEqual({ ok: true, alreadyCompleted: false });
        expect(reads).toBe(1);
      });

      it("does not hold back a retry for an item whose difference Shopify already has", async () => {
        const { id, lineFor } = await startCount();
        await count(lineFor(RED), 7);
        await count(lineFor(WHITE), 25);
        rejectNextChangeAt(1);
        expect(await complete(id)).toMatchObject({ ok: false });
        expect(shopify.level(101)).toBe(7);
        // Red's difference is applied. Red then stops being stocked.
        stockedInShopify.delete(101);

        expect(await complete(id)).toEqual({
          ok: true,
          alreadyCompleted: false,
        });
        expect(shopify.requests.at(-1)!.changes).toEqual([
          expect.objectContaining({ inventoryItemId: item(102), delta: 5 }),
        ]);
        expect({ red: shopify.level(101), white: shopify.level(102) }).toEqual({
          red: 7,
          white: 25,
        });
      });

      it("refuses the rest of a retry when the item still to be sent is the one not stocked", async () => {
        const { id, lineFor } = await startCount();
        await count(lineFor(RED), 7);
        await count(lineFor(WHITE), 25);
        rejectNextChangeAt(1);
        expect(await complete(id)).toMatchObject({ ok: false });
        const sent = shopify.requests.length;
        stockedInShopify.delete(102);

        expect(await complete(id)).toEqual(refusedFor([WHITE, "White wine"]));
        expect(shopify.requests).toHaveLength(sent);
        expect(shopify.level(102)).toBe(20);
      });

      it("still puts an applied difference back, so a corrected count can be completed", async () => {
        const { id, lineFor } = await startCount();
        await count(lineFor(RED), 7);
        await count(lineFor(WHITE), 25);
        rejectNextChangeAt(1);
        expect(await complete(id)).toMatchObject({ ok: false });
        expect(shopify.level(101)).toBe(7);
        // Red is recounted and matches after all, so its 3 go back. That
        // restores what Shopify held before the count, stocked or not.
        await count(lineFor(RED), 10);
        await count(lineFor(WHITE), 20);
        stockedInShopify.delete(101);

        expect(await complete(id)).toEqual({
          ok: true,
          alreadyCompleted: false,
        });
        expect(shopify.level(101)).toBe(10);
      });

      it("refuses a further difference for an item it changed before the item stopped being stocked", async () => {
        const { id, lineFor } = await startCount();
        await count(lineFor(RED), 7);
        await count(lineFor(WHITE), 25);
        rejectNextChangeAt(1);
        expect(await complete(id)).toMatchObject({ ok: false });
        // Red's 3 are applied. It is counted again as 5, then unstocked.
        await count(lineFor(RED), 5);
        await count(lineFor(WHITE), 20);
        const sent = shopify.requests.length;
        stockedInShopify.delete(101);

        expect(await complete(id)).toEqual(refusedFor([RED, "Red wine"]));
        expect(shopify.requests).toHaveLength(sent);
        expect(shopify.level(101)).toBe(7);

        // Clearing the count leaves only the 3 to put back.
        await count(lineFor(RED), null);
        expect(await complete(id, { acceptUncounted: true })).toEqual({
          ok: true,
          alreadyCompleted: false,
        });
        expect(shopify.level(101)).toBe(10);
      });

      it("finishes a change Shopify had not answered, whatever is stocked now", async () => {
        const { id, lineFor } = await startCount();
        await count(lineFor(RED), 7);
        await count(lineFor(WHITE), 20);
        shopify.loseNextResponse();
        expect(await complete(id)).toMatchObject({ ok: false });
        stockedInShopify.delete(101);

        expect(await complete(id)).toEqual({
          ok: true,
          alreadyCompleted: false,
        });
        expect(new Set(shopify.keys()).size).toBe(1);
        expect(shopify.level(101)).toBe(7);
      });

      it("refuses a further difference for an item whose earlier change Shopify had not answered (R375-1)", async () => {
        const { id, lineFor } = await startCount();
        await count(lineFor(RED), 7);
        await count(lineFor(WHITE), 20);
        shopify.loseNextResponse();
        expect(await complete(id)).toMatchObject({ ok: false });
        // Recounted before the first change was confirmed, then unstocked.
        await count(lineFor(RED), 5);
        stockedInShopify.delete(101);
        const sent = shopify.requests.length;

        expect(await complete(id)).toEqual(refusedFor([RED, "Red wine"]));
        expect(shopify.requests).toHaveLength(sent);
        expect(await operations(id)).toHaveLength(1);
        expect(await status(id)).toBe("IN_PROGRESS");

        // Clearing the count finishes the unanswered change and puts it back.
        await count(lineFor(RED), null);
        expect(await complete(id, { acceptUncounted: true })).toEqual({
          ok: true,
          alreadyCompleted: false,
        });
        expect({ red: shopify.level(101), white: shopify.level(102) }).toEqual({
          red: 10,
          white: 20,
        });
      });
    });

    describe("someone else changes the count while it is being completed, before anything is sent", () => {
      const COUNT_SAVED =
        "A count was saved while this stocktake was being completed. Complete it again to apply the latest counts.";

      it("sends nothing for a count that was changed after it was read, then applies the latest count once", async () => {
        const { id, lineFor } = await startCount();
        await count(lineFor(RED), 7);
        await count(lineFor(WHITE), 20);

        const first = await completeWhile(id, () => count(lineFor(RED), 9));

        expect(first).toEqual({
          ok: false,
          error: COUNT_SAVED,
          problems: [],
          blocker: null,
        });
        // The older count of 7 never reached Shopify.
        expect(shopify.requests).toHaveLength(0);
        expect(await operations(id)).toHaveLength(0);
        expect(shopify.level(101)).toBe(10);
        expect(await status(id)).toBe("IN_PROGRESS");

        expect(await complete(id)).toEqual({
          ok: true,
          alreadyCompleted: false,
        });
        expect(shopify.requests).toHaveLength(1);
        expect(shopify.level(101)).toBe(9);
      });

      it("sends nothing when a count is cleared after it was read", async () => {
        const { id, lineFor } = await startCount();
        await count(lineFor(RED), 7);
        await count(lineFor(WHITE), 20);

        const first = await completeWhile(id, () => count(lineFor(RED), null));

        expect(first).toMatchObject({ ok: false, error: COUNT_SAVED });
        expect(shopify.requests).toHaveLength(0);
        expect(shopify.level(101)).toBe(10);
        expect(await complete(id)).toMatchObject({ blocker: "UNCOUNTED" });
      });

      it("sends nothing when an item is added after the count was read and uncounted items were not accepted", async () => {
        const { id, lineFor } = await startCount();
        await count(lineFor(RED), 7);
        await count(lineFor(WHITE), 20);
        stockedInShopify.add(103);

        const first = await completeWhile(id, () =>
          addItems(dbA, { stocktakeId: id, codesText: "ROS-750" }),
        );

        expect(first).toMatchObject({ ok: false, error: COUNT_SAVED });
        expect(shopify.requests).toHaveLength(0);
        expect(shopify.level(101)).toBe(10);
        expect(await complete(id)).toMatchObject({ blocker: "UNCOUNTED" });
      });

      it("sends nothing and asks for a review when stock is found to have moved after the count was read", async () => {
        const { id, lineFor } = await startCount();
        await count(lineFor(RED), 7);
        await count(lineFor(WHITE), 20);

        // Right after this request has read Shopify, two reds are delivered
        // and someone else's press of Complete finds that the stock moved.
        let interfered = false;
        const first = await complete(id, {
          readQuantities: async (...read) => {
            const quantities = await readQuantities(...read);
            if (!interfered) {
              interfered = true;
              shopify.setLevel(101, 12);
              await prisma.stocktakeLineItem.update({
                where: { id: lineFor(RED) },
                data: { movementDetectedQty: 12 },
              });
            }
            return quantities;
          },
        });

        expect(first).toEqual({
          ok: false,
          error:
            "Stock moved in Shopify while this stocktake was being completed, so it stays open. Review the items that moved, then complete it again.",
          problems: [],
          blocker: "MOVEMENT",
        });
        expect(shopify.requests).toHaveLength(0);
        expect(shopify.level(101)).toBe(12);
        expect(await status(id)).toBe("IN_PROGRESS");
        expect(await complete(id)).toMatchObject({ blocker: "MOVEMENT" });
      });

      it("completes when the same count is saved again, because nothing it sends has changed", async () => {
        const { id, lineFor } = await startCount();
        await count(lineFor(RED), 7);
        await count(lineFor(WHITE), 20);

        const result = await completeWhile(id, () => count(lineFor(RED), 7));

        expect(result).toEqual({ ok: true, alreadyCompleted: false });
        expect(shopify.requests).toHaveLength(1);
        expect(shopify.level(101)).toBe(7);
      });
    });

    it("rejects every change once the count is closed", async () => {
      const { id, lineFor } = await startCount();
      await count(lineFor(RED), 7);
      await count(lineFor(WHITE), 20);
      await complete(id);

      expect(
        await saveCount(dbA, { lineId: lineFor(RED), countedQty: 1 }),
      ).toEqual({ ok: false, error: CLOSED_MESSAGE });
      expect(await scan(dbA, { stocktakeId: id, code: "1111" })).toEqual({
        ok: false,
        error: CLOSED_MESSAGE,
      });
      expect(
        await addItems(dbA, { stocktakeId: id, codesText: "1111" }),
      ).toEqual({ ok: false, error: CLOSED_MESSAGE, details: [] });
      expect(await zeroFillUncounted(dbA, { stocktakeId: id })).toEqual({
        ok: false,
        error: CLOSED_MESSAGE,
      });
      expect(await clearZeroFill(dbA, { stocktakeId: id })).toEqual({
        ok: false,
        error: CLOSED_MESSAGE,
      });
      expect(
        await resolveStocktakeMovement(dbA, {
          stocktakeId: id,
          lineIds: null,
          resolution: "COUNTED_AFTER",
        }),
      ).toEqual({ ok: false, error: CLOSED_MESSAGE });
      expect(
        await requestStocktakeRecount(dbA, {
          stocktakeId: id,
          lineId: lineFor(RED),
          actor: STAFF,
        }),
      ).toEqual({ ok: false, error: CLOSED_MESSAGE });
      expect(
        await withdrawStocktakeRecount(dbA, {
          stocktakeId: id,
          lineId: lineFor(RED),
        }),
      ).toEqual({ ok: false, error: CLOSED_MESSAGE });
      expect(await cancelStocktake(dbA, { stocktakeId: id })).toEqual({
        ok: false,
        error: "Only a count that is in progress can be cancelled.",
      });
      expect(await lineOf(id, RED)).toMatchObject({
        recountRequestedAt: null,
        recountFromQty: null,
      });
      expect((await lineOf(id, RED)).countedQty).toBe(7);
      expect(await status(id)).toBe("COMPLETED");
    });

    it("records and sends nothing while the kill switch is off", async () => {
      const { id, lineFor } = await startCount();
      await count(lineFor(RED), 7);
      await count(lineFor(WHITE), 20);
      shopify.setLevel(101, 6, 11);

      const result = await complete(id, { isCapabilityEnabled: () => false });

      expect(result).toEqual({
        ok: false,
        error:
          "Stocktake inventory changes are switched off for this app. Nothing was sent to Shopify and the count stays open.",
        problems: [],
        blocker: null,
      });
      expect(shopify.requests).toHaveLength(0);
      expect(await prisma.inventoryOperation.count()).toBe(0);
      expect(await status(id)).toBe("IN_PROGRESS");
      expect((await lineOf(id, RED)).movementDetectedQty).toBeNull();
    });

    it("refuses to complete with no counts, an unlinked item, or a variant counted on two lines", async () => {
      const { id, lineFor } = await startCount();
      expect(await complete(id)).toMatchObject({
        ok: false,
        error: "Enter at least one count before completing.",
        blocker: null,
      });

      const shopId = (
        await prisma.stocktake.findUniqueOrThrow({ where: { id } })
      ).shopId;
      // Legacy sheets can hold an item that has lost its inventory link.
      const unlinked = await prisma.stocktakeLineItem.create({
        data: {
          stocktakeId: id,
          shopId,
          shopifyVariantId: GIN,
          expectedQty: 0,
          countedQty: 3,
        },
      });
      await count(lineFor(RED), 7);
      await count(lineFor(WHITE), 20);
      expect(await complete(id)).toMatchObject({
        ok: false,
        error: expect.stringContaining(
          "Shopify inventory is not linked yet for: Unlinked gin.",
        ),
      });
      await count(unlinked.id, 0);

      // Legacy data can hold the same variant twice; the app no longer adds it.
      await prisma.stocktakeLineItem.create({
        data: {
          stocktakeId: id,
          shopId,
          shopifyVariantId: RED,
          expectedQty: 10,
          countedQty: 4,
        },
      });
      expect(await complete(id)).toMatchObject({
        ok: false,
        error: expect.stringContaining("on the count more than once"),
      });

      expect(shopify.requests).toHaveLength(0);
      expect(await prisma.inventoryOperation.count()).toBe(0);
      expect(await status(id)).toBe("IN_PROGRESS");
    });

    /**
     * A warehouse with `total` items in stock, 1 of each, synced and in
     * Shopify. Items an earlier test left there are kept.
     */
    async function stockWarehouse(total: number) {
      const numbers = Array.from({ length: total }, (_, i) => 100_000 + i);
      await prisma.shopifyInventoryItemFact.createMany({
        data: numbers.map((n) => ({
          ...completeInventoryItemData({ id: String(n), shopId: shopAId }),
          shopifyVariantGid: null,
        })),
        skipDuplicates: true,
      });
      await prisma.shopifyVariantCache.createMany({
        data: numbers.map((n) => ({
          shop: SHOP_A,
          shopId: shopAId,
          shopifyVariantId: variant(n),
          title: `Bulk ${n}`,
          inventoryItemId: item(n),
        })),
        skipDuplicates: true,
      });
      await prisma.shopifyInventoryLevelFact.createMany({
        data: numbers.map((n) => ({
          ...completeInventoryLevelData({
            id: `level-${n}-15`,
            shopId: shopAId,
            itemId: String(n),
            locationId: "15",
            available: 1,
          }),
          onHandQuantity: 1,
        })),
        skipDuplicates: true,
      });
      for (const n of numbers) shopify.setLevel(n, 1, 15);
      return numbers;
    }

    it("sends a count with more variances than one operation holds in several operations", async () => {
      const total = MAX_OPERATION_LINES + 1;
      const numbers = await stockWarehouse(total);

      const created = await start(dbA, {
        shop: SHOP_A,
        locationId: WAREHOUSE,
        name: "Warehouse",
      });
      if (!created.ok) throw new Error(created.error);
      expect(created.lineCount).toBe(total);
      await zeroFillUncounted(dbA, { stocktakeId: created.stocktakeId });

      // A sheet this long starts from synced quantities; Shopify is read for
      // 2,000 items per attempt before anything is sent.
      expect(created.expectedSource).toBe("SYNC");
      expect(await complete(created.stocktakeId)).toEqual({
        ok: false,
        error:
          "Shopify's current quantities still have to be read for 3,001 items on this count. Complete the count again to continue. Nothing was sent to Shopify.",
        problems: [],
        blocker: null,
        continues: { step: "READ", remaining: 3_001 },
      });
      expect(await complete(created.stocktakeId)).toMatchObject({
        ok: false,
        error: expect.stringContaining("read for 1,001 items"),
        continues: { step: "READ", remaining: 1_001 },
      });
      expect(shopify.requests).toHaveLength(0);

      // Before sending, Shopify is read for the first 2,000 differences to
      // see that it still stocks each item here; the rest count as stocked
      // while their synced level is active. 50 items are named.
      for (const n of numbers) unstockedElsewhere.add(`${n}@15`);
      const unstockedLive = await complete(created.stocktakeId);
      expect(unstockedLive).toMatchObject({
        ok: false,
        error: expect.stringContaining(
          "2,000 items on this count are not stocked at this location in Shopify.",
        ),
      });
      expect((unstockedLive as { problems: unknown[] }).problems).toHaveLength(
        50,
      );
      unstockedElsewhere.clear();
      const syncedLevels = { shopId: shopAId, locationGid: WAREHOUSE };
      await prisma.shopifyInventoryLevelFact.updateMany({
        where: syncedLevels,
        data: { isActive: false },
      });
      expect(await complete(created.stocktakeId)).toMatchObject({
        ok: false,
        error: expect.stringContaining(
          "3,001 items on this count are not stocked at this location in Shopify.",
        ),
      });
      await prisma.shopifyInventoryLevelFact.updateMany({
        where: syncedLevels,
        data: { isActive: true },
      });
      expect(shopify.requests).toHaveLength(0);

      const result = await complete(created.stocktakeId, {
        deadlineMs: 120_000,
      });

      expect(result).toEqual({ ok: true, alreadyCompleted: false });
      const recorded = await prisma.inventoryOperation.findMany({
        where: { sourceId: created.stocktakeId },
        orderBy: { createdAt: "asc" },
      });
      expect(recorded.map((o) => [o.status, o.lineCount])).toEqual([
        ["APPLIED", MAX_OPERATION_LINES],
        ["APPLIED", 1],
      ]);
      expect(numbers.every((n) => shopify.level(n, 15) === 0)).toBe(true);
    }, 240_000);

    it("says how many differences are left when one request has sent all it sends", async () => {
      const total = 2 * MAX_OPERATION_LINES + 1;
      const numbers = await stockWarehouse(total);
      const created = await start(dbA, {
        shop: SHOP_A,
        locationId: WAREHOUSE,
        name: "Warehouse",
      });
      if (!created.ok) throw new Error(created.error);
      await zeroFillUncounted(dbA, { stocktakeId: created.stocktakeId });
      // As if earlier presses had read every item, so this one sends.
      await prisma.stocktakeLineItem.updateMany({
        where: { stocktakeId: created.stocktakeId },
        data: { expectedReadAt: NOW },
      });

      expect(
        await complete(created.stocktakeId, { deadlineMs: 120_000 }),
      ).toEqual({
        ok: false,
        error:
          "Shopify confirmed these changes, but 1 more remain to be sent. Try again to send the rest; confirmed changes are not sent twice. The count stays open.",
        problems: [],
        blocker: null,
        continues: { step: "SEND", remaining: 1 },
      });
      expect(await status(created.stocktakeId)).toBe("IN_PROGRESS");

      expect(
        await complete(created.stocktakeId, { deadlineMs: 120_000 }),
      ).toEqual({ ok: true, alreadyCompleted: false });
      expect(numbers.every((n) => shopify.level(n, 15) === 0)).toBe(true);
    }, 480_000);
  });

  describe("value of the differences", () => {
    let shopBId: string;

    /** Shopify's unit cost of a cellar item, as a catalog sync would leave it. */
    async function setCost(
      itemNumber: number,
      amount: string | null,
      access:
        | "PRESENT"
        | "NULL"
        | "OMITTED_NO_PERMISSION"
        | "QUERY_ERROR_ISOLATED" = amount === null ? "NULL" : "PRESENT",
    ) {
      await prisma.shopifyInventoryItemFact.update({
        where: {
          shopId_shopifyGid: { shopId: shopAId, shopifyGid: item(itemNumber) },
        },
        data: {
          unitCostAmount: amount,
          unitCostCurrencyCode: amount === null ? null : "USD",
          unitCostAccess: access,
        },
      });
    }

    const open = (id: string) => ({ id, status: "IN_PROGRESS" as const });
    const completed = (id: string) => ({ id, status: "COMPLETED" as const });
    const keptCost = async (stocktakeId: string, variantId: string) => {
      const line = await lineOf(stocktakeId, variantId);
      return [
        line.unitCostAmount?.toFixed() ?? null,
        line.unitCostCurrencyCode,
      ];
    };

    beforeAll(async () => {
      shopBId = (
        await prisma.shop.findUniqueOrThrow({
          where: { myshopifyDomain: SHOP_B },
        })
      ).id;
      await prisma.shopifyProductFact.createMany({
        data: [
          completeProductData({ id: "9001", shopId: shopAId }),
          completeProductData({ id: "9002", shopId: shopBId }),
        ],
      });
      await prisma.shopifyVariantFact.createMany({
        data: [
          ...["1", "2", "3"].map((id) =>
            completeVariantData({ id, shopId: shopAId, productId: "9001" }),
          ),
          // The other shop has a variant with Red wine's ID and its own cost.
          {
            ...completeVariantData({
              id: "b-red",
              shopId: shopBId,
              productId: "9002",
            }),
            shopifyGid: RED,
          },
        ],
      });
      for (const [itemNumber, variantGid] of [
        [101, RED],
        [102, WHITE],
        [103, ROSE],
      ] as const) {
        await prisma.shopifyInventoryItemFact.update({
          where: {
            shopId_shopifyGid: {
              shopId: shopAId,
              shopifyGid: item(itemNumber),
            },
          },
          data: { shopifyVariantGid: variantGid },
        });
      }
      await prisma.shopifyInventoryItemFact.create({
        data: {
          ...completeInventoryItemData({ id: "202", shopId: shopBId }),
          shopifyVariantGid: RED,
          unitCostAmount: "999.000000",
          unitCostCurrencyCode: "USD",
          unitCostAccess: "PRESENT",
        },
      });
    });

    beforeEach(async () => {
      await setCost(101, "4.250000");
      await setCost(102, "12.500000");
    });

    afterAll(async () => {
      await prisma.shopifyInventoryItemFact.delete({
        where: {
          shopId_shopifyGid: { shopId: shopBId, shopifyGid: item(202) },
        },
      });
      await prisma.shopifyInventoryItemFact.updateMany({
        where: { shopId: shopAId },
        data: {
          shopifyVariantGid: null,
          unitCostAmount: null,
          unitCostCurrencyCode: null,
          unitCostAccess: "NULL",
        },
      });
      await prisma.shopifyVariantFact.deleteMany({
        where: { shopifyProductGid: { in: [9001, 9002].map(productGid) } },
      });
      await prisma.shopifyProductFact.deleteMany({
        where: { shopifyGid: { in: [9001, 9002].map(productGid) } },
      });
    });

    it("values an open count at Shopify's unit cost as last synced, units over less units short", async () => {
      const { id, lineFor } = await startCount();
      await count(lineFor(RED), 7); // 3 short at 4.25
      await count(lineFor(WHITE), 22); // 2 over at 12.50

      expect(await getStocktakeDifferenceValue(dbA, open(id))).toEqual({
        basis: "CURRENT",
        totals: [{ currencyCode: "USD", amount: "12.25" }],
        costedCount: 2,
        uncostedCount: 0,
      });

      // The count is still open, so a cost changed in Shopify moves the figure.
      await setCost(101, "5.000000");
      expect(
        (await getStocktakeDifferenceValue(dbA, open(id)))?.totals,
      ).toEqual([{ currencyCode: "USD", amount: "10" }]);
    });

    it("has nothing to value before anything is counted, or when every count matches", async () => {
      const { id, lineFor } = await startCount();
      const nothing = {
        basis: "CURRENT",
        totals: [],
        costedCount: 0,
        uncostedCount: 0,
      };
      expect(await getStocktakeDifferenceValue(dbA, open(id))).toEqual(nothing);

      await count(lineFor(RED), 10);
      await count(lineFor(WHITE), 20);
      expect(await getStocktakeDifferenceValue(dbA, open(id))).toEqual(nothing);
    });

    it.each([
      ["has no cost in Shopify", null, "NULL"],
      [
        "has a cost the app was not allowed to read",
        "8.000000",
        "OMITTED_NO_PERMISSION",
      ],
      [
        "has a cost Shopify failed to return",
        "8.000000",
        "QUERY_ERROR_ISOLATED",
      ],
    ] as const)(
      "leaves out an item that %s, and counts it",
      async (_case, amount, access) => {
        await setCost(102, amount, access);
        const { id, lineFor } = await startCount();
        await count(lineFor(RED), 7);
        await count(lineFor(WHITE), 22);

        expect(await getStocktakeDifferenceValue(dbA, open(id))).toEqual({
          basis: "CURRENT",
          totals: [{ currencyCode: "USD", amount: "-12.75" }],
          costedCount: 1,
          uncostedCount: 1,
        });
      },
    );

    it("counts an item whose cost is zero as valued, at nothing", async () => {
      await setCost(101, "0.000000");
      await setCost(102, null);
      const { id, lineFor } = await startCount();
      await count(lineFor(RED), 7);
      await count(lineFor(WHITE), 20);

      expect(await getStocktakeDifferenceValue(dbA, open(id))).toEqual({
        basis: "CURRENT",
        totals: [{ currencyCode: "USD", amount: "0" }],
        costedCount: 1,
        uncostedCount: 0,
      });
    });

    it("does not use the cost of an item that is no longer in the catalog", async () => {
      const { id, lineFor } = await startCount();
      await count(lineFor(RED), 7);
      await count(lineFor(WHITE), 20);
      const redItem = {
        shopId_shopifyGid: { shopId: shopAId, shopifyGid: item(101) },
      };
      await prisma.shopifyInventoryItemFact.update({
        where: redItem,
        data: {
          existenceState: "ABSENT",
          existenceKind: "ABSENT_CONFIRMED_QUERY",
          deletedAt: NOW,
          deletionSource: "CONFIRMED_QUERY",
        },
      });
      try {
        expect(await getStocktakeDifferenceValue(dbA, open(id))).toEqual({
          basis: "CURRENT",
          totals: [],
          costedCount: 0,
          uncostedCount: 1,
        });
      } finally {
        await prisma.shopifyInventoryItemFact.update({
          where: redItem,
          data: {
            existenceState: "LIVE",
            existenceKind: "LIVE_REFETCH",
            deletedAt: null,
            deletionSource: null,
          },
        });
      }
    });

    it("keeps the unit cost on the lines that changed stock when the count is completed", async () => {
      const { id, lineFor } = await startCount();
      await count(lineFor(RED), 7);
      await count(lineFor(WHITE), 20);

      expect(await complete(id)).toEqual({ ok: true, alreadyCompleted: false });

      expect(await keptCost(id, RED)).toEqual(["4.25", "USD"]);
      // White wine was counted as expected: nothing changed, nothing is kept.
      expect(await keptCost(id, WHITE)).toEqual([null, null]);
      expect(await getStocktakeDifferenceValue(dbA, completed(id))).toEqual({
        basis: "COMPLETION",
        totals: [{ currencyCode: "USD", amount: "-12.75" }],
        costedCount: 1,
        uncostedCount: 0,
      });
    });

    it("does not move the value of a completed count when the cost changes afterwards", async () => {
      const { id, lineFor } = await startCount();
      await count(lineFor(RED), 7);
      await count(lineFor(WHITE), 22);
      await complete(id);

      await setCost(101, "40.000000");
      await setCost(102, null);

      expect(await getStocktakeDifferenceValue(dbA, completed(id))).toEqual({
        basis: "COMPLETION",
        totals: [{ currencyCode: "USD", amount: "12.25" }],
        costedCount: 2,
        uncostedCount: 0,
      });
      const values = await listStocktakeLineValues(dbA, completed(id));
      expect(
        [...values.entries()].map(([lineId, valued]) => [
          lineId,
          valued.unitCost.amount.toFixed(),
          valued.unitCost.currencyCode,
          valued.value,
        ]),
      ).toEqual(
        expect.arrayContaining([
          [lineFor(RED), "4.25", "USD", "-12.75"],
          [lineFor(WHITE), "12.5", "USD", "25"],
        ]),
      );
      expect(values.size).toBe(2);
    });

    it("says how many differences had no cost when the count was completed", async () => {
      await setCost(102, null);
      const { id, lineFor } = await startCount();
      await count(lineFor(RED), 7);
      await count(lineFor(WHITE), 22);
      await complete(id);
      // A cost entered in Shopify later does not reach back into the record.
      await setCost(102, "12.500000");

      expect(await getStocktakeDifferenceValue(dbA, completed(id))).toEqual({
        basis: "COMPLETION",
        totals: [{ currencyCode: "USD", amount: "-12.75" }],
        costedCount: 1,
        uncostedCount: 1,
      });
      expect(
        (await listStocktakeLineValues(dbA, completed(id))).has(lineFor(WHITE)),
      ).toBe(false);
    });

    it("values a line counted after stock moved from the quantity it is measured from", async () => {
      const { id, lineFor } = await startCount();
      await count(lineFor(RED), 7);
      await prisma.stocktakeLineItem.update({
        where: { id: lineFor(RED) },
        data: {
          movementDetectedQty: 8,
          movementBaselineQty: 8,
          movementReviewedAt: NOW,
        },
      });

      // 7 counted against 8, not against the 10 first expected.
      expect(
        (await getStocktakeDifferenceValue(dbA, open(id)))?.totals,
      ).toEqual([{ currencyCode: "USD", amount: "-4.25" }]);
    });

    it("keeps costs only on lines with a difference, and drops one kept by an earlier attempt", async () => {
      const { id, lineFor } = await startCount();
      await count(lineFor(RED), 7);
      await count(lineFor(WHITE), 20);
      // An earlier attempt to complete found a difference on White wine; the
      // count was then corrected before it closed.
      await prisma.stocktakeLineItem.update({
        where: { id: lineFor(WHITE) },
        data: { unitCostAmount: "3.000000", unitCostCurrencyCode: "USD" },
      });

      await keepDifferenceCosts(dbA, id);

      expect(await keptCost(id, RED)).toEqual(["4.25", "USD"]);
      expect(await keptCost(id, WHITE)).toEqual([null, null]);

      // Running it again with a new cost replaces the one kept.
      await setCost(101, "4.400000");
      await keepDifferenceCosts(dbA, id);
      expect(await keptCost(id, RED)).toEqual(["4.4", "USD"]);
    });

    it("writes no cost to a count that is already closed", async () => {
      const { id, lineFor } = await startCount();
      await count(lineFor(RED), 7);
      await count(lineFor(WHITE), 20);
      await complete(id);
      await setCost(101, "40.000000");

      // A second request that was completing the same count gets here late.
      await keepDifferenceCosts(dbA, id);

      expect(await keptCost(id, RED)).toEqual(["4.25", "USD"]);
    });

    it("has no value for a cancelled count", async () => {
      const { id, lineFor } = await startCount();
      await count(lineFor(RED), 7);
      expect(await cancelStocktake(dbA, { stocktakeId: id })).toMatchObject({
        ok: true,
      });

      const cancelled = { id, status: "CANCELLED" as const };
      expect(await getStocktakeDifferenceValue(dbA, cancelled)).toBeNull();
      expect((await listStocktakeLineValues(dbA, cancelled)).size).toBe(0);
    });

    it("shows a count completed before costs were kept as having no cost recorded", async () => {
      const { id, lineFor } = await startCount();
      await count(lineFor(RED), 7);
      await count(lineFor(WHITE), 20);
      await complete(id);
      await prisma.stocktakeLineItem.updateMany({
        where: { stocktakeId: id },
        data: { unitCostAmount: null, unitCostCurrencyCode: null },
      });

      expect(await getStocktakeDifferenceValue(dbA, completed(id))).toEqual({
        basis: "COMPLETION",
        totals: [],
        costedCount: 0,
        uncostedCount: 1,
      });
    });

    it("refuses a cost without its currency, and a negative cost, in the database", async () => {
      const { lineFor } = await startCount();
      await expect(
        prisma.stocktakeLineItem.update({
          where: { id: lineFor(RED) },
          data: { unitCostAmount: "4.250000" },
        }),
      ).rejects.toThrow(/StocktakeLineItem_unitCost_with_currency/);
      await expect(
        prisma.stocktakeLineItem.update({
          where: { id: lineFor(RED) },
          data: { unitCostAmount: "-1.000000", unitCostCurrencyCode: "USD" },
        }),
      ).rejects.toThrow(/StocktakeLineItem_unitCost_nonnegative/);
    });

    it("never uses another shop's cost for the same variant ID, and never shows this shop's value to another", async () => {
      const { id, lineFor } = await startCount();
      await count(lineFor(RED), 7);
      await count(lineFor(WHITE), 20);

      // Shop B's Red wine costs 999; shop A's count is valued at its own 4.25.
      expect(
        (await getStocktakeDifferenceValue(dbA, open(id)))?.totals,
      ).toEqual([{ currencyCode: "USD", amount: "-12.75" }]);

      expect(await getStocktakeDifferenceValue(dbB, open(id))).toEqual({
        basis: "CURRENT",
        totals: [],
        costedCount: 0,
        uncostedCount: 0,
      });
      expect((await listStocktakeLineValues(dbB, open(id))).size).toBe(0);
      await keepDifferenceCosts(dbB, id);
      expect(await keptCost(id, RED)).toEqual([null, null]);

      await complete(id);
      expect(await keptCost(id, RED)).toEqual(["4.25", "USD"]);
      expect(await getStocktakeDifferenceValue(dbB, completed(id))).toEqual({
        basis: "COMPLETION",
        totals: [],
        costedCount: 0,
        uncostedCount: 0,
      });
    });
  });

  describe("recounts", () => {
    const LATER = new Date("2026-11-12T11:00:00.000Z");
    const later = { now: () => LATER };

    const askRecount = (
      stocktakeId: string,
      lineId: string,
      actor: InventoryActor | null = STAFF,
      clock = later,
    ) => requestStocktakeRecount(dbA, { stocktakeId, lineId, actor }, clock);
    const keepCount = (
      stocktakeId: string,
      lineId: string,
      actor: InventoryActor | null = STAFF,
      clock = later,
    ) => withdrawStocktakeRecount(dbA, { stocktakeId, lineId, actor }, clock);
    /** The count's recount history as stored, oldest first. */
    const history = async (stocktakeId: string) =>
      (
        await prisma.stocktakeRecountEvent.findMany({
          where: { stocktakeId },
          orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        })
      ).map((event) => ({
        kind: event.kind,
        variant: event.shopifyVariantId,
        questioned: event.questionedQty,
        counted: event.countedQty,
        source: event.countSource,
        by: event.byUserId,
        at: event.createdAt,
      }));
    const at = (hour: number) => new Date(Date.UTC(2026, 10, 12, hour));
    const clockAt = (hour: number) => ({ now: () => at(hour) });
    const recountOf = async (stocktakeId: string, variantId: string) => {
      const line = await lineOf(stocktakeId, variantId);
      return {
        at: line.recountRequestedAt,
        by: line.recountRequestedByUserId,
        from: line.recountFromQty,
      };
    };
    const NO_RECOUNT = { at: null, by: null, from: null };

    it("asks for a counted line to be counted again, and keeps the count that is questioned", async () => {
      const { id, lineFor } = await startCount();
      await count(lineFor(RED), 7);

      expect(await askRecount(id, lineFor(RED))).toEqual({ ok: true });

      expect(await recountOf(id, RED)).toEqual({
        at: LATER,
        by: "42",
        from: 7,
      });
      // The first count still stands, and still shows as a difference.
      expect(await lineOf(id, RED)).toMatchObject({
        countedQty: 7,
        countSource: "MANUAL",
      });
      expect(await getStocktakeProgress(dbA, id)).toMatchObject({
        countedCount: 1,
        differenceCount: 1,
        unitsShort: 3,
        recountCount: 1,
      });
      expect(shopify.requests).toHaveLength(0);
    });

    it("changes nothing when a recount is asked for twice", async () => {
      const { id, lineFor } = await startCount();
      await count(lineFor(RED), 7);
      await askRecount(id, lineFor(RED));

      expect(
        await requestStocktakeRecount(dbA, {
          stocktakeId: id,
          lineId: lineFor(RED),
          actor: COUNTER,
        }),
      ).toEqual({ ok: true });

      expect(await recountOf(id, RED)).toEqual({
        at: LATER,
        by: "42",
        from: 7,
      });
    });

    it("records a request made without a staff identity", async () => {
      const { id, lineFor } = await startCount();
      await count(lineFor(RED), 7);

      expect(await askRecount(id, lineFor(RED), null)).toEqual({ ok: true });

      expect(await recountOf(id, RED)).toEqual({
        at: LATER,
        by: null,
        from: 7,
      });
    });

    it("does not ask for a recount of a line nobody has counted", async () => {
      const { id, lineFor } = await startCount();

      expect(await askRecount(id, lineFor(RED))).toEqual({
        ok: false,
        error:
          "This item has no count yet, so there is nothing to count again.",
      });
      expect(await recountOf(id, RED)).toEqual(NO_RECOUNT);
    });

    it("does not reach a line through another stocktake's page", async () => {
      const first = await startCount();
      const second = await startCount();
      await count(first.lineFor(RED), 7);
      const notFound = { ok: false, error: "Stocktake line not found" };

      expect(await askRecount(second.id, first.lineFor(RED))).toEqual(notFound);
      expect(await recountOf(first.id, RED)).toEqual(NO_RECOUNT);

      await askRecount(first.id, first.lineFor(RED));
      expect(await keepCount(second.id, first.lineFor(RED))).toEqual(notFound);
      expect((await recountOf(first.id, RED)).at).toEqual(LATER);

      expect(await askRecount("no-such-count", first.lineFor(RED))).toEqual({
        ok: false,
        error: "Stocktake not found",
      });
    });

    it("answers the request when the line is counted again, and remembers the first count", async () => {
      const { id, lineFor } = await startCount();
      await count(lineFor(RED), 7);
      await askRecount(id, lineFor(RED));

      await saveCount(
        dbA,
        { lineId: lineFor(RED), countedQty: 9, actor: COUNTER },
        fixedClock,
      );

      expect(await recountOf(id, RED)).toEqual({ at: null, by: null, from: 7 });
      expect(await lineOf(id, RED)).toMatchObject({
        countedQty: 9,
        countedByUserId: "77",
      });
      expect(await getStocktakeProgress(dbA, id)).toMatchObject({
        recountCount: 0,
        unitsShort: 1,
      });
    });

    it("takes a second count that confirms the first as the recount", async () => {
      const { id, lineFor } = await startCount();
      await count(lineFor(RED), 7);
      await askRecount(id, lineFor(RED));

      await count(lineFor(RED), 7);

      expect(await recountOf(id, RED)).toEqual({ at: null, by: null, from: 7 });
    });

    it("keeps waiting when the count is only cleared", async () => {
      const { id, lineFor } = await startCount();
      await count(lineFor(RED), 7);
      await askRecount(id, lineFor(RED));

      await count(lineFor(RED), null);

      expect(await recountOf(id, RED)).toEqual({
        at: LATER,
        by: "42",
        from: 7,
      });
      expect(await getStocktakeProgress(dbA, id)).toMatchObject({
        countedCount: 0,
        recountCount: 1,
      });
    });

    it("starts a scanned recount from zero, then adds each further scan", async () => {
      const { id, lineFor } = await startCount();
      await count(lineFor(RED), 7);
      await askRecount(id, lineFor(RED));

      expect(
        await scan(dbA, { stocktakeId: id, code: "1111", quantity: 4 }),
      ).toEqual({
        ok: true,
        lineId: lineFor(RED),
        title: "Red wine",
        countedQty: 4,
        added: false,
        recounted: true,
      });
      expect(await scan(dbA, { stocktakeId: id, code: "1111" })).toMatchObject({
        countedQty: 5,
        recounted: false,
      });

      expect(await recountOf(id, RED)).toEqual({ at: null, by: null, from: 7 });
      expect(await lineOf(id, RED)).toMatchObject({
        countedQty: 5,
        countSource: "SCAN",
      });
    });

    it("leaves the request in place when the scan is refused", async () => {
      const { id, lineFor } = await startCount();
      await count(lineFor(RED), 7);
      await askRecount(id, lineFor(RED));

      expect(
        await scan(dbA, {
          stocktakeId: id,
          code: "1111",
          quantity: MAX_COUNTED_QUANTITY + 1,
        }),
      ).toMatchObject({ ok: false });

      expect(await lineOf(id, RED)).toMatchObject({
        countedQty: 7,
        recountRequestedAt: LATER,
      });
    });

    it("takes the request back and lets the count stand", async () => {
      const { id, lineFor } = await startCount();
      await count(lineFor(RED), 7);
      await count(lineFor(WHITE), 20);
      await askRecount(id, lineFor(RED));

      expect(await keepCount(id, lineFor(RED))).toEqual({ ok: true });

      expect(await recountOf(id, RED)).toEqual(NO_RECOUNT);
      expect((await lineOf(id, RED)).countedQty).toBe(7);
      // Keeping a count that was never questioned changes nothing.
      expect(await keepCount(id, lineFor(WHITE))).toEqual({ ok: true });
      expect(await recountOf(id, WHITE)).toEqual(NO_RECOUNT);

      expect(await complete(id)).toEqual({ ok: true, alreadyCompleted: false });
      expect(shopify.level(101)).toBe(7);
    });

    it("keeps the first count of an earlier recount when the request for a second one is taken back", async () => {
      const { id, lineFor } = await startCount();
      await count(lineFor(RED), 7);
      await askRecount(id, lineFor(RED));
      await count(lineFor(RED), 9);
      await askRecount(id, lineFor(RED));
      expect((await recountOf(id, RED)).from).toBe(9);

      await keepCount(id, lineFor(RED));

      // The line was not counted a third time, so it shows no earlier count.
      expect(await recountOf(id, RED)).toEqual(NO_RECOUNT);
      expect((await lineOf(id, RED)).countedQty).toBe(9);
    });

    it("does not complete while a line waits for its recount, whatever is accepted, and sends nothing", async () => {
      const { id, lineFor } = await startCount();
      await count(lineFor(RED), 7);
      await count(lineFor(WHITE), 20);
      await askRecount(id, lineFor(RED));

      const refused = {
        ok: false,
        error:
          "1 item on this count waits for a recount. Count it again, or keep its count, then complete the count. Nothing was sent to Shopify.",
        problems: [],
        blocker: "RECOUNT",
      };
      expect(await complete(id)).toEqual(refused);
      expect(await complete(id, { acceptUncounted: true })).toEqual(refused);

      expect(shopify.requests).toHaveLength(0);
      expect(await prisma.inventoryOperation.count()).toBe(0);
      expect(await status(id)).toBe("IN_PROGRESS");
      expect({ red: shopify.level(101), white: shopify.level(102) }).toEqual({
        red: 10,
        white: 20,
      });

      await askRecount(id, lineFor(WHITE));
      expect(await complete(id)).toMatchObject({
        error:
          "2 items on this count wait for a recount. Count them again, or keep their counts, then complete the count. Nothing was sent to Shopify.",
        blocker: "RECOUNT",
      });
    });

    it("completes with the recounted quantity once the line is counted again", async () => {
      const { id, lineFor } = await startCount();
      await count(lineFor(RED), 7);
      await count(lineFor(WHITE), 20);
      await askRecount(id, lineFor(RED));
      await count(lineFor(RED), 9);

      expect(await complete(id)).toEqual({ ok: true, alreadyCompleted: false });

      expect(shopify.level(101)).toBe(9);
      const [operation] = await operations(id);
      expect(operation.lines.map((l) => [l.variantGid, l.delta])).toEqual([
        [RED, -1],
      ]);
      // The record keeps what the line was first counted as.
      expect(await recountOf(id, RED)).toEqual({ at: null, by: null, from: 7 });
    });

    it("does not complete a count whose only missing count is a recount that was cleared", async () => {
      const { id, lineFor } = await startCount();
      await count(lineFor(RED), 7);
      await count(lineFor(WHITE), 20);
      await askRecount(id, lineFor(RED));
      await count(lineFor(RED), null);

      expect(await complete(id, { acceptUncounted: true })).toMatchObject({
        blocker: "RECOUNT",
      });
      expect(shopify.requests).toHaveLength(0);
    });

    it("does not mark a line that waits for its recount as zero", async () => {
      const { id, lineFor } = await startCount();
      await count(lineFor(RED), 7);
      await askRecount(id, lineFor(RED));
      await count(lineFor(RED), null);

      expect(await zeroFillUncounted(dbA, { stocktakeId: id })).toEqual({
        ok: true,
        lines: 1,
      });

      expect((await lineOf(id, RED)).countedQty).toBeNull();
      expect((await lineOf(id, WHITE)).countSource).toBe("ZERO_FILL");
      expect(await complete(id)).toMatchObject({ blocker: "RECOUNT" });
    });

    it("stays open when a recount is asked for mid-completion, then applies the recount on the next attempt", async () => {
      const { id, lineFor } = await startCount();
      await count(lineFor(RED), 7);
      await count(lineFor(WHITE), 20);
      let interfered = false;

      const first = await complete(id, {
        sendBatch: async (request) => {
          if (!interfered) {
            interfered = true;
            await askRecount(id, lineFor(RED));
          }
          return shopify.send(request);
        },
      });

      expect(first).toEqual({
        ok: false,
        error:
          "A recount was asked for while this stocktake was being completed, so it stays open. Count the item again, or keep its count, then complete it again.",
        problems: [],
        blocker: "RECOUNT",
      });
      expect(await status(id)).toBe("IN_PROGRESS");
      // The questioned count had already gone to Shopify.
      expect(shopify.level(101)).toBe(7);
      expect(await complete(id)).toMatchObject({ blocker: "RECOUNT" });

      await count(lineFor(RED), 9);
      expect(await complete(id)).toEqual({ ok: true, alreadyCompleted: false });
      expect(shopify.level(101)).toBe(9);
    });

    it("sends nothing for a count whose recount was asked for after it was read", async () => {
      const { id, lineFor } = await startCount();
      await count(lineFor(RED), 7);
      await count(lineFor(WHITE), 20);

      const first = await completeWhile(id, () => askRecount(id, lineFor(RED)));

      expect(first).toEqual({
        ok: false,
        error:
          "A recount was asked for while this stocktake was being completed, so it stays open. Count the item again, or keep its count, then complete it again.",
        problems: [],
        blocker: "RECOUNT",
      });
      // The questioned count of 7 never reached Shopify.
      expect(shopify.requests).toHaveLength(0);
      expect(shopify.level(101)).toBe(10);
      expect(await status(id)).toBe("IN_PROGRESS");

      await count(lineFor(RED), 9);
      expect(await complete(id)).toEqual({ ok: true, alreadyCompleted: false });
      expect(shopify.requests).toHaveLength(1);
      expect(shopify.level(101)).toBe(9);
    });

    it("lists the lines that wait for a recount, and exports what each was first counted as", async () => {
      const { id, lineFor } = await startCount();
      await count(lineFor(RED), 7);
      await count(lineFor(WHITE), 18);
      await askRecount(id, lineFor(RED));
      await askRecount(id, lineFor(WHITE));
      await count(lineFor(WHITE), 20);

      const waiting = await getStocktakeLines(dbA, {
        stocktakeId: id,
        filter: "recount",
        search: "",
        page: 1,
      });
      expect(waiting.total).toBe(1);
      expect(waiting.lines[0]).toMatchObject({
        title: "Red wine",
        countedQty: 7,
        recountRequestedAt: LATER,
        recountRequestedByUserId: "42",
        recountFromQty: 7,
      });

      const exported = await listStocktakeLinesForExport(dbA, id);
      expect(
        exported.map((l) => [l.title, l.recountRequestedAt, l.recountFromQty]),
      ).toEqual([
        ["Red wine", LATER, 7],
        ["White wine", null, 18],
      ]);
    });

    describe("history", () => {
      it("keeps every step: asked, counted again, asked again, taken back, each with who and when", async () => {
        const { id, lineFor } = await startCount();
        await count(lineFor(RED), 7);

        await askRecount(id, lineFor(RED), STAFF, clockAt(11));
        await saveCount(
          dbA,
          { lineId: lineFor(RED), countedQty: 9, actor: COUNTER },
          clockAt(12),
        );
        await askRecount(id, lineFor(RED), COUNTER, clockAt(13));
        await keepCount(id, lineFor(RED), STAFF, clockAt(14));

        const red = { variant: RED, source: null, counted: null };
        expect(await history(id)).toEqual([
          { ...red, kind: "REQUESTED", questioned: 7, by: "42", at: at(11) },
          {
            kind: "COUNTED",
            variant: RED,
            questioned: 7,
            counted: 9,
            source: "MANUAL",
            by: "77",
            at: at(12),
          },
          { ...red, kind: "REQUESTED", questioned: 9, by: "77", at: at(13) },
          { ...red, kind: "KEPT", questioned: 9, by: "42", at: at(14) },
        ]);
        // The line reads as if the second request never happened; the
        // history is where it is kept.
        expect(await recountOf(id, RED)).toEqual(NO_RECOUNT);
      });

      it("reads the history newest first with the item's name", async () => {
        const { id, lineFor } = await startCount();
        await count(lineFor(RED), 7);
        await askRecount(id, lineFor(RED), STAFF, clockAt(11));
        await saveCount(
          dbA,
          { lineId: lineFor(RED), countedQty: 7, actor: COUNTER },
          clockAt(12),
        );

        const read = await getStocktakeRecountHistory(dbA, id);

        expect(read.total).toBe(2);
        expect(read.events).toEqual([
          {
            id: expect.any(String),
            at: at(12),
            kind: "COUNTED",
            title: "Red wine",
            sku: "RED-750",
            questionedQty: 7,
            // A second count that confirms the first is still a recount.
            countedQty: 7,
            countSource: "MANUAL",
            byUserId: "77",
          },
          {
            id: expect.any(String),
            at: at(11),
            kind: "REQUESTED",
            title: "Red wine",
            sku: "RED-750",
            questionedQty: 7,
            countedQty: null,
            countSource: null,
            byUserId: "42",
          },
        ]);
      });

      it("says that a recount was scanned, once, and not what the scans came to", async () => {
        const { id, lineFor } = await startCount();
        await count(lineFor(RED), 7);
        await askRecount(id, lineFor(RED));

        await scan(
          dbA,
          { stocktakeId: id, code: "1111", quantity: 4, actor: COUNTER },
          clockAt(12),
        );
        await scan(dbA, { stocktakeId: id, code: "1111", actor: COUNTER });

        expect((await history(id)).slice(1)).toEqual([
          {
            kind: "COUNTED",
            variant: RED,
            questioned: 7,
            counted: null,
            source: "SCAN",
            by: "77",
            at: at(12),
          },
        ]);
        expect((await lineOf(id, RED)).countedQty).toBe(5);
      });

      it("adds nothing for a step that changed nothing", async () => {
        const { id, lineFor } = await startCount();
        await count(lineFor(RED), 7);

        // Asking about a line nobody counted, and keeping a count nobody
        // questioned.
        await askRecount(id, lineFor(WHITE));
        await keepCount(id, lineFor(RED));
        expect(await history(id)).toEqual([]);

        await askRecount(id, lineFor(RED));
        // Asking twice, clearing the count, a refused scan and a count typed
        // on a line that does not wait.
        await askRecount(id, lineFor(RED), COUNTER);
        await count(lineFor(RED), null);
        await scan(dbA, {
          stocktakeId: id,
          code: "1111",
          quantity: MAX_COUNTED_QUANTITY + 1,
        });
        await count(lineFor(WHITE), 20);

        expect((await history(id)).map((event) => event.kind)).toEqual([
          "REQUESTED",
        ]);
      });

      it("records a request taken back after the count was cleared", async () => {
        const { id, lineFor } = await startCount();
        await count(lineFor(RED), 7);
        await askRecount(id, lineFor(RED));
        await count(lineFor(RED), null);

        expect(await keepCount(id, lineFor(RED), COUNTER)).toEqual({
          ok: true,
        });

        expect((await history(id)).at(-1)).toMatchObject({
          kind: "KEPT",
          questioned: 7,
          by: "77",
        });
      });

      it("writes no history when the step is refused because the count is closed", async () => {
        const { id, lineFor } = await startCount();
        await count(lineFor(RED), 7);
        await askRecount(id, lineFor(RED));
        await cancelStocktake(dbA, { stocktakeId: id, actor: STAFF });

        expect(await keepCount(id, lineFor(RED))).toEqual({
          ok: false,
          error: CLOSED_MESSAGE,
        });
        expect(
          await saveCount(dbA, { lineId: lineFor(RED), countedQty: 9 }),
        ).toEqual({ ok: false, error: CLOSED_MESSAGE });

        // The cancelled count still shows that a recount was asked for.
        expect((await history(id)).map((event) => event.kind)).toEqual([
          "REQUESTED",
        ]);
      });

      it("shows the latest steps of a long history and says how many there are", async () => {
        const { id, lineFor } = await startCount();
        await prisma.stocktakeRecountEvent.createMany({
          data: Array.from({ length: RECOUNT_HISTORY_LIMIT + 5 }, (_, n) => ({
            shopId: shopAId,
            stocktakeId: id,
            lineItemId: lineFor(RED),
            shopifyVariantId: RED,
            kind: "REQUESTED" as const,
            questionedQty: n,
            createdAt: new Date(NOW.getTime() + n * 1000),
          })),
        });

        const read = await getStocktakeRecountHistory(dbA, id);

        expect(read.total).toBe(RECOUNT_HISTORY_LIMIT + 5);
        expect(read.events).toHaveLength(RECOUNT_HISTORY_LIMIT);
        expect(read.events[0].questionedQty).toBe(RECOUNT_HISTORY_LIMIT + 4);
        expect(read.events.at(-1)?.questionedQty).toBe(5);
      });

      it("cannot be rewritten: the database refuses every change to a step", async () => {
        const { id, lineFor } = await startCount();
        await count(lineFor(RED), 7);
        await askRecount(id, lineFor(RED));
        const [event] = await prisma.stocktakeRecountEvent.findMany({
          where: { stocktakeId: id },
        });

        await expect(
          prisma.stocktakeRecountEvent.update({
            where: { id: event.id },
            data: { byUserId: "1" },
          }),
        ).rejects.toThrow(/stocktake_recount_event_immutable/);
        await expect(
          dbA.stocktakeRecountEvent.updateMany({
            where: { stocktakeId: id },
            data: { questionedQty: 0 },
          }),
        ).rejects.toThrow(/stocktake_recount_event_immutable/);

        expect(await history(id)).toEqual([
          {
            kind: "REQUESTED",
            variant: RED,
            questioned: 7,
            counted: null,
            source: null,
            by: "42",
            at: LATER,
          },
        ]);
      });

      it("refuses a step that does not fit its kind, in the database", async () => {
        const { id, lineFor } = await startCount();
        const step = {
          shopId: shopAId,
          stocktakeId: id,
          lineItemId: lineFor(RED),
          shopifyVariantId: RED,
          questionedQty: 7,
        };
        const create = (data: Record<string, unknown>) =>
          prisma.stocktakeRecountEvent.create({
            data: { ...step, ...data } as never,
          });

        await expect(create({ kind: "COUNTED" })).rejects.toThrow(
          /StocktakeRecountEvent_count_only_when_counted/,
        );
        await expect(
          create({ kind: "COUNTED", countSource: "ZERO_FILL", countedQty: 0 }),
        ).rejects.toThrow(/StocktakeRecountEvent_count_only_when_counted/);
        await expect(
          create({ kind: "REQUESTED", countedQty: 3 }),
        ).rejects.toThrow(/StocktakeRecountEvent_count_only_when_counted/);
        await expect(
          create({ kind: "KEPT", countSource: "MANUAL" }),
        ).rejects.toThrow(/StocktakeRecountEvent_count_only_when_counted/);
        await expect(
          create({ kind: "REQUESTED", questionedQty: -1 }),
        ).rejects.toThrow(/StocktakeRecountEvent_questionedQty_nonnegative/);
        await expect(
          create({ kind: "COUNTED", countSource: "MANUAL", countedQty: -1 }),
        ).rejects.toThrow(/StocktakeRecountEvent_countedQty_nonnegative/);

        expect(await history(id)).toEqual([]);
      });

      it("refuses a step for a line that is not on the count, in the database", async () => {
        const { id, lineFor } = await startCount();
        const other = await startCount();
        const step = {
          shopId: shopAId,
          stocktakeId: id,
          shopifyVariantId: RED,
          kind: "REQUESTED" as const,
          questionedQty: 7,
        };

        await expect(
          prisma.stocktakeRecountEvent.create({
            data: { ...step, lineItemId: other.lineFor(RED) },
          }),
        ).rejects.toThrow(/stocktake_recount_event_wrong_line/);
        await expect(
          dbA.stocktakeRecountEvent.create({
            data: { ...step, lineItemId: "no-such-line" },
          }),
        ).rejects.toThrow(/stocktake_recount_event_wrong_line/);

        expect(await history(id)).toEqual([]);
        // The same step for a line of this count is taken.
        await prisma.stocktakeRecountEvent.create({
          data: { ...step, lineItemId: lineFor(RED) },
        });
        expect(await history(id)).toHaveLength(1);
      });

      it("keeps the history of a count whose ID the database is asked to change", async () => {
        const { id, lineFor } = await startCount();
        await count(lineFor(RED), 7);
        await askRecount(id, lineFor(RED));

        // The foreign key does not carry a new ID into the history: the
        // change is refused, so no step can be moved to another count.
        await expect(
          prisma.$executeRaw`UPDATE "Stocktake" SET "id" = ${`${id}-moved`} WHERE "id" = ${id}`,
        ).rejects.toThrow();

        expect(await history(id)).toHaveLength(1);
      });

      it("goes with its count when the count is removed", async () => {
        const { id, lineFor } = await startCount();
        await count(lineFor(RED), 7);
        await askRecount(id, lineFor(RED));

        await prisma.stocktake.delete({ where: { id } });

        expect(await prisma.stocktakeRecountEvent.count()).toBe(0);
      });
    });

    it("refuses a requester without a request, and a negative first count, in the database", async () => {
      const { lineFor } = await startCount();
      await expect(
        prisma.stocktakeLineItem.update({
          where: { id: lineFor(RED) },
          data: { recountRequestedByUserId: "42" },
        }),
      ).rejects.toThrow(/StocktakeLineItem_recount_requester_with_request/);
      await expect(
        prisma.stocktakeLineItem.update({
          where: { id: lineFor(RED) },
          data: { recountFromQty: -1 },
        }),
      ).rejects.toThrow(/StocktakeLineItem_recountFromQty_nonnegative/);
    });
  });

  describe("cancelling a count", () => {
    it("cancels an open count without touching Shopify and records who did it", async () => {
      const { id, lineFor } = await startCount();
      await count(lineFor(RED), 7);

      expect(
        await cancelStocktake(
          dbA,
          { stocktakeId: id, actor: STAFF },
          fixedClock,
        ),
      ).toEqual({ ok: true, alreadyCancelled: false });

      expect(
        await prisma.stocktake.findUniqueOrThrow({ where: { id } }),
      ).toMatchObject({
        status: "CANCELLED",
        cancelledAt: NOW,
        cancelledByUserId: "42",
        completedAt: null,
      });
      expect(shopify.requests).toHaveLength(0);
      expect(await cancelStocktake(dbA, { stocktakeId: id })).toEqual({
        ok: true,
        alreadyCancelled: true,
      });
    });

    it("leaves a cancelled count closed to counting and completion", async () => {
      const { id, lineFor } = await startCount();
      await count(lineFor(RED), 7);
      await count(lineFor(WHITE), 20);
      await cancelStocktake(dbA, { stocktakeId: id });

      expect(
        await saveCount(dbA, { lineId: lineFor(RED), countedQty: 1 }),
      ).toEqual({ ok: false, error: CLOSED_MESSAGE });
      expect(await complete(id)).toEqual({
        ok: false,
        error: "Only a count that is in progress can be completed.",
        problems: [],
        blocker: null,
      });
      expect(shopify.requests).toHaveLength(0);
      expect(shopify.level(101)).toBe(10);
    });

    it("does not cancel a count that has already changed stock in Shopify", async () => {
      const { id, lineFor } = await startCount();
      await count(lineFor(RED), 7);
      await count(lineFor(WHITE), 25);
      rejectNextChangeAt(1);
      await complete(id);

      expect(await cancelStocktake(dbA, { stocktakeId: id })).toEqual({
        ok: false,
        error:
          "This count has already changed 1 item in Shopify, so it cannot be cancelled. Complete it, or set those counts back to their expected quantities and complete it to put the stock back.",
      });
      expect(await status(id)).toBe("IN_PROGRESS");
    });

    it("does not cancel while Shopify has not answered the last attempt", async () => {
      const { id, lineFor } = await startCount();
      await count(lineFor(RED), 7);
      await count(lineFor(WHITE), 20);
      shopify.loseNextResponse();
      await complete(id);

      expect(await cancelStocktake(dbA, { stocktakeId: id })).toEqual({
        ok: false,
        error:
          "Shopify has not finished answering for this count's last attempt. Complete the count again first; it cannot be cancelled until then.",
      });
      expect(await status(id)).toBe("IN_PROGRESS");
    });

    it("sends nothing for a count cancelled while completion was being prepared", async () => {
      const { id, lineFor } = await startCount();
      await count(lineFor(RED), 7);
      await count(lineFor(WHITE), 20);

      const result = await complete(id, {
        readQuantities: async (locationId, ids) => {
          await cancelStocktake(dbA, { stocktakeId: id });
          return readQuantities(locationId, ids);
        },
      });

      expect(result).toEqual({
        ok: false,
        error: "Only a count that is in progress can be completed.",
        problems: [],
        blocker: null,
      });
      expect(shopify.requests).toHaveLength(0);
      expect(await prisma.inventoryOperation.count()).toBe(0);
      expect(await status(id)).toBe("CANCELLED");
    });
  });

  describe("another shop", () => {
    it("has no way to see, count, complete or cancel the count", async () => {
      const { id, lineFor } = await startCount();
      await count(lineFor(RED), 7);
      await count(lineFor(WHITE), 20);
      const notFound = { ok: false, error: "Stocktake not found" };

      expect(
        await saveCount(dbB, { lineId: lineFor(RED), countedQty: 0 }),
      ).toEqual({ ok: false, error: "Stocktake line not found" });
      expect(await scan(dbB, { stocktakeId: id, code: "1111" })).toEqual(
        notFound,
      );
      expect(
        await addItems(dbB, { stocktakeId: id, codesText: "1111" }),
      ).toEqual({ ...notFound, details: [] });
      expect(await zeroFillUncounted(dbB, { stocktakeId: id })).toEqual(
        notFound,
      );
      expect(await clearZeroFill(dbB, { stocktakeId: id })).toEqual(notFound);
      expect(
        await requestStocktakeRecount(dbB, {
          stocktakeId: id,
          lineId: lineFor(RED),
          actor: STAFF,
        }),
      ).toEqual(notFound);
      expect(await cancelStocktake(dbB, { stocktakeId: id })).toEqual(notFound);
      expect(await completeStocktake(dbB, null, STAFF, id, enabled())).toEqual({
        ...notFound,
        problems: [],
        blocker: null,
      });
      expect(await getStocktake(dbB, id)).toBeNull();
      expect(
        (await listStocktakes(dbB, { view: "open", page: 1 })).stocktakes,
      ).toEqual([]);
      expect(
        (
          await getStocktakeLines(dbB, {
            stocktakeId: id,
            filter: "all",
            search: "",
            page: 1,
          })
        ).lines,
      ).toEqual([]);
      expect(await listStocktakeLinesForExport(dbB, id)).toEqual([]);
      expect((await getStocktakeProgress(dbB, id)).lineCount).toBe(0);
      expect(
        await getStocktakeLineRange(dbB, {
          stocktakeId: id,
          skip: 0,
          take: 250,
        }),
      ).toEqual({ lines: [], total: 0 });
      expect(await readCountSheet(dbB, id, 1)).toBeNull();

      expect(shopify.requests).toHaveLength(0);
      expect(await status(id)).toBe("IN_PROGRESS");
      expect(await lineOf(id, RED)).toMatchObject({
        countedQty: 7,
        recountRequestedAt: null,
      });

      // Nor can it call off a recount this shop asked for.
      await requestStocktakeRecount(dbA, {
        stocktakeId: id,
        lineId: lineFor(RED),
        actor: STAFF,
      });
      expect(
        await withdrawStocktakeRecount(dbB, {
          stocktakeId: id,
          lineId: lineFor(RED),
          actor: STAFF,
        }),
      ).toEqual(notFound);
      expect((await lineOf(id, RED)).recountRequestedAt).not.toBeNull();
    });

    it("can neither read this shop's recount history nor add to it", async () => {
      const { id, lineFor } = await startCount();
      await count(lineFor(RED), 7);
      await requestStocktakeRecount(dbA, {
        stocktakeId: id,
        lineId: lineFor(RED),
        actor: STAFF,
      });

      expect(await getStocktakeRecountHistory(dbB, id)).toEqual({
        events: [],
        total: 0,
      });
      expect(
        await dbB.stocktakeRecountEvent.findMany({
          where: { stocktakeId: id },
        }),
      ).toEqual([]);
      // A step written as the other shop for this shop's count is refused by
      // the database, and one written under this shop's ID by the tenant
      // policy.
      const step = {
        stocktakeId: id,
        lineItemId: lineFor(RED),
        shopifyVariantId: RED,
        kind: "KEPT",
        questionedQty: 7,
      };
      await expect(
        dbB.stocktakeRecountEvent.create({ data: step }),
      ).rejects.toThrow(/stocktake_recount_event_wrong_shop/);
      await expect(
        dbB.stocktakeRecountEvent.create({
          data: { ...step, shopId: shopAId },
        }),
      ).rejects.toThrow();
      // The history is write-once: the app's database role has no DELETE on
      // it, for any shop.
      await expect(
        dbB.stocktakeRecountEvent.deleteMany({ where: { stocktakeId: id } }),
      ).rejects.toThrow(/permission denied/);

      expect(await prisma.stocktakeRecountEvent.count()).toBe(1);
    });

    it("counts its own item when both shops use the same barcode", async () => {
      const created = await start(dbB, {
        shop: SHOP_B,
        locationId: OTHER_SHOPS_LOCATION,
        name: null,
        scope: "PARTIAL",
      });
      if (!created.ok) throw new Error(created.error);

      expect(
        await scan(dbB, {
          stocktakeId: created.stocktakeId,
          code: "1111",
        }),
      ).toMatchObject({ ok: true, title: "Other shop's whisky", added: true });
      const line = await prisma.stocktakeLineItem.findFirstOrThrow({
        where: { stocktakeId: created.stocktakeId },
      });
      expect([line.shopifyVariantId, line.expectedQty]).toEqual([
        OTHER_SHOPS,
        50,
      ]);
    });
  });

  describe("labels for the units counted", () => {
    /** A count of three items: red counted 12, white counted 0, rosé not counted. */
    async function countedCount(extra: { blind?: boolean } = {}) {
      const { id, lineFor } = await startCount(extra);
      stockedInShopify.add(103);
      await addItems(dbA, { stocktakeId: id, codesText: "ROS-750" });
      await count(lineFor(RED), 12);
      await count(lineFor(WHITE), 0);
      const rose = await prisma.stocktakeLineItem.findFirstOrThrow({
        where: { stocktakeId: id, shopifyVariantId: ROSE },
      });
      return { id, roseLineId: rose.id };
    }

    /** The items counted above zero, in the order the count sheet lists them. */
    const sheetOrder = async (id: string) =>
      (
        await prisma.stocktakeLineItem.findMany({
          where: { stocktakeId: id, countedQty: { gt: 0 } },
          orderBy: { id: "asc" },
        })
      ).map((row) => ({
        variantId: row.shopifyVariantId,
        count: row.countedQty,
      }));

    it("queues one label per unit counted, and none for an item counted as zero or not counted yet", async () => {
      const { id } = await countedCount();

      expect(await readStocktakeLabelRun(dbA, id, null)).toEqual({
        ok: true,
        source: {
          stocktakeId: id,
          open: true,
          first: 1,
          last: 1,
          total: 1,
          next: null,
          capped: 0,
        },
        items: [{ variantId: RED, count: 12 }],
      });
      expect(await getStocktakeProgress(dbA, id)).toMatchObject({
        countedCount: 2,
        countedAboveZeroCount: 1,
      });
    });

    it("queues the units counted on a blind count, not the units expected", async () => {
      const { id } = await countedCount({ blind: true });

      expect(await readStocktakeLabelRun(dbA, id, null)).toMatchObject({
        ok: true,
        items: [{ variantId: RED, count: 12 }],
      });
    });

    it("cuts a count into print runs in sheet order, each read on its own", async () => {
      const { id, roseLineId } = await countedCount();
      await count(roseLineId, 5);
      const expected = await sheetOrder(id);
      expect(expected).toHaveLength(2);
      const limits = { variants: 1, labels: 100 };

      expect(await readStocktakeLabelRun(dbA, id, null, limits)).toEqual({
        ok: true,
        source: {
          stocktakeId: id,
          open: true,
          first: 1,
          last: 1,
          total: 2,
          next: 1,
          capped: 0,
        },
        items: [expected[0]],
      });
      expect(await readStocktakeLabelRun(dbA, id, "1", limits)).toEqual({
        ok: true,
        source: {
          stocktakeId: id,
          open: true,
          first: 2,
          last: 2,
          total: 2,
          next: null,
          capped: 0,
        },
        items: [expected[1]],
      });
      expect(await readStocktakeLabelRun(dbA, id, "2", limits)).toEqual({
        ok: false,
        message: "No count of this shop has those items.",
      });
    });

    it("says so when no unit has been counted", async () => {
      const { id, lineFor } = await startCount();
      await count(lineFor(WHITE), 0);

      expect(await readStocktakeLabelRun(dbA, id, null)).toEqual({
        ok: false,
        message:
          "No units have been counted on that count, so it has none to label.",
      });
    });

    it("still has the labels of a count that was completed or cancelled", async () => {
      const completed = await countedCount();
      await complete(completed.id, { acceptUncounted: true });
      const cancelled = await countedCount();
      await cancelStocktake(dbA, { stocktakeId: cancelled.id });

      for (const id of [completed.id, cancelled.id]) {
        expect(await readStocktakeLabelRun(dbA, id, null)).toMatchObject({
          ok: true,
          source: { open: false, total: 1 },
          items: [{ variantId: RED, count: 12 }],
        });
      }
    });

    it("answers another shop's count like a count that does not exist", async () => {
      const { id } = await countedCount();

      expect(await readStocktakeLabelRun(dbB, id, null)).toEqual({
        ok: false,
        message: "No count of this shop has those items.",
      });
    });
  });

  describe("reading counts", () => {
    it("lists open and closed counts with their progress, newest first", async () => {
      const first = await startCount({ name: "First" });
      await count(first.lineFor(RED), 7);
      const second = await startCount({ name: "Second" });
      await cancelStocktake(dbA, { stocktakeId: second.id });
      await prisma.stocktake.update({
        where: { id: first.id },
        data: { createdAt: new Date("2026-11-01T00:00:00Z") },
      });

      const open = await listStocktakes(dbA, { view: "open", page: 1 });
      const closed = await listStocktakes(dbA, { view: "closed", page: 1 });

      expect(open.hasMore).toBe(false);
      expect(open.stocktakes).toEqual([
        expect.objectContaining({
          id: first.id,
          name: "First",
          status: "IN_PROGRESS",
          lineCount: 2,
          countedCount: 1,
        }),
      ]);
      expect(closed.stocktakes.map((s) => [s.id, s.status])).toEqual([
        [second.id, "CANCELLED"],
      ]);
      expect(
        (await listStocktakes(dbA, { view: "open", page: 2 })).stocktakes,
      ).toEqual([]);
    });

    it("pages the list of counts", async () => {
      const shopId = shopAId;
      await prisma.stocktake.createMany({
        data: Array.from({ length: 21 }, (_, i) => ({
          shop: SHOP_A,
          shopId,
          locationId: CELLAR,
          name: `Count ${String(i).padStart(2, "0")}`,
          status: "IN_PROGRESS" as const,
          createdAt: new Date(Date.UTC(2026, 10, 1, 0, i)),
        })),
      });

      const first = await listStocktakes(dbA, { view: "open", page: 1 });
      const second = await listStocktakes(dbA, { view: "open", page: 2 });

      expect(first.hasMore).toBe(true);
      expect(first.stocktakes).toHaveLength(20);
      expect(first.stocktakes[0].name).toBe("Count 20");
      expect(second.hasMore).toBe(false);
      expect(second.stocktakes.map((s) => s.name)).toEqual(["Count 00"]);
    });

    it("reports progress and filters lines by state", async () => {
      const { id, lineFor } = await startCount();
      stockedInShopify.add(103);
      await addItems(dbA, { stocktakeId: id, codesText: "ROS-750" });
      await count(lineFor(RED), 12);
      await count(lineFor(WHITE), 20);
      shopify.setLevel(101, 6, 11);
      await complete(id, { acceptUncounted: true });

      expect(await getStocktakeProgress(dbA, id)).toEqual({
        lineCount: 3,
        countedCount: 2,
        countedAboveZeroCount: 2,
        uncountedCount: 1,
        zeroFilledCount: 0,
        differenceCount: 1,
        unitsOver: 2,
        unitsShort: 0,
        movementReviewCount: 1,
        recountCount: 0,
      });

      const titles = async (
        filter: Parameters<typeof getStocktakeLines>[1]["filter"],
        search = "",
      ) =>
        (
          await getStocktakeLines(dbA, {
            stocktakeId: id,
            filter,
            search,
            page: 1,
          })
        ).lines
          .map((l) => l.title)
          .sort();
      expect(await titles("all")).toEqual(["Red wine", "Rosé", "White wine"]);
      expect(await titles("uncounted")).toEqual(["Rosé"]);
      expect(await titles("counted")).toEqual(["Red wine", "White wine"]);
      expect(await titles("differences")).toEqual(["Red wine"]);
      expect(await titles("movement")).toEqual(["Red wine"]);
      expect(await titles("all", "wine")).toEqual(["Red wine", "White wine"]);
      expect(await titles("all", "wht-750")).toEqual(["White wine"]);
      expect(await titles("all", "3333")).toEqual(["Rosé"]);
      expect(await titles("differences", "white")).toEqual([]);
      expect(await titles("all", "no such item")).toEqual([]);

      const [red] = (
        await getStocktakeLines(dbA, {
          stocktakeId: id,
          filter: "movement",
          search: "",
          page: 1,
        })
      ).lines;
      expect(red).toMatchObject({
        shopifyVariantId: RED,
        sku: "RED-750",
        barcode: "1111",
        expectedQty: 10,
        countedQty: 12,
        delta: 2,
        countSource: "MANUAL",
        movementDetectedQty: 6,
        movementBaselineQty: null,
      });

      await resolveStocktakeMovement(dbA, {
        stocktakeId: id,
        lineIds: null,
        resolution: "COUNTED_AFTER",
      });
      expect(await getStocktakeProgress(dbA, id)).toMatchObject({
        differenceCount: 1,
        unitsOver: 6,
        movementReviewCount: 0,
      });
    });

    it("reads %, _ and a backslash in a search as the characters themselves", async () => {
      const id = await startPartialCount();
      const items = [
        { n: 7_001, title: "Tequila 100% agave", sku: "TEQ_100" },
        { n: 7_002, title: "Tequila 1000 agave", sku: "TEQX100" },
        { n: 7_003, title: "Back\\slash bitters", sku: "BIT-1" },
      ];
      await prisma.shopifyVariantCache.createMany({
        data: items.map((v) => ({
          shop: SHOP_A,
          shopId: shopAId,
          shopifyVariantId: variant(v.n),
          title: v.title,
          sku: v.sku,
        })),
      });
      await prisma.stocktakeLineItem.createMany({
        data: items.map((v) => ({
          stocktakeId: id,
          shopId: shopAId,
          shopifyVariantId: variant(v.n),
          expectedQty: 1,
        })),
      });
      const found = async (search: string) =>
        (
          await getStocktakeLines(dbA, {
            stocktakeId: id,
            filter: "all",
            search,
            page: 1,
          })
        ).lines
          .map((l) => l.title)
          .sort();

      // Without escaping, "%" and "_" stand for "anything" and find every item.
      expect(await found("%")).toEqual(["Tequila 100% agave"]);
      expect(await found("100%")).toEqual(["Tequila 100% agave"]);
      expect(await found("_")).toEqual(["Tequila 100% agave"]);
      expect(await found("teq_100")).toEqual(["Tequila 100% agave"]);
      // Without escaping, a backslash makes the next character literal, so
      // neither of these finds the item that holds one.
      expect(await found("back\\slash")).toEqual(["Back\\slash bitters"]);
      expect(await found("\\")).toEqual(["Back\\slash bitters"]);
      expect(await found("bitters\\")).toEqual([]);
      expect(await found("tequila")).toEqual([
        "Tequila 100% agave",
        "Tequila 1000 agave",
      ]);
    });

    it("pages lines and keeps a page number within range", async () => {
      const id = await startPartialCount();
      const shopId = shopAId;
      await prisma.stocktakeLineItem.createMany({
        data: Array.from({ length: STOCKTAKE_LINE_PAGE_SIZE + 5 }, (_, i) => ({
          id: `line-${String(i).padStart(3, "0")}`,
          stocktakeId: id,
          shopId,
          shopifyVariantId: variant(5_000 + i),
          expectedQty: 1,
          countedQty: i % 2 === 0 ? 2 : 1,
        })),
      });
      const read = (
        filter: Parameters<typeof getStocktakeLines>[1]["filter"],
        page: number,
      ) =>
        getStocktakeLines(dbA, { stocktakeId: id, filter, search: "", page });

      const first = await read("all", 1);
      const last = await read("all", 99);
      const differences = await read("differences", 1);

      expect([first.total, first.page, first.pageCount]).toEqual([55, 1, 2]);
      expect(first.lines).toHaveLength(STOCKTAKE_LINE_PAGE_SIZE);
      expect(first.lines[0].id).toBe("line-000");
      // An item the catalog no longer knows is shown by its variant ID.
      expect(first.lines[0].title).toBe(variant(5_000));
      expect([last.page, last.lines.length]).toEqual([2, 5]);
      expect(last.lines[0].id).toBe("line-050");
      expect([differences.total, differences.pageCount]).toEqual([28, 1]);
      expect(differences.lines.every((l) => l.delta === 1)).toBe(true);
    });

    it("lays the count sheet out for the country of the count's own location", async () => {
      const id = await startPartialCount();
      const country = (locationId: string, countryCode: string | null) =>
        prisma.shopifyLocationFact.update({
          where: { id: locationId },
          data: { countryCode },
        });
      const paperSize = async () =>
        (await readCountSheet(dbA, id, 1))?.paperSize;

      try {
        // No country synced: US Letter, as before.
        expect(await paperSize()).toBe("LETTER");
        // Another location of the shop and the other shop's location do not decide.
        await country("12", "DE");
        await country("21", "DE");
        expect(await paperSize()).toBe("LETTER");
        await country("11", "AU");
        expect(await paperSize()).toBe("A4");
        await country("11", "CA");
        expect(await paperSize()).toBe("LETTER");
      } finally {
        await Promise.all(
          ["11", "12", "21"].map((each) => country(each, null)),
        );
      }
    });

    it("reads the count sheet one part at a time, in the order of the count page", async () => {
      const id = await startPartialCount();
      const lineCount = PDF_LINES_PER_PART + 5;
      await prisma.stocktakeLineItem.createMany({
        data: Array.from({ length: lineCount }, (_, i) => ({
          id: `line-${String(i).padStart(3, "0")}`,
          stocktakeId: id,
          shopId: shopAId,
          shopifyVariantId: i === 0 ? RED : variant(5_000 + i),
          expectedQty: 10,
          countedQty: i === 0 ? 7 : null,
        })),
      });

      const first = await readCountSheet(dbA, id, 1);
      const second = await readCountSheet(dbA, id, 2);
      const third = await readCountSheet(dbA, id, 3);

      expect(first?.locationName).toBe("Location 11");
      expect(first?.progress).toMatchObject({
        lineCount,
        countedCount: 1,
        differenceCount: 1,
        unitsShort: 3,
      });
      expect(first?.shown).toMatchObject({
        part: 1,
        parts: 2,
        first: 1,
        total: lineCount,
      });
      expect(first?.shown.lines).toHaveLength(PDF_LINES_PER_PART);
      // The catalog names an item it knows; the rest print by variant ID.
      expect(first?.shown.lines[0]).toMatchObject({
        id: "line-000",
        title: "Red wine",
        sku: "RED-750",
        expectedQty: 10,
        countedQty: 7,
        delta: -3,
      });
      expect(first?.shown.lines.at(-1)?.id).toBe("line-249");
      expect(second?.shown).toMatchObject({
        part: 2,
        parts: 2,
        first: PDF_LINES_PER_PART + 1,
        total: lineCount,
      });
      expect(second?.shown.lines.map((l) => l.id)).toEqual([
        "line-250",
        "line-251",
        "line-252",
        "line-253",
        "line-254",
      ]);
      // A part past the last has no lines; the route answers 404 for it.
      expect(third?.shown).toMatchObject({ part: 3, parts: 2, lines: [] });
    });

    it("exports every line with its catalog details", async () => {
      const { id, lineFor } = await startCount();
      await count(lineFor(RED), 7);

      const lines = await listStocktakeLinesForExport(dbA, id);

      expect(
        lines
          .map((l) => [l.title, l.sku, l.expectedQty, l.countedQty, l.delta])
          .sort(),
      ).toEqual([
        ["Red wine", "RED-750", 10, 7, -3],
        ["White wine", "WHT-750", 20, null, null],
      ]);
    });
  });
});
