/**
 * The whole-shop reads behind the reports, which are raw SQL.
 *
 * First: each one returns this shop's rows and no other's even on a connection
 * that skips row security, so the shop named in the statement holds by itself.
 * That connection is also set to another time zone than UTC, which must not
 * move a single order.
 * Then: the reports open at the Pro plan's limits, 50,000 variants at 15
 * locations, within a time and a memory limit.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Prisma, PrismaClient } from "@prisma/client";
import { loadCatalogVariants } from "../../../lib/analytics/catalog.server";
import { loadSalesHistory } from "../../../lib/analytics/sales-history.server";
import {
  loadStockLevelsOn,
  loadUnitsOnHandOn,
} from "../../../lib/analytics/stock-history.server";
import {
  loadLastOrderedAt,
  loadStockLevels,
  loadStockTotals,
} from "../../../lib/analytics/stock-levels.server";
import { readShopRows } from "../../../lib/analytics/tenant-read.server";
import { findReport, loadReportContext } from "../../../lib/reports/registry.server";
import { issueTenantAuthority } from "../../authority.server";
import { createTenantDb, type TenantDb } from "../../tenant-db.server";
import {
  resetAndEnforce,
  seedTwoShops,
  SHOP_A_DOMAIN,
  withMigrationPg,
} from "./helpers";

const TIME_ZONE = "America/New_York";
const NOW = new Date("2026-11-10T17:00:00Z");

const RANGE = {
  startLocalDate: "2026-10-01",
  endLocalDate: "2026-11-10",
  timeZone: TIME_ZONE,
  reportCurrency: "USD",
};

type Store = {
  shopId: string;
  variants: number;
  locations: number;
  orders: number;
  linesPerOrder: number;
  /** Units on hand of every variant at every location. */
  onHand: number;
  /** Units on every order line. */
  sold: number;
};

const variant = (n: number) => `gid://shopify/ProductVariant/${n}`;
const item = (n: number) => `gid://shopify/InventoryItem/${n}`;
const location = (n: number) => `gid://shopify/Location/${n}`;
const order = (n: number) => `gid://shopify/Order/${n}`;

const LIVE_COLUMNS = `"existenceState", "existenceKind", "existenceObservedAt", "sourceKind", "updatedAt"`;
const LIVE_VALUES = `'LIVE', 'LIVE_FULL_SYNC_PRESENT', now(), 'FULL_SYNC', now()`;

/**
 * Fills a shop: four variants to a product, every variant at every location,
 * and orders spread over the last 30 days, at 3 in the morning in the shop's
 * time zone, so a range that is off by its hours misses them. Shopify GIDs are the same in every
 * shop on purpose, so only the shop tells two shops' rows apart.
 */
async function seedStore(store: Store): Promise<void> {
  const { shopId, variants, locations, orders, linesPerOrder, onHand, sold } = store;
  await withMigrationPg(async (client) => {
    await client.query("SET synchronous_commit = off");
    await client.query("SET TIME ZONE 'UTC'");
    // Every row is written here, so its references need no checking.
    await client.query("SET session_replication_role = replica");
    await client.query(
      `INSERT INTO "ShopifyLocationFact"
         (id, "shopId", "shopifyGid", name, "isActive", "fulfillsOnlineOrders",
          "shipsInventory", "isFulfillmentService", "hasActiveInventory", ${LIVE_COLUMNS})
       SELECT $1 || '-loc-' || l, $1, 'gid://shopify/Location/' || l, 'Store ' || l,
              true, true, true, false, true, ${LIVE_VALUES}
       FROM generate_series(1, $2::int) l`,
      [shopId, locations],
    );
    await client.query(
      `INSERT INTO "ShopifyProductFact"
         (id, "shopId", "shopifyGid", title, handle, vendor, tags, status, ${LIVE_COLUMNS})
       SELECT $1 || '-p-' || p, $1, 'gid://shopify/Product/' || p, 'Product ' || p,
              'product-' || p, 'Vendor ' || p % 200, '{}', 'ACTIVE', ${LIVE_VALUES}
       FROM generate_series(0, $2::int / 4) p`,
      [shopId, variants],
    );
    await client.query(
      `INSERT INTO "ShopifyVariantFact"
         (id, "shopId", "shopifyGid", "shopifyProductGid", title, "selectedOptions",
          sku, "priceAmount", "currencyCode", "shopifyCreatedAt", ${LIVE_COLUMNS})
       SELECT $1 || '-v-' || n, $1, 'gid://shopify/ProductVariant/' || n,
              'gid://shopify/Product/' || n / 4, 'Size ' || n % 4, '[]',
              'SKU-' || n, 10 + n % 90, 'USD', '2025-01-10', ${LIVE_VALUES}
       FROM generate_series(1, $2::int) n`,
      [shopId, variants],
    );
    await client.query(
      `INSERT INTO "ShopifyInventoryItemFact"
         (id, "shopId", "shopifyGid", "shopifyVariantGid", sku, tracked,
          "requiresShipping", "unitCostAmount", "unitCostCurrencyCode",
          "unitCostAccess", ${LIVE_COLUMNS})
       SELECT $1 || '-i-' || n, $1, 'gid://shopify/InventoryItem/' || n,
              'gid://shopify/ProductVariant/' || n, 'SKU-' || n, true, true,
              4 + n % 40, 'USD', 'PRESENT', ${LIVE_VALUES}
       FROM generate_series(1, $2::int) n`,
      [shopId, variants],
    );
    await client.query(
      `INSERT INTO "ShopifyInventoryLevelFact"
         (id, "shopId", "inventoryItemGid", "locationGid", "isActive",
          "availableQuantity", "onHandQuantity", "committedQuantity",
          "incomingQuantity", "shopifyUpdatedAt", ${LIVE_COLUMNS})
       SELECT $1 || '-l-' || n || '-' || l, $1, 'gid://shopify/InventoryItem/' || n,
              'gid://shopify/Location/' || l, true, $4::int, $4::int, 0, 0,
              '2026-11-08 15:00:00', ${LIVE_VALUES}
       FROM generate_series(1, $2::int) n, generate_series(1, $3::int) l`,
      [shopId, variants, locations, onHand],
    );
    await client.query(
      `CREATE TEMP TABLE sold_line AS
       SELECT o, k, (o * 7 + k * 13) % $1::int + 1 AS n,
              timestamp '2026-11-09 08:00:00' - (o % 30) * interval '1 day' AS at
       FROM generate_series(1, $2::int) o, generate_series(1, $3::int) k`,
      [variants, orders, linesPerOrder],
    );
    await client.query(
      `INSERT INTO "ShopifyOrderFact"
         (id, "shopId", "shopifyGid", name, "processedAt", "processedAtShopify",
          "shopifyUpdatedAt", closed, edited, test, confirmed, "shopCurrencyCode",
          "taxesIncluded", "accessScopeSnapshot", ${LIVE_COLUMNS})
       SELECT $1 || '-o-' || o, $1, 'gid://shopify/Order/' || o, '#' || o, at,
              to_char(at, 'YYYY-MM-DD"T"HH24:MI:SS"Z"'), at, false, false, false,
              true, 'USD', false, '{}', ${LIVE_VALUES}
       FROM sold_line WHERE k = 1`,
      [shopId],
    );
    await client.query(
      `INSERT INTO "ShopifyOrderLineFact"
         (id, "shopId", "shopifyGid", "shopifyOrderGid", quantity, "currentQuantity",
          "refundableQuantity", "isGiftCard", title, "variantGidAtSale",
          "productGidAtSale", "orderProcessedAt", "orderTest", "orderShopCurrencyCode",
          "discountedUnitPriceAfterAllDiscountsShopAmount",
          "discountedUnitPriceAfterAllDiscountsShopCurrencyCode",
          "accessScopeSnapshot", ${LIVE_COLUMNS})
       SELECT $1 || '-ol-' || o || '-' || k, $1, 'gid://shopify/LineItem/' || o || '0' || k,
              'gid://shopify/Order/' || o, $2::int, $2::int, $2::int, false,
              'Product ' || n / 4, 'gid://shopify/ProductVariant/' || n,
              'gid://shopify/Product/' || n / 4, at, false, 'USD', 10, 'USD', '{}',
              ${LIVE_VALUES}
       FROM sold_line`,
      [shopId, sold],
    );
    await client.query(
      `INSERT INTO "ShopifyOrderAgreementFact"
         (id, "shopId", "shopifyGid", "shopifyOrderGid", "happenedAt",
          "agreementTypename", reason, "accessScopeSnapshot", ${LIVE_COLUMNS})
       SELECT $1 || '-a-' || o, $1, 'gid://shopify/OrderAgreement/' || o,
              'gid://shopify/Order/' || o, at, 'OrderAgreement', 'ORDER', '{}',
              ${LIVE_VALUES}
       FROM sold_line WHERE k = 1`,
      [shopId],
    );
    await client.query(
      `INSERT INTO "ShopifyOrderAgreementSaleFact"
         (id, "shopId", "shopifyGid", "shopifyAgreementGid", "shopifyOrderGid",
          "shopifyLineItemGid", quantity, "lineType", "actionType", "saleTypename",
          "happenedAt", "accessScopeSnapshot", ${LIVE_COLUMNS})
       SELECT $1 || '-s-' || o || '-' || k, $1, 'gid://shopify/ProductSale/' || o || '0' || k,
              'gid://shopify/OrderAgreement/' || o, 'gid://shopify/Order/' || o,
              'gid://shopify/LineItem/' || o || '0' || k, $2::int, 'PRODUCT', 'ORDER',
              'ProductSale', at, '{}', ${LIVE_VALUES}
       FROM sold_line`,
      [shopId, sold],
    );
    await client.query("ANALYZE");
  });
}

/**
 * Two saved days for a shop of `seedStore`: a full copy of its levels on
 * 8 November, and on the 9th only the levels that changed, one in three.
 */
async function seedStockHistory(store: Store): Promise<void> {
  const { shopId, variants, locations, onHand } = store;
  await withMigrationPg(async (client) => {
    await client.query("SET synchronous_commit = off");
    await client.query("SET session_replication_role = replica");
    for (const [day, base, every] of [
      ["2026-11-08", null, 1],
      ["2026-11-09", "2026-11-08", 3],
    ] as const) {
      const { rowCount } = await client.query(
        `INSERT INTO "DailyStockLevel"
           (id, "shopId", "localDate", "variantGid", "locationGid",
            "availableQuantity", "onHandQuantity", "unitCostAmount",
            "unitCostCurrencyCode", "priceAmount", "priceCurrencyCode")
         SELECT $1 || '-h-' || $2 || '-' || n || '-' || l, $1, $2,
                'gid://shopify/ProductVariant/' || n, 'gid://shopify/Location/' || l,
                $5::int, $5::int, 4 + n % 40, 'USD', 10 + n % 90, 'USD'
         FROM generate_series(1, $3::int) n, generate_series(1, $4::int) l
         WHERE (n + l) % $6::int = 0`,
        [shopId, day, variants, locations, onHand, every],
      );
      await client.query(
        `INSERT INTO "DailyStockSnapshot"
           (id, "shopId", "localDate", "timeZone", "dayEndedAt", "capturedAt",
            "baseLocalDate", "levelCount", "rowCount")
         SELECT $1 || '-d-' || $2::text, $1, $2, $3, $2::date + interval '29 hours',
                $2::date + interval '29 hours 5 minutes', $4, $5::int, $6::int`,
        [shopId, day, TIME_ZONE, base, variants * locations, rowCount],
      );
    }
    await client.query("ANALYZE");
  });
}

const ABSENT = {
  existenceState: "ABSENT",
  existenceKind: "ABSENT_CONFIRMED_QUERY",
  existenceRequestGen: 1n,
  existenceResponseGen: 2n,
  deletedAt: NOW,
  deletionSource: "CONFIRMED_QUERY",
  sourceKind: "RECONCILE",
} as const;

describe("whole-shop report reads", () => {
  let migrationPrisma: PrismaClient;
  let runtimePrisma: PrismaClient;
  let shopAId: string;
  let shopBId: string;

  const authorityOf = (shopId: string, myshopifyDomain: string) =>
    issueTenantAuthority({ shopId, myshopifyDomain, source: "verified_admin_request" });

  beforeAll(async () => {
    const ctx = await resetAndEnforce();
    migrationPrisma = ctx.migrationPrisma;
    runtimePrisma = ctx.runtimePrisma;
    const { shopA, shopB } = await seedTwoShops(migrationPrisma);
    shopAId = shopA.id;
    shopBId = shopB.id;
    await migrationPrisma.shop.updateMany({
      data: {
        ianaTimezone: TIME_ZONE,
        currencyCode: "USD",
        createdAt: new Date("2026-08-01T00:00:00Z"),
      },
    });
  });

  afterAll(async () => {
    await runtimePrisma?.$disconnect();
    await migrationPrisma?.$disconnect();
  });

  describe("two shops holding the same Shopify ids", () => {
    let guarded: TenantDb;
    /** Shop A's reads, with raw statements sent past row security, from New York. */
    let unguarded: TenantDb;
    let unguardedReads = 0;

    beforeAll(async () => {
      const small = { linesPerOrder: 1, orders: 4 };
      await seedStore({ shopId: shopAId, variants: 4, locations: 2, onHand: 5, sold: 2, ...small });
      await seedStore({ shopId: shopBId, variants: 9, locations: 3, onHand: 700, sold: 90, ...small, orders: 8 });

      guarded = createTenantDb(authorityOf(shopAId, SHOP_A_DOMAIN));
      unguarded = new Proxy(guarded, {
        get: (target, key) => {
          if (key !== "$transaction") return Reflect.get(target, key);
          unguardedReads += 1;
          return (read: (tx: Prisma.TransactionClient) => Promise<unknown>) =>
            migrationPrisma.$transaction(async (tx) => {
              await tx.$executeRaw`SET LOCAL TIME ZONE 'America/New_York'`;
              return read(tx);
            });
        },
      });
    });

    /** What a read returns for shop A, which must not depend on row security. */
    async function readBothWays<T>(read: (db: TenantDb) => Promise<T>): Promise<T> {
      const result = await read(guarded);
      expect(await read(unguarded)).toEqual(result);
      return result;
    }

    it("really skips row security, away from UTC, on the second connection", async () => {
      const shops = await readShopRows(
        unguarded,
        (reader) => reader.$queryRaw`SELECT DISTINCT "shopId" FROM "ShopifyVariantFact"`,
      );
      expect(shops).toHaveLength(2);
      const zone = await readShopRows(unguarded, (reader) => reader.$queryRaw`SHOW TIME ZONE`);
      expect(zone).toEqual([{ TimeZone: TIME_ZONE }]);
    });

    it("reads every live variant once, with its own product, item and cost", async () => {
      const inShopA = { shopId: shopAId };
      await migrationPrisma.shopifyVariantFact.updateMany({
        where: { ...inShopA, shopifyGid: variant(4) },
        data: ABSENT,
      });
      await migrationPrisma.shopifyInventoryItemFact.updateMany({
        where: { ...inShopA, shopifyGid: item(3) },
        data: ABSENT,
      });

      const variants = await readBothWays((db) =>
        loadCatalogVariants(db, { timeZone: TIME_ZONE }),
      );
      expect(
        variants.map((v) => [v.variantGid, v.productTitle, v.inventoryItemGid, v.unitCost?.toNumber()]),
      ).toEqual([
        [variant(1), "Product 0", item(1), 5],
        [variant(2), "Product 0", item(2), 6],
        // Its inventory item is gone from Shopify: listed, without a cost.
        [variant(3), "Product 0", null, undefined],
      ]);

      const asked = await readBothWays((db) =>
        loadCatalogVariants(db, {
          timeZone: TIME_ZONE,
          // The last is another shop's variant.
          variantGids: [variant(2), variant(2), variant(4), variant(9)],
        }),
      );
      expect(asked.map((v) => v.variantGid)).toEqual([variant(2)]);
    });

    it("leaves out the variants of a product Shopify no longer reports", async () => {
      const product = { shopId: shopAId, shopifyGid: "gid://shopify/Product/0" };
      const before = await migrationPrisma.shopifyProductFact.findFirstOrThrow({ where: product });
      await migrationPrisma.shopifyProductFact.updateMany({ where: product, data: ABSENT });
      try {
        expect(
          await readBothWays((db) => loadCatalogVariants(db, { timeZone: TIME_ZONE })),
        ).toEqual([]);
      } finally {
        const { existenceState, existenceKind, sourceKind } = before;
        await migrationPrisma.shopifyProductFact.updateMany({
          where: product,
          data: {
            existenceState,
            existenceKind,
            sourceKind,
            existenceRequestGen: before.existenceRequestGen,
            existenceResponseGen: before.existenceResponseGen,
            deletedAt: null,
            deletionSource: null,
          },
        });
      }
    });

    it("reads the stock levels of the items asked for only", async () => {
      const asked = await readBothWays((db) =>
        // The last is another shop's item.
        loadStockLevels(db, { inventoryItemGids: [item(2), item(2), item(9)] }),
      );
      expect(asked.map((row) => [row.inventoryItemGid, row.available])).toEqual([
        [item(2), 5],
        [item(2), 5],
      ]);
      expect(
        await readBothWays((db) => loadStockLevels(db, { inventoryItemGids: [] })),
      ).toEqual([]);
    });

    it("adds up stock over locations the same as the levels do", async () => {
      const level = (n: number, l: number) => ({
        shopId: shopAId,
        inventoryItemGid: item(n),
        locationGid: location(l),
      });
      const levels = migrationPrisma.shopifyInventoryLevelFact;
      const changed = new Date("2026-11-09T10:00:00Z");
      await levels.updateMany({
        where: level(1, 2),
        data: { onHandQuantity: -3, shopifyUpdatedAt: changed },
      });
      await levels.updateMany({ where: level(2, 1), data: { onHandQuantity: null } });
      await levels.updateMany({
        where: { shopId: shopAId, inventoryItemGid: item(3) },
        data: { onHandQuantity: null },
      });
      await levels.updateMany({ where: level(4, 1), data: { isActive: false } });
      await levels.updateMany({ where: level(4, 2), data: ABSENT });

      const byItem = <T extends { inventoryItemGid: string }>(rows: T[]) =>
        rows.sort((a, b) => (a.inventoryItemGid < b.inventoryItemGid ? -1 : 1));
      const totals = await readBothWays(async (db) => byItem(await loadStockTotals(db)));
      const seeded = new Date("2026-11-08T15:00:00Z");
      expect(totals).toEqual([
        { inventoryItemGid: item(1), onHand: 2, shopifyUpdatedAt: changed },
        { inventoryItemGid: item(2), onHand: 5, shopifyUpdatedAt: seeded },
        // Not reported anywhere is unknown, never zero.
        { inventoryItemGid: item(3), onHand: null, shopifyUpdatedAt: seeded },
      ]);

      const read = await readBothWays((db) => loadStockLevels(db));
      expect(
        read.map((l) => [l.inventoryItemGid, l.locationGid, l.onHand, l.available]),
      ).toEqual([
        [item(1), location(1), 5, 5],
        [item(1), location(2), -3, 5],
        [item(2), location(1), null, 5],
        [item(2), location(2), 5, 5],
        [item(3), location(1), null, 5],
        [item(3), location(2), null, 5],
      ]);
    });

    it("puts a past day together from this shop's own saved levels", async () => {
      /** [variant, location, on hand, cost, still listed] */
      type Saved = [number, number, number | null, string | null, boolean?];
      const save = async (
        shopId: string,
        localDate: string,
        baseLocalDate: string | null,
        saved: Saved[],
      ) => {
        await migrationPrisma.dailyStockSnapshot.create({
          data: {
            shopId,
            localDate,
            baseLocalDate,
            timeZone: TIME_ZONE,
            dayEndedAt: new Date(`${localDate}T12:00:00Z`),
            capturedAt: new Date(`${localDate}T12:05:00Z`),
            levelCount: saved.length,
            rowCount: saved.length,
          },
        });
        await migrationPrisma.dailyStockLevel.createMany({
          data: saved.map(([n, l, onHand, cost, listed = true]) => ({
            shopId,
            localDate,
            variantGid: variant(n),
            locationGid: location(l),
            availableQuantity: onHand,
            onHandQuantity: onHand,
            unitCostAmount: cost,
            unitCostCurrencyCode: cost && "USD",
            priceAmount: "10",
            priceCurrencyCode: "USD",
            listed,
          })),
        });
      };
      await save(shopAId, "2026-11-06", null, [
        [1, 1, 5, "4.5"],
        [1, 2, -3, "4.5"],
        [2, 1, null, null],
        [2, 2, 4, "6"],
        [3, 1, null, "6"],
        [4, 1, 6, "6"],
      ]);
      await save(shopAId, "2026-11-07", "2026-11-06", [
        [1, 1, 8, "4.75"],
        [2, 2, null, "6"],
        [4, 1, 6, "6", false],
      ]);
      // The other shop: the same ids and days, a newer day, and one more variant.
      const other: Saved[] = [1, 2, 3, 4, 5].map((n) => [n, 1, 700, "90"]);
      for (const day of ["2026-11-06", "2026-11-07", "2026-11-08"]) {
        await save(shopBId, day, null, other);
      }

      const unitsOn = (day: string) => readBothWays((db) => loadUnitsOnHandOn(db, day));
      // Added up over the locations; one Shopify had not reported is left out.
      expect(await unitsOn("2026-11-06")).toEqual(
        new Map([
          [variant(1), 2],
          [variant(2), 4],
          [variant(4), 6],
        ]),
      );
      // Its changes on top of the day before; variant 4 was no longer listed.
      expect(await unitsOn("2026-11-07")).toEqual(new Map([[variant(1), 5]]));
      expect((await unitsOn("2026-11-08")).size).toBe(0);

      const levels = await readBothWays((db) => loadStockLevelsOn(db, "2026-11-07"));
      expect(
        levels.map((l) => [l.variantGid, l.locationGid, l.onHand, l.unitCost?.toNumber()]),
      ).toEqual([
        [variant(1), location(1), 8, 4.75],
        [variant(1), location(2), -3, 4.5],
        [variant(2), location(1), null, undefined],
        [variant(2), location(2), null, 6],
        [variant(3), location(1), null, 6],
      ]);
      expect(await readBothWays((db) => loadStockLevelsOn(db, "2026-11-08"))).toEqual([]);
    });

    it("reads only this shop's orders, lines and sales, whatever the page size", async () => {
      const history = await readBothWays((db) => loadSalesHistory(db, RANGE));
      expect(history.events.map((event) => event.units)).toEqual([2, 2, 2, 2]);
      const paged = await readBothWays((db) =>
        loadSalesHistory(db, { ...RANGE, orderBatchSize: 1 }),
      );
      expect(paged.events).toEqual(history.events);

      const oneDay = await readBothWays((db) =>
        loadSalesHistory(db, {
          ...RANGE,
          startLocalDate: "2026-11-05",
          endLocalDate: "2026-11-05",
        }),
      );
      expect(oneDay.events.map((event) => event.orderGid)).toEqual([order(4)]);
    });

    it("leaves out a sale Shopify no longer reports", async () => {
      const sale = { shopId: shopAId, shopifyOrderGid: order(1) };
      const facts = migrationPrisma.shopifyOrderAgreementSaleFact;
      const { quantity } = await facts.findFirstOrThrow({ where: sale });
      await facts.updateMany({ where: sale, data: ABSENT });
      const history = await readBothWays((db) => loadSalesHistory(db, RANGE));
      expect(quantity).toBe(2);
      expect(history.events.map((event) => event.orderGid)).toEqual([order(4), order(3), order(2)]);
    });

    it("dates a sale by this shop's own agreement", async () => {
      // Without its agreement a sale has no date and does not count, even
      // while another shop's agreement has the same Shopify id.
      await migrationPrisma.shopifyOrderAgreementFact.updateMany({
        where: { shopId: shopAId, shopifyGid: "gid://shopify/OrderAgreement/2" },
        data: ABSENT,
      });
      const history = await readBothWays((db) => loadSalesHistory(db, RANGE));
      expect(history.events.map((event) => event.orderGid)).toEqual([order(4), order(3)]);
    });

    it("finds a unit added in the range to one of this shop's earlier orders only", async () => {
      // Order 4 is from 5 November in both shops; a unit is added on the 9th.
      const addUnits = async (
        shopId: string,
        n: number,
        quantity: number,
        day = "2026-11-09",
      ) => {
        const agreement = `gid://shopify/OrderEditAgreement/${n}/${day}`;
        const facts = {
          shopId,
          shopifyOrderGid: order(n),
          existenceState: "LIVE",
          existenceKind: "LIVE_FULL_SYNC_PRESENT",
          existenceObservedAt: NOW,
          sourceKind: "FULL_SYNC",
          happenedAt: new Date(`${day}T15:00:00Z`),
        } as const;
        await migrationPrisma.shopifyOrderAgreementFact.create({
          data: {
            ...facts,
            shopifyGid: agreement,
            agreementTypename: "OrderEditAgreement",
            reason: "ORDER_EDIT",
          },
        });
        await migrationPrisma.shopifyOrderAgreementSaleFact.create({
          data: {
            ...facts,
            shopifyGid: `${agreement}/sale`,
            shopifyAgreementGid: agreement,
            shopifyLineItemGid: `gid://shopify/LineItem/${n}01`,
            lineType: "PRODUCT",
            actionType: "ORDER",
            saleTypename: "ProductSale",
            quantity,
          },
        });
      };
      const thatDay = { ...RANGE, startLocalDate: "2026-11-09", endLocalDate: "2026-11-09" };

      await addUnits(shopBId, 4, 33);
      // Gone from this shop, still there in the other.
      await addUnits(shopAId, 3, 5);
      await migrationPrisma.shopifyOrderFact.updateMany({
        where: { shopId: shopAId, shopifyGid: order(3) },
        data: ABSENT,
      });
      const lookedUp = vi.spyOn(guarded.shopifyOrderFact, "findMany");
      unguardedReads = 0;
      const before = await readBothWays((db) => loadSalesHistory(db, thatDay));
      expect(before.events).toEqual([]);
      // The day's orders and the orders added to; none found, so nothing more.
      expect(unguardedReads).toBe(2);
      expect(lookedUp).not.toHaveBeenCalled();
      lookedUp.mockRestore();

      await addUnits(shopAId, 4, 1);
      const after = await readBothWays((db) => loadSalesHistory(db, thatDay));
      expect(after.events.map((e) => [e.orderGid, e.kind, e.units])).toEqual([
        [order(4), "ADDED", 1],
      ]);

      // In a range that holds the order itself, the addition counts once.
      const both = await readBothWays((db) =>
        loadSalesHistory(db, { ...thatDay, startLocalDate: "2026-11-05" }),
      );
      expect(both.events.map((e) => [e.orderGid, e.kind, e.units])).toEqual([
        [order(4), "ORDERED", 2],
        [order(4), "ADDED", 1],
      ]);

      // An order dated a few hours after the range is outside it as well.
      await addUnits(shopAId, 4, 7, "2026-11-04");
      const dayBefore = await readBothWays((db) =>
        loadSalesHistory(db, { ...RANGE, startLocalDate: "2026-11-04", endLocalDate: "2026-11-04" }),
      );
      expect(dayBefore.events.map((e) => [e.orderGid, e.kind, e.units])).toEqual([
        [order(4), "ADDED", 7],
      ]);
    });

    it("dates the last order from this shop's orders Shopify still reports", async () => {
      const variants = [1, 2, 3, 4].map(variant);
      // Order 3 went from Shopify in the test before.
      await migrationPrisma.shopifyOrderFact.updateMany({
        where: { shopId: shopAId, shopifyGid: order(3) },
        data: {
          existenceState: "LIVE",
          existenceKind: "LIVE_FULL_SYNC_PRESENT",
          sourceKind: "FULL_SYNC",
          existenceRequestGen: null,
          existenceResponseGen: null,
          deletedAt: null,
          deletionSource: null,
        },
      });
      const all = await readBothWays((db) => loadLastOrderedAt(db, variants));
      expect(all.size).toBe(4);

      // Order 1 is the only one with its variant.
      const line = await migrationPrisma.shopifyOrderLineFact.findFirstOrThrow({
        where: { shopId: shopAId, shopifyOrderGid: order(1) },
      });
      // The same order gone in the other shop must not hide it here.
      const gone = { shopifyGid: order(1) };
      await migrationPrisma.shopifyOrderFact.updateMany({
        where: { ...gone, shopId: shopBId },
        data: ABSENT,
      });
      expect(await readBothWays((db) => loadLastOrderedAt(db, variants))).toEqual(all);

      await migrationPrisma.shopifyOrderFact.updateMany({
        where: { ...gone, shopId: shopAId },
        data: ABSENT,
      });
      const left = await readBothWays((db) => loadLastOrderedAt(db, variants));
      expect(left.size).toBe(3);
      expect(left.has(line.variantGidAtSale!)).toBe(false);

      await migrationPrisma.shopifyOrderLineFact.updateMany({
        where: { shopId: shopAId, shopifyOrderGid: order(2) },
        data: { orderTest: true },
      });
      expect((await readBothWays((db) => loadLastOrderedAt(db, variants))).size).toBe(2);
    });
  });

  describe("a shop at the Pro plan's limits", () => {
    const VARIANTS = 50_000;
    const LOCATIONS = 15;
    const SHOP_DOMAIN = "report-reads-large.myshopify.com";
    /** Three times what the slowest report needs, so a slow runner still passes. */
    const MAX_SECONDS = 10;
    /** The same for a past day, which reads its full copy and the changes since. */
    const MAX_SECONDS_PAST_DAY = 20;
    const MAX_HEAP_GROWTH_MB = 900;
    let db: TenantDb;

    beforeAll(async () => {
      const shop = await migrationPrisma.shop.create({
        data: {
          myshopifyDomain: SHOP_DOMAIN,
          ianaTimezone: TIME_ZONE,
          currencyCode: "USD",
          createdAt: new Date("2026-08-01T00:00:00Z"),
        },
      });
      const store = {
        shopId: shop.id,
        variants: VARIANTS,
        locations: LOCATIONS,
        orders: 15_000,
        linesPerOrder: 3,
        onHand: 6,
        sold: 2,
      };
      await seedStore(store);
      await seedStockHistory(store);
      db = createTenantDb(authorityOf(shop.id, SHOP_DOMAIN));
    });

    /** Opens a report as its page does; how long it took and how far the heap grew. */
    async function open(id: string, query = "") {
      const tenant = db.authority;
      const context = await loadReportContext({ tenant, db, now: NOW });
      const heapBefore = process.memoryUsage().heapUsed;
      let heapPeak = heapBefore;
      const watch = setInterval(() => {
        heapPeak = Math.max(heapPeak, process.memoryUsage().heapUsed);
      }, 50);
      const started = performance.now();
      try {
        const page = await findReport(id)!.page(context, new URLSearchParams(query));
        const seconds = (performance.now() - started) / 1000;
        heapPeak = Math.max(heapPeak, process.memoryUsage().heapUsed);
        return { page, seconds, heapGrowthMb: (heapPeak - heapBefore) / 1e6 };
      } finally {
        clearInterval(watch);
      }
    }

    it.each([
      ["stock-on-hand", VARIANTS * LOCATIONS],
      ["dead-stock", null],
      ["sell-through", VARIANTS],
      ["overstock", null],
      ["abc-analysis", VARIANTS],
      ["best-sellers", null],
      ["sales-by-variant", null],
      ["sales-by-product", null],
      ["sales-by-vendor", 200],
      ["sale-items", 45_000],
      ["orders", 15_000],
      ["sales-statistics", null],
      ["gross-profit", null],
      ["forecast-accuracy", null],
      ["stock-on-date", VARIANTS * LOCATIONS, MAX_SECONDS_PAST_DAY],
      ["inventory-turns", VARIANTS],
    ])("opens %s, then its next page", async (id, rows, maxSeconds = MAX_SECONDS) => {
      const first = await open(id);
      expect(first.seconds).toBeLessThan(maxSeconds);
      expect(first.heapGrowthMb).toBeLessThan(MAX_HEAP_GROWTH_MB);
      if (rows !== null) expect(first.page.table.filteredRows).toBe(rows);

      // A slow report is not worked out again for its next page.
      const next = await open(id, "page=2");
      expect(next.seconds).toBeLessThan(Math.max(1.5, first.seconds / 2));
    });
  });
});
