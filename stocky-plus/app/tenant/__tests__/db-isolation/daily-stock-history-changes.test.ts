/**
 * Daily stock history stored as changes, under full enforcement (#358): a day
 * is a full copy or the rows that differ from the day before, it is written
 * in parts that go on after an interruption, and every report reads the same
 * stock from it as from a full copy of every day.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, afterAll, beforeEach, describe, expect, it } from "vitest";
import type { PrismaClient } from "@prisma/client";
import type { Client } from "pg";
import { issueTenantAuthority } from "../../authority.server";
import { TENANT_DB_CONTEXT_VERSION } from "../../db-context.server";
import { createTenantDb, type TenantDb } from "../../tenant-db.server";
import {
  loadOutOfStockDays,
  loadFirstStockSnapshotDate,
  loadStockDayTotals,
  loadStockLevelsOn,
  loadStockSnapshotDays,
  loadTrackedDayCounts,
} from "../../../lib/analytics/stock-history.server";
import {
  forgetBackInStockForTests,
  loadBackInStock,
} from "../../../lib/analytics/small-wins.server";
import { addLocalDays } from "../../../lib/analytics/shop-calendar";
import {
  CAPTURE_PART_VARIANTS,
  DAY_START_LOCK,
  captureStockSnapshot,
  captureStockSnapshotPart,
  hasStockSnapshot,
  pruneStockSnapshots,
} from "../../../lib/stock-history/capture.server";
import {
  forEachVariantPage,
  loadHistoryDays,
} from "../../../lib/stock-history/read.server";
import {
  FULL_COPY_EVERY_DAYS,
  RETENTION_DAYS,
} from "../../../lib/stock-history/snapshot-day";
import {
  requireRuntimeUrl,
  resetAndEnforce,
  seedTwoShops,
  SHOP_A_DOMAIN,
  SHOP_B_DOMAIN,
  withMigrationPg,
  withRuntimePg,
} from "./helpers";

const OBSERVED = new Date("2026-01-01T12:00:00Z");
const live = {
  existenceState: "LIVE",
  existenceKind: "LIVE_FULL_SYNC_PRESENT",
  existenceObservedAt: OBSERVED,
  sourceKind: "FULL_SYNC",
} as const;

const PRODUCT = "gid://shopify/Product/1";
const L1 = "gid://shopify/Location/1";
const L2 = "gid://shopify/Location/2";
const variant = (n: number) => `gid://shopify/ProductVariant/${1000 + n}`;
const item = (n: number) => `gid://shopify/InventoryItem/${1000 + n}`;
/** Variants 1 to 10 are stocked at both locations; 11 and 12 at none. */
const VARIANTS = 12;
const STOCKED = 10;

/** [variant, location, available, on hand, cost, price], in the reports' order. */
type Level = [string, string, number | null, number | null, string | null, string];

const day = (localDate: string) => ({
  localDate,
  dayEndedAt: new Date(`${addLocalDays(localDate, 1)}T00:00:00Z`),
});

describe("daily stock history stored as changes", () => {
  let migrationPrisma: PrismaClient;
  let shopAId: string;
  let shopBId: string;

  function tenantDb(shopId: string, myshopifyDomain: string): TenantDb {
    requireRuntimeUrl();
    return createTenantDb(
      issueTenantAuthority({ shopId, myshopifyDomain, source: "verified_scheduler" }),
    );
  }
  const dbA = () => tenantDb(shopAId, SHOP_A_DOMAIN);
  const dbB = () => tenantDb(shopBId, SHOP_B_DOMAIN);

  async function seedCatalog(shopId: string) {
    await migrationPrisma.shopifyProductFact.create({
      data: {
        shopId,
        shopifyGid: PRODUCT,
        title: "Candle",
        handle: "candle",
        tags: [],
        status: "ACTIVE",
        ...live,
      },
    });
    for (const gid of [L1, L2]) {
      await migrationPrisma.shopifyLocationFact.create({
        data: {
          shopId,
          shopifyGid: gid,
          name: gid,
          isActive: true,
          fulfillsOnlineOrders: true,
          shipsInventory: true,
          isFulfillmentService: false,
          hasActiveInventory: true,
          ...live,
        },
      });
    }
    const numbers = Array.from({ length: VARIANTS }, (_, index) => index + 1);
    await migrationPrisma.shopifyVariantFact.createMany({
      data: numbers.map((n) => ({
        shopId,
        shopifyGid: variant(n),
        shopifyProductGid: PRODUCT,
        title: `Scent ${n}`,
        selectedOptions: [],
        priceAmount: "10.00",
        currencyCode: "USD",
        ...live,
      })),
    });
    await migrationPrisma.shopifyInventoryItemFact.createMany({
      data: numbers.map((n) => ({
        shopId,
        shopifyGid: item(n),
        shopifyVariantGid: variant(n),
        tracked: true,
        requiresShipping: true,
        unitCostAmount: "4.00",
        unitCostCurrencyCode: "USD",
        unitCostAccess: "PRESENT",
        ...live,
      })),
    });
    await migrationPrisma.shopifyInventoryLevelFact.createMany({
      data: numbers.flatMap((n) =>
        [L1, L2].map((locationGid) => ({
          shopId,
          inventoryItemGid: item(n),
          locationGid,
          isActive: n <= STOCKED,
          availableQuantity: 5,
          onHandQuantity: 5,
          ...live,
        })),
      ),
    });
  }

  /** No history, and every shop's catalog as it was seeded. */
  async function startOver() {
    await migrationPrisma.dailyStockSnapshot.deleteMany({});
    const seeded = { inventoryItemGid: { in: stockedItems(VARIANTS) } };
    await migrationPrisma.shopifyInventoryLevelFact.updateMany({
      where: seeded,
      data: { availableQuantity: 5, onHandQuantity: 5, isActive: true },
    });
    await migrationPrisma.shopifyInventoryLevelFact.updateMany({
      where: { inventoryItemGid: { in: [item(11), item(12)] } },
      data: { isActive: false },
    });
    await migrationPrisma.shopifyVariantFact.updateMany({
      where: { shopifyProductGid: PRODUCT },
      data: { priceAmount: "10.00" },
    });
    await migrationPrisma.shopifyInventoryItemFact.updateMany({
      where: { shopifyGid: { in: stockedItems(VARIANTS) } },
      data: { unitCostAmount: "4.00" },
    });
    forgetBackInStockForTests();
  }
  const stockedItems = (count: number) =>
    Array.from({ length: count }, (_, index) => item(index + 1));

  const setQuantity = (
    shopId: string,
    n: number,
    locationGid: string,
    available: number | null,
    onHand: number | null = available,
  ) =>
    migrationPrisma.shopifyInventoryLevelFact.updateMany({
      where: { shopId, inventoryItemGid: item(n), locationGid },
      data: { availableQuantity: available, onHandQuantity: onHand },
    });
  const setStocked = (shopId: string, n: number, locationGid: string, isActive: boolean) =>
    migrationPrisma.shopifyInventoryLevelFact.updateMany({
      where: { shopId, inventoryItemGid: item(n), locationGid },
      data: { isActive },
    });
  const setPrice = (shopId: string, n: number, priceAmount: string) =>
    migrationPrisma.shopifyVariantFact.updateMany({
      where: { shopId, shopifyGid: variant(n) },
      data: { priceAmount },
    });

  /**
   * The stock a snapshot taken now has to hold, read straight from the
   * catalog the test seeded: one item per variant, everything live.
   */
  async function stockNow(shopId: string): Promise<Level[]> {
    const [levels, items, variants] = await Promise.all([
      migrationPrisma.shopifyInventoryLevelFact.findMany({
        where: { shopId, isActive: true, inventoryItemGid: { in: stockedItems(VARIANTS) } },
      }),
      migrationPrisma.shopifyInventoryItemFact.findMany({ where: { shopId } }),
      migrationPrisma.shopifyVariantFact.findMany({ where: { shopId } }),
    ]);
    const itemOf = new Map(items.map((row) => [row.shopifyGid, row]));
    const variantOf = new Map(variants.map((row) => [row.shopifyGid, row]));
    return levels
      .map((level): Level => {
        const stockItem = itemOf.get(level.inventoryItemGid)!;
        const sold = variantOf.get(stockItem.shopifyVariantGid!)!;
        return [
          sold.shopifyGid,
          level.locationGid,
          level.availableQuantity,
          level.onHandQuantity,
          stockItem.unitCostAmount?.toString() ?? null,
          sold.priceAmount!.toString(),
        ];
      })
      .sort((a, b) => (a[0] + a[1] < b[0] + b[1] ? -1 : 1));
  }

  /** The stock on a day, as the reports read it. */
  async function stockOn(db: TenantDb, localDate: string): Promise<Level[]> {
    const levels = await loadStockLevelsOn(db, localDate);
    return levels.map((level) => [
      level.variantGid,
      level.locationGid,
      level.available,
      level.onHand,
      level.unitCost?.toString() ?? null,
      level.price.toString(),
    ]);
  }

  const capture = (db: TenantDb, localDate: string, partVariants?: number) =>
    captureStockSnapshot(db, {
      day: day(localDate),
      timeZone: "UTC",
      capturedAt: new Date(`${addLocalDays(localDate, 1)}T00:10:00Z`),
      partVariants,
    });
  const capturePart = (db: TenantDb, localDate: string, partVariants: number) =>
    captureStockSnapshotPart(db, {
      day: day(localDate),
      timeZone: "UTC",
      capturedAt: new Date(`${addLocalDays(localDate, 1)}T00:10:00Z`),
      partVariants,
    });

  type Header = {
    baseLocalDate: string | null;
    partial: boolean;
    resumeAfterVariantGid: string | null;
    levelCount: number;
    rowCount: number;
    onHandTotal: bigint | null;
    unreportedLevelCount: number;
  };
  const headerOf = (db: TenantDb, localDate: string): Promise<Header | null> =>
    db.dailyStockSnapshot.findFirst({
      where: { localDate },
      select: {
        baseLocalDate: true,
        partial: true,
        resumeAfterVariantGid: true,
        levelCount: true,
        rowCount: true,
        onHandTotal: true,
        unreportedLevelCount: true,
      },
    });
  const rowsStoredFor = (db: TenantDb, localDate: string): Promise<number> =>
    db.dailyStockLevel.count({ where: { localDate } });
  const daysOf = async (db: TenantDb) =>
    (
      (await db.dailyStockSnapshot.findMany({
        select: { localDate: true },
        orderBy: { localDate: "asc" },
      })) as Array<{ localDate: string }>
    ).map((row) => row.localDate);

  /** Runs `sql` as the app's database role inside `shopId`'s tenant context. */
  const asRuntime = (shopId: string, sql: string, params: unknown[] = []) =>
    withRuntimePg(async (client) => {
      await client.query("BEGIN");
      try {
        await client.query(`SELECT set_config('stocky.current_shop_id', $1, true)`, [shopId]);
        await client.query(`SELECT set_config('stocky.tenant_context_version', $1, true)`, [
          TENANT_DB_CONTEXT_VERSION,
        ]);
        return await client.query(sql, params);
      } finally {
        await client.query("ROLLBACK");
      }
    });

  beforeAll(async () => {
    const ctx = await resetAndEnforce();
    migrationPrisma = ctx.migrationPrisma;
    await ctx.runtimePrisma.$disconnect();
    const shops = await seedTwoShops(migrationPrisma);
    shopAId = shops.shopA.id;
    shopBId = shops.shopB.id;
    await seedCatalog(shopAId);
    await seedCatalog(shopBId);
  }, 180_000);

  beforeEach(startOver);

  afterAll(async () => {
    await migrationPrisma?.$disconnect();
  });

  describe("what a day stores", () => {
    it("stores the whole stock on the first day and no rows on a day when nothing changed", async () => {
      expect(await capture(dbA(), "2026-03-01")).toEqual({ captured: true, levelCount: 20 });
      expect(await headerOf(dbA(), "2026-03-01")).toEqual({
        baseLocalDate: null,
        partial: false,
        resumeAfterVariantGid: null,
        levelCount: 20,
        rowCount: 20,
        onHandTotal: 100n,
        unreportedLevelCount: 0,
      });

      expect(await capture(dbA(), "2026-03-02")).toEqual({ captured: true, levelCount: 20 });
      expect(await headerOf(dbA(), "2026-03-02")).toEqual({
        baseLocalDate: "2026-03-01",
        partial: false,
        resumeAfterVariantGid: null,
        levelCount: 20,
        rowCount: 0,
        onHandTotal: 100n,
        unreportedLevelCount: 0,
      });
      expect(await rowsStoredFor(dbA(), "2026-03-02")).toBe(0);
      expect(await stockOn(dbA(), "2026-03-02")).toEqual(await stockNow(shopAId));
      expect(await stockOn(dbA(), "2026-03-02")).toHaveLength(20);
    });

    it("stores a level that changed, one that is new and one that is gone, and leaves earlier days as they were", async () => {
      await capture(dbA(), "2026-03-01");
      const first = await stockNow(shopAId);

      await setQuantity(shopAId, 1, L1, 9); // changed quantity
      await setPrice(shopAId, 2, "12.00"); // changed price: both locations
      await setStocked(shopAId, 11, L1, true); // new level
      await setStocked(shopAId, 3, L2, false); // no longer stocked there
      await capture(dbA(), "2026-03-02");
      const second = await stockNow(shopAId);

      expect(await headerOf(dbA(), "2026-03-02")).toMatchObject({
        baseLocalDate: "2026-03-01",
        levelCount: 20,
        rowCount: 5,
        onHandTotal: 104n,
      });
      expect(await stockOn(dbA(), "2026-03-02")).toEqual(second);
      expect(await stockOn(dbA(), "2026-03-01")).toEqual(first);
      // The level that is gone is stored as a row that says so, with the
      // stock it last had; no report lists it.
      expect(
        await dbA().dailyStockLevel.findMany({
          where: { localDate: "2026-03-02", listed: false },
          select: { variantGid: true, locationGid: true, onHandQuantity: true },
        }),
      ).toEqual([{ variantGid: variant(3), locationGid: L2, onHandQuantity: 5 }]);

      // Stocked again with the stock it had; a quantity Shopify stops reporting.
      await setStocked(shopAId, 3, L2, true);
      await setStocked(shopAId, 11, L1, false);
      await setQuantity(shopAId, 4, L1, null);
      await capture(dbA(), "2026-03-03");
      const third = await stockNow(shopAId);

      expect(await headerOf(dbA(), "2026-03-03")).toMatchObject({
        baseLocalDate: "2026-03-01",
        levelCount: 20,
        rowCount: 3,
        onHandTotal: 99n,
        unreportedLevelCount: 1,
      });
      expect(await stockOn(dbA(), "2026-03-03")).toEqual(third);
      expect(await stockOn(dbA(), "2026-03-02")).toEqual(second);
      expect(await stockOn(dbA(), "2026-03-01")).toEqual(first);
    });

    it("keeps each shop's changes to itself when both use the same Shopify ids", async () => {
      await setQuantity(shopBId, 1, L1, 70);
      await capture(dbA(), "2026-03-01");
      await capture(dbB(), "2026-03-01");
      await setQuantity(shopBId, 2, L2, 0);
      await setStocked(shopBId, 5, L1, false);
      await capture(dbA(), "2026-03-02");
      await capture(dbB(), "2026-03-02");

      expect(await rowsStoredFor(dbA(), "2026-03-02")).toBe(0);
      expect(await rowsStoredFor(dbB(), "2026-03-02")).toBe(2);
      expect(await stockOn(dbA(), "2026-03-02")).toEqual(await stockNow(shopAId));
      expect(await stockOn(dbB(), "2026-03-02")).toEqual(await stockNow(shopBId));
      expect(await loadOutOfStockDays(dbA(), "2026-03-01", "2026-03-02")).toEqual([]);
      expect(await loadStockDayTotals(dbB(), "2026-03-01", "2026-03-02")).toEqual([
        { localDate: "2026-03-01", onHand: 165, unreportedLevels: 0 },
        { localDate: "2026-03-02", onHand: 155, unreportedLevels: 0 },
      ]);
      // The app's database role reads no history at all without a shop.
      const unscoped = await withRuntimePg((client) =>
        client.query(`SELECT count(*)::int AS n FROM "DailyStockLevel"`),
      );
      expect(unscoped.rows[0].n).toBe(0);
    });
  });

  describe("when a new full copy is made", () => {
    it("makes one after 90 days", async () => {
      const first = "2026-03-01";
      const lastOfChanges = addLocalDays(first, FULL_COPY_EVERY_DAYS - 1);
      const nextFullCopy = addLocalDays(first, FULL_COPY_EVERY_DAYS);
      await capture(dbA(), first);
      await setQuantity(shopAId, 1, L1, 1);
      await capture(dbA(), lastOfChanges);
      await capture(dbA(), nextFullCopy);

      expect(await headerOf(dbA(), lastOfChanges)).toMatchObject({
        baseLocalDate: first,
        rowCount: 1,
      });
      expect(await headerOf(dbA(), nextFullCopy)).toMatchObject({
        baseLocalDate: null,
        rowCount: 20,
      });
      expect(await stockOn(dbA(), nextFullCopy)).toEqual(await stockNow(shopAId));
    });

    it("makes one as soon as the changes since the last add up to its size", async () => {
      await capture(dbA(), "2026-03-01");
      const changeLevels = async (variants: number[], quantity: number) => {
        for (const n of variants) {
          await setQuantity(shopAId, n, L1, quantity);
          await setQuantity(shopAId, n, L2, quantity);
        }
      };
      await changeLevels([1, 2, 3, 4, 5], 6); // 10 rows
      await capture(dbA(), "2026-03-02");
      await changeLevels([1, 2, 3, 4], 7); // 8 rows
      await setQuantity(shopAId, 5, L1, 7); // 1 row: 19 so far
      await capture(dbA(), "2026-03-03");
      await setQuantity(shopAId, 5, L2, 7); // 1 row: 20, the full copy's size
      await capture(dbA(), "2026-03-04");
      await capture(dbA(), "2026-03-05");

      expect(
        await Promise.all(
          ["2026-03-02", "2026-03-03", "2026-03-04", "2026-03-05"].map(async (date) => {
            const header = await headerOf(dbA(), date);
            return [header?.baseLocalDate, header?.rowCount];
          }),
        ),
      ).toEqual([
        ["2026-03-01", 10],
        ["2026-03-01", 9],
        ["2026-03-01", 1],
        // Nothing changed that day; it is a full copy because reading through
        // more changes than a full copy holds would cost more than it saves.
        [null, 20],
      ]);
      expect(await stockOn(dbA(), "2026-03-05")).toEqual(await stockNow(shopAId));
    });
  });

  describe("a day written in parts", () => {
    it("is not in the history until its last part is stored, and goes on after an interruption", async () => {
      // Twelve variants, three to a part: four parts.
      expect(await capture(dbA(), "2026-03-01", 3)).toEqual({ captured: true, levelCount: 20 });
      const first = await stockNow(shopAId);
      expect(await stockOn(dbA(), "2026-03-01")).toEqual(first);

      await setQuantity(shopAId, 2, L1, 0);
      await setQuantity(shopAId, 2, L2, 0);
      await setQuantity(shopAId, 8, L2, 1);
      expect(await capturePart(dbA(), "2026-03-02", 3)).toEqual({ status: "more" });

      // The run stops here. The day has a part of its rows and is no history.
      expect(await headerOf(dbA(), "2026-03-02")).toMatchObject({
        partial: true,
        resumeAfterVariantGid: variant(3),
        rowCount: 2,
      });
      expect(await hasStockSnapshot(dbA(), "2026-03-02")).toBe(false);
      expect(await stockOn(dbA(), "2026-03-02")).toEqual([]);
      expect(
        (await loadStockSnapshotDays(dbA(), "2026-03-01", "2026-03-02")).map((d) => d.localDate),
      ).toEqual(["2026-03-01"]);
      expect(
        (await loadStockDayTotals(dbA(), "2026-03-01", "2026-03-02")).map((d) => d.localDate),
      ).toEqual(["2026-03-01"]);
      expect(await loadOutOfStockDays(dbA(), "2026-03-01", "2026-03-02")).toEqual([]);
      expect(
        await loadTrackedDayCounts(dbA(), "2026-03-01", "2026-03-02", [variant(2)]),
      ).toEqual(new Map([[variant(2), 1]]));
      expect(await loadBackInStock(dbA(), "2026-03-08")).toBeNull();

      // Stock moves before the next run: a part takes the levels as they are
      // when it is stored, so the part already stored keeps what it read.
      await setQuantity(shopAId, 1, L1, 44);
      await setQuantity(shopAId, 12, L1, 3);
      await setStocked(shopAId, 12, L1, true);
      const expected = (await stockNow(shopAId)).map((level): Level =>
        level[0] === variant(1) && level[1] === L1
          ? [level[0], level[1], 5, 5, level[4], level[5]]
          : level,
      );

      expect(await capture(dbA(), "2026-03-02", 3)).toEqual({ captured: true, levelCount: 21 });
      expect(await headerOf(dbA(), "2026-03-02")).toEqual({
        baseLocalDate: "2026-03-01",
        partial: false,
        resumeAfterVariantGid: null,
        levelCount: 21,
        rowCount: 4,
        onHandTotal: 89n,
        unreportedLevelCount: 0,
      });
      expect(await stockOn(dbA(), "2026-03-02")).toEqual(expected);
      expect(await stockOn(dbA(), "2026-03-01")).toEqual(first);
      expect(await loadOutOfStockDays(dbA(), "2026-03-01", "2026-03-02")).toEqual([
        { variantGid: variant(2), localDate: "2026-03-02" },
      ]);
    });

    it("stores each part once when several workers capture the same day", async () => {
      await capture(dbA(), "2026-03-01", 2);
      await setQuantity(shopAId, 3, L1, 0);
      await setQuantity(shopAId, 9, L2, 8);
      await setStocked(shopAId, 6, L1, false);

      const results = await Promise.all(
        [dbA(), dbA(), dbA(), dbA()].map((db) => capture(db, "2026-03-02", 2)),
      );

      expect(results.filter((result) => result.captured)).toEqual([
        { captured: true, levelCount: 19 },
      ]);
      expect(await rowsStoredFor(dbA(), "2026-03-02")).toBe(3);
      expect(await headerOf(dbA(), "2026-03-02")).toMatchObject({
        partial: false,
        rowCount: 3,
        levelCount: 19,
      });
      expect(await stockOn(dbA(), "2026-03-02")).toEqual(await stockNow(shopAId));
    });

    it("drops a day that was never finished when the next day is captured", async () => {
      await capture(dbA(), "2026-03-01");
      await setQuantity(shopAId, 1, L1, 2);
      await capturePart(dbA(), "2026-03-02", 3);
      await setQuantity(shopAId, 7, L2, 3);

      expect(await capture(dbA(), "2026-03-03")).toEqual({ captured: true, levelCount: 20 });

      expect(await daysOf(dbA())).toEqual(["2026-03-01", "2026-03-03"]);
      expect(await rowsStoredFor(dbA(), "2026-03-02")).toBe(0);
      expect(await headerOf(dbA(), "2026-03-03")).toMatchObject({
        baseLocalDate: "2026-03-01",
        rowCount: 2,
      });
      expect(await stockOn(dbA(), "2026-03-03")).toEqual(await stockNow(shopAId));
    });

    it("does not add a day older than one that is captured or under way", async () => {
      await capture(dbA(), "2026-03-01");
      await capture(dbA(), "2026-03-04");
      expect(await capture(dbA(), "2026-03-02")).toEqual({ captured: false });

      await setQuantity(shopAId, 1, L1, 2);
      await capturePart(dbA(), "2026-03-06", 3);
      expect(await capture(dbA(), "2026-03-05")).toEqual({ captured: false });

      expect(await daysOf(dbA())).toEqual(["2026-03-01", "2026-03-04", "2026-03-06"]);
      // The day under way is untouched and finishes.
      expect(await capture(dbA(), "2026-03-06", 3)).toEqual({ captured: true, levelCount: 20 });
      expect(await stockOn(dbA(), "2026-03-06")).toEqual(await stockNow(shopAId));
    });

    it("starts a shop's days one after the other, and another shop's day meanwhile", async () => {
      await capture(dbA(), "2026-03-01");
      await withMigrationPg(async (client) => {
        // Stands for a day of shop A whose start has not been committed yet.
        await client.query("BEGIN");
        await client.query(
          "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
          [DAY_START_LOCK + shopAId],
        );
        let finished = false;
        const waiting = capture(dbA(), "2026-03-02").finally(() => {
          finished = true;
        });

        expect(await capture(dbB(), "2026-03-02")).toEqual({ captured: true, levelCount: 20 });
        expect(finished).toBe(false);
        expect(await headerOf(dbA(), "2026-03-02")).toBeNull();

        await client.query("COMMIT");
        expect(await waiting).toEqual({ captured: true, levelCount: 20 });
      });
      expect(await daysOf(dbA())).toEqual(["2026-03-01", "2026-03-02"]);
    });
  });

  describe("history is written once", () => {
    it("lets a day's header change only while its parts are being written, and never what identifies it", async () => {
      await capture(dbA(), "2026-03-01");
      await setQuantity(shopAId, 1, L1, 2);
      await capturePart(dbA(), "2026-03-02", 3);
      const update = (set: string, localDate: string) =>
        asRuntime(
          shopAId,
          `UPDATE "DailyStockSnapshot" SET ${set} WHERE "localDate" = $1`,
          [localDate],
        );

      for (const set of [
        `"localDate" = '2026-03-09'`,
        `"baseLocalDate" = NULL`,
        `"timeZone" = 'Pacific/Auckland'`,
        `"dayEndedAt" = now()`,
        `"createdAt" = now()`,
        `"id" = 'another-id'`,
      ]) {
        await expect(update(set, "2026-03-02")).rejects.toThrow(/daily_stock_history_immutable/);
      }
      // What a part moves forward is allowed, on the day under way only.
      expect((await update(`"rowCount" = "rowCount" + 1`, "2026-03-02")).rowCount).toBe(1);
      await expect(update(`"rowCount" = "rowCount" + 1`, "2026-03-01")).rejects.toThrow(
        /daily_stock_history_immutable/,
      );
      // A stored level never changes, whatever its day's state.
      await expect(
        asRuntime(shopAId, `UPDATE "DailyStockLevel" SET "onHandQuantity" = 0`),
      ).rejects.toThrow(/daily_stock_history_immutable/);

      await capture(dbA(), "2026-03-02", 3);
      for (const set of [`"partial" = true`, `"resumeAfterVariantGid" = 'x'`, `"levelCount" = 0`]) {
        await expect(update(set, "2026-03-02")).rejects.toThrow(/daily_stock_history_immutable/);
      }
      await expect(
        migrationPrisma.dailyStockSnapshot.updateMany({ data: { partial: true } }),
      ).rejects.toThrow(/daily_stock_history_immutable/);
    });
  });

  describe("retention", () => {
    /** The newest day for which `localDate` is the oldest one kept. */
    const newestKeeping = (localDate: string) => addLocalDays(localDate, RETENTION_DAYS - 1);

    it("keeps a full copy for as long as a kept day builds on it, then removes it with its days", async () => {
      const [fullCopy, changes, nextFullCopy, nextChanges] = [
        "2025-01-01",
        "2025-02-01",
        "2025-04-05",
        "2025-05-01",
      ];
      await capture(dbA(), fullCopy);
      await setQuantity(shopAId, 1, L1, 2);
      await capture(dbA(), changes);
      const stockOfChanges = await stockNow(shopAId);
      await setQuantity(shopAId, 2, L1, 3);
      await capture(dbA(), nextFullCopy);
      await setQuantity(shopAId, 3, L1, 4);
      await capture(dbA(), nextChanges);
      const stockOfNextChanges = await stockNow(shopAId);
      expect(await headerOf(dbA(), nextFullCopy)).toMatchObject({ baseLocalDate: null });
      expect(await headerOf(dbA(), nextChanges)).toMatchObject({ baseLocalDate: nextFullCopy });

      // The full copy itself is past the 400 days; the day that builds on it is not.
      expect(await pruneStockSnapshots(dbA(), newestKeeping("2025-01-15"))).toBe(0);
      expect(await stockOn(dbA(), changes)).toEqual(stockOfChanges);

      expect(await pruneStockSnapshots(dbA(), newestKeeping("2025-02-02"))).toBe(2);
      expect(await daysOf(dbA())).toEqual([nextFullCopy, nextChanges]);
      expect(await dbA().dailyStockLevel.count({ where: { localDate: { lt: nextFullCopy } } })).toBe(0);

      expect(await pruneStockSnapshots(dbA(), newestKeeping("2025-04-20"))).toBe(0);
      expect(await stockOn(dbA(), nextChanges)).toEqual(stockOfNextChanges);
      // Another shop's history is not this shop's to prune.
      expect(await pruneStockSnapshots(dbB(), newestKeeping("2025-04-20"))).toBe(0);
    });

    it("removes at most 120 days in one run, newest first, and the rest on the next run", async () => {
      const oldDays = Array.from({ length: 130 }, (_, index) =>
        addLocalDays("2024-01-01", index),
      );
      await migrationPrisma.dailyStockSnapshot.createMany({
        data: oldDays.map((localDate) => ({
          shopId: shopAId,
          localDate,
          timeZone: "UTC",
          dayEndedAt: new Date(`${localDate}T23:00:00Z`),
          capturedAt: new Date(`${localDate}T23:10:00Z`),
          levelCount: 0,
        })),
      });
      await capture(dbA(), "2026-03-01");

      expect(await pruneStockSnapshots(dbA(), "2026-03-01")).toBe(120);
      expect(await daysOf(dbA())).toEqual([...oldDays.slice(0, 10), "2026-03-01"]);
      expect(await pruneStockSnapshots(dbA(), "2026-03-01")).toBe(10);
      expect(await pruneStockSnapshots(dbA(), "2026-03-01")).toBe(0);
      expect(await daysOf(dbA())).toEqual(["2026-03-01"]);
    });
  });

  describe("what the reports read", () => {
    /** Captured days and the stock each one closed with. */
    const history = new Map<string, Level[]>();
    const DAYS = ["2026-03-01", "2026-03-02", "2026-03-03", "2026-03-04", "2026-03-06"];

    async function captureAndRemember(localDate: string) {
      await capture(dbA(), localDate, 5);
      history.set(localDate, await stockNow(shopAId));
    }

    /** Per variant on a day: whether it was listed, and whether it had no stock anywhere. */
    function variantsOn(localDate: string) {
      const byVariant = new Map<string, Array<number | null>>();
      for (const [variantGid, , available] of history.get(localDate)!) {
        byVariant.set(variantGid, [...(byVariant.get(variantGid) ?? []), available]);
      }
      return [...byVariant].map(([variantGid, quantities]) => ({
        variantGid,
        outOfStock: quantities.every((quantity) => quantity !== null && quantity <= 0),
        inStock: quantities.some((quantity) => quantity !== null && quantity > 0),
      }));
    }

    beforeEach(async () => {
      history.clear();
      await setQuantity(shopAId, 1, L1, 0);
      await setQuantity(shopAId, 1, L2, 0); // out of stock
      await setQuantity(shopAId, 2, L1, 0); // stock at the other location
      await setQuantity(shopAId, 3, L1, 0);
      await setQuantity(shopAId, 3, L2, null); // unknown
      await setQuantity(shopAId, 4, L1, -1);
      await setQuantity(shopAId, 4, L2, 0); // out of stock
      await captureAndRemember(DAYS[0]);

      await setQuantity(shopAId, 1, L1, 2); // back in stock
      await setQuantity(shopAId, 2, L2, 0); // out of stock now
      await setStocked(shopAId, 5, L1, false);
      await setStocked(shopAId, 5, L2, false); // no longer tracked
      await setQuantity(shopAId, 11, L1, 0);
      await setStocked(shopAId, 11, L1, true); // new, with no stock
      await captureAndRemember(DAYS[1]);

      await captureAndRemember(DAYS[2]); // nothing changed

      await setQuantity(shopAId, 5, L1, 0);
      await setStocked(shopAId, 5, L1, true); // tracked again, at one location
      await setQuantity(shopAId, 3, L2, 0); // known now: out of stock
      await setQuantity(shopAId, 1, L1, 0); // out of stock again
      await captureAndRemember(DAYS[3]);

      // 5 March is not captured.
      await setQuantity(shopAId, 2, L2, 4);
      await setQuantity(shopAId, 4, L1, 6);
      await captureAndRemember(DAYS[4]);
    });

    it("lists the stock, the totals and the captured days of every day", async () => {
      for (const localDate of DAYS) {
        expect(await stockOn(dbA(), localDate)).toEqual(history.get(localDate));
      }
      expect(await stockOn(dbA(), "2026-03-05")).toEqual([]);

      expect(await loadStockDayTotals(dbA(), DAYS[0], DAYS[4])).toEqual(
        DAYS.map((localDate) => {
          const onHand = history.get(localDate)!.map((level) => level[3]);
          return {
            localDate,
            onHand: onHand.reduce<number>((sum, quantity) => sum + (quantity ?? 0), 0),
            unreportedLevels: onHand.filter((quantity) => quantity === null).length,
          };
        }),
      );
      expect(
        (await loadStockSnapshotDays(dbA(), DAYS[0], DAYS[4])).map((d) => [d.localDate, d.levelCount]),
      ).toEqual(DAYS.map((localDate) => [localDate, history.get(localDate)!.length]));
      expect(await loadFirstStockSnapshotDate(dbA())).toBe(DAYS[0]);
      // All but the first are days of changes.
      expect(await rowsStoredFor(dbA(), DAYS[2])).toBe(0);
      expect((await headerOf(dbA(), DAYS[4]))?.baseLocalDate).toBe(DAYS[0]);
    });

    it("finds the out-of-stock days and the tracked days, for the whole range and from a day in the middle", async () => {
      const outOfStockDays = (days: string[]) =>
        days
          .flatMap((localDate) =>
            variantsOn(localDate)
              .filter((stock) => stock.outOfStock)
              .map((stock) => ({ variantGid: stock.variantGid, localDate })),
          )
          .sort((a, b) => (a.variantGid + a.localDate < b.variantGid + b.localDate ? -1 : 1));
      const trackedDays = (days: string[]) => {
        const counts = new Map<string, number>();
        for (const localDate of days) {
          for (const { variantGid } of variantsOn(localDate)) {
            counts.set(variantGid, (counts.get(variantGid) ?? 0) + 1);
          }
        }
        return counts;
      };
      const all = Array.from({ length: VARIANTS }, (_, index) => variant(index + 1));

      expect(await loadOutOfStockDays(dbA(), DAYS[0], DAYS[4])).toEqual(outOfStockDays(DAYS));
      expect(await loadOutOfStockDays(dbA(), DAYS[2], DAYS[3])).toEqual(
        outOfStockDays([DAYS[2], DAYS[3]]),
      );
      // Sanity: the fixture has out-of-stock days that come and go.
      expect(outOfStockDays(DAYS).filter((d) => d.variantGid === variant(1))).toEqual([
        { variantGid: variant(1), localDate: DAYS[0] },
        { variantGid: variant(1), localDate: DAYS[3] },
        { variantGid: variant(1), localDate: DAYS[4] },
      ]);

      const tracked = new Map([...trackedDays(DAYS)].sort());
      expect(new Map([...(await loadTrackedDayCounts(dbA(), DAYS[0], DAYS[4], all))].sort())).toEqual(
        tracked,
      );
      expect(tracked.get(variant(5))).toBe(3);
      expect(tracked.has(variant(12))).toBe(false);
      // Asked for more variants than are looked up by id: the same answer.
      const many = [...all, ...Array.from({ length: 600 }, (_, n) => variant(5000 + n))];
      expect(
        new Map([...(await loadTrackedDayCounts(dbA(), DAYS[0], DAYS[4], many))].sort()),
      ).toEqual(tracked);
      expect(
        new Map([...(await loadTrackedDayCounts(dbA(), DAYS[1], DAYS[3], all))].sort()),
      ).toEqual(new Map([...trackedDays(DAYS.slice(1, 4))].sort()));
    });

    it("counts the items back in stock between two days of changes", async () => {
      // A week before 9 March is 2 March; the latest captured day is 6 March.
      const outBefore = variantsOn(DAYS[1]).filter((stock) => stock.outOfStock);
      const inStockNow = new Set(
        variantsOn(DAYS[4])
          .filter((stock) => stock.inStock)
          .map((stock) => stock.variantGid),
      );
      const expected = outBefore.filter((stock) => inStockNow.has(stock.variantGid)).length;

      expect(expected).toBe(2);
      expect(await loadBackInStock(dbA(), "2026-03-09")).toEqual({
        count: expected,
        from: DAYS[1],
        to: DAYS[4],
      });
    });
  });

  describe("a range with several full copies", () => {
    it("is read in pages that count the rows of every day, not of one", async () => {
      const dates = ["2026-03-01", "2026-03-02", "2026-03-03", "2026-03-04", "2026-03-05"];
      // Every level moves every day, so every other day is a full copy.
      for (const [index, localDate] of dates.entries()) {
        for (let n = 1; n <= STOCKED; n += 1) {
          await setQuantity(shopAId, n, L1, index + 1);
          await setQuantity(shopAId, n, L2, index + 1);
        }
        await capture(dbA(), localDate);
      }
      const days = await loadHistoryDays(dbA(), dates[0], dates[4]);
      expect(days.map((each) => [each.fullCopy, each.rowCount])).toEqual([
        [true, 20],
        [false, 20],
        [true, 20],
        [false, 20],
        [true, 20],
      ]);

      const pageRows = 20;
      const pages: number[] = [];
      await forEachVariantPage(
        dbA(),
        days,
        async (tx, variants) => {
          const [page] = await tx.$queryRaw<{ rows: number }>`
            SELECT count(*)::int AS "rows"
            FROM "DailyStockLevel"
            WHERE "shopId" = ${shopAId}
              AND "localDate" = ANY(${dates}::text[])
              AND ${variants}
          `;
          pages.push(page.rows);
        },
        pageRows,
      );

      expect(pages.reduce((sum, rows) => sum + rows, 0)).toBe(100);
      expect(Math.max(...pages)).toBeLessThanOrEqual(pageRows);
      expect(await loadOutOfStockDays(dbA(), dates[0], dates[4])).toEqual([]);
      expect(await loadTrackedDayCounts(dbA(), dates[0], dates[4], [variant(1), variant(11)])).toEqual(
        new Map([[variant(1), 5]]),
      );
    });
  });

  describe("days stored before the change", () => {
    const HISTORY_TABLES = ["DailyStockSnapshot", "DailyStockLevel"];
    const OWNER = "stocky_history_owner_test";

    const forcedTables = (client: Client) =>
      client
        .query<{ relname: string }>(
          `SELECT relname FROM pg_class
           WHERE relname = ANY($1) AND relrowsecurity AND relforcerowsecurity
           ORDER BY relname`,
          [HISTORY_TABLES],
        )
        .then((result) => result.rows.map((row) => row.relname));

    /**
     * Runs `sql` the way a release does: as the owner of the two tables, a
     * role that is neither a superuser nor exempt from row security, with
     * the policies and forced row security of full enforcement in place.
     */
    async function asMigrationOwner(sql: string): Promise<void> {
      await withMigrationPg(async (client) => {
        const {
          rows: [{ owner }],
        } = await client.query<{ owner: string }>(
          `SELECT pg_get_userbyid(relowner) AS owner FROM pg_class WHERE relname = $1`,
          [HISTORY_TABLES[0]],
        );
        expect(await forcedTables(client)).toEqual(["DailyStockLevel", "DailyStockSnapshot"]);
        await client.query(`DROP ROLE IF EXISTS ${OWNER}`);
        await client.query(`CREATE ROLE ${OWNER} NOSUPERUSER NOBYPASSRLS NOLOGIN`);
        try {
          for (const table of HISTORY_TABLES) {
            await client.query(`ALTER TABLE "${table}" OWNER TO ${OWNER}`);
          }
          await client.query(`SET ROLE ${OWNER}`);
          await client.query(sql);
        } finally {
          await client.query("ROLLBACK").catch(() => undefined);
          await client.query("RESET ROLE");
          for (const table of HISTORY_TABLES) {
            await client.query(`ALTER TABLE "${table}" OWNER TO "${owner}"`);
          }
          await client.query(`DROP ROLE ${OWNER}`);
        }
        // Row security is forced again once the statements are through.
        expect(await forcedTables(client)).toEqual(["DailyStockLevel", "DailyStockSnapshot"]);
      });
    }

    it("get their totals from the migration and are built on by the days after", async () => {
      // A day as the earlier code stored it: every level, no totals.
      const legacy = "2026-02-27";
      const stock = await stockNow(shopAId);
      await migrationPrisma.dailyStockSnapshot.create({
        data: {
          shopId: shopAId,
          localDate: legacy,
          timeZone: "UTC",
          dayEndedAt: new Date("2026-02-28T00:00:00Z"),
          capturedAt: new Date("2026-02-28T00:10:00Z"),
          levelCount: stock.length + 1,
        },
      });
      await migrationPrisma.dailyStockLevel.createMany({
        data: [
          ...stock.map(([variantGid, locationGid, available, onHand, cost, price]) => ({
            shopId: shopAId,
            localDate: legacy,
            variantGid,
            locationGid,
            availableQuantity: available,
            onHandQuantity: onHand,
            unitCostAmount: cost,
            unitCostCurrencyCode: "USD",
            priceAmount: price,
            priceCurrencyCode: "USD",
          })),
          {
            shopId: shopAId,
            localDate: legacy,
            variantGid: variant(12),
            locationGid: L2,
            availableQuantity: null,
            onHandQuantity: null,
            priceAmount: "10.00",
            priceCurrencyCode: "USD",
          },
        ],
      });

      // What the migration runs over the days already stored.
      const migration = readFileSync(
        join(
          process.cwd(),
          "prisma/migrations/20261223130000_daily_stock_history_changes/migration.sql",
        ),
        "utf8",
      );
      const from = migration.indexOf("DO $totals$");
      const to = migration.indexOf("$totals$;") + "$totals$;".length;
      expect(from).toBeGreaterThan(0);
      expect(to).toBeGreaterThan(from);
      await asMigrationOwner(migration.slice(from, to));

      expect(await headerOf(dbA(), legacy)).toEqual({
        baseLocalDate: null,
        partial: false,
        resumeAfterVariantGid: null,
        levelCount: 21,
        rowCount: 21,
        onHandTotal: 100n,
        unreportedLevelCount: 1,
      });
      expect(await loadStockDayTotals(dbA(), legacy, legacy)).toEqual([
        { localDate: legacy, onHand: 100, unreportedLevels: 1 },
      ]);
      expect(await stockOn(dbA(), legacy)).toHaveLength(21);
      // The guard is back on.
      await expect(
        migrationPrisma.dailyStockSnapshot.updateMany({ data: { rowCount: 0 } }),
      ).rejects.toThrow(/daily_stock_history_immutable/);

      // The next day is stored as changes to the old day: the level the
      // catalog no longer lists goes, one quantity changes.
      await setQuantity(shopAId, 6, L2, 1);
      expect(await capture(dbA(), "2026-02-28")).toEqual({ captured: true, levelCount: 20 });
      expect(await headerOf(dbA(), "2026-02-28")).toMatchObject({
        baseLocalDate: legacy,
        rowCount: 2,
      });
      expect(await stockOn(dbA(), "2026-02-28")).toEqual(await stockNow(shopAId));
      expect(await stockOn(dbA(), legacy)).toHaveLength(21);
    });

    it("can be gone back to: the documented step removes the days of changes and keeps the full copies", async () => {
      await capture(dbA(), "2026-03-01");
      await setQuantity(shopAId, 1, L1, 2);
      await capture(dbA(), "2026-03-02");
      await capture(dbB(), "2026-03-01");
      await setQuantity(shopBId, 1, L1, 2);
      await capturePart(dbB(), "2026-03-02", 3);
      const fullCopy = await stockOn(dbA(), "2026-03-01");

      const document = readFileSync(
        join(process.cwd(), "docs/reports/DAILY_STOCK_SNAPSHOTS.md"),
        "utf8",
      );
      const steps = /## Rolling back[\s\S]*?```sql\n([\s\S]*?)```/.exec(document)?.[1];
      expect(steps).toContain('DELETE FROM "DailyStockSnapshot"');
      await asMigrationOwner(steps!);

      expect(await daysOf(dbA())).toEqual(["2026-03-01"]);
      expect(await daysOf(dbB())).toEqual(["2026-03-01"]);
      expect(await rowsStoredFor(dbA(), "2026-03-02")).toBe(0);
      expect(await rowsStoredFor(dbB(), "2026-03-02")).toBe(0);
      expect(await stockOn(dbA(), "2026-03-01")).toEqual(fullCopy);
    });
  });

  describe("a large catalog", () => {
    const LOCATIONS = 5;
    const bigVariant = (n: number) => `gid://shopify/ProductVariant/${500_000 + n}`;

    const bigItem = (n: number) => `gid://shopify/InventoryItem/${500_000 + n}`;
    const bigLocation = (n: number) => `gid://shopify/Location/${900 + n}`;
    const LOCATION_NUMBERS = Array.from({ length: LOCATIONS }, (_, index) => index + 1);

    let seeded = 0;

    /** Gives shop B `variants` more variants, each stocked at five locations. */
    async function seedLargeCatalog(variants: number) {
      const from = seeded + 1;
      const to = variants;
      seeded = Math.max(seeded, variants);
      // Every level back to five units, whatever an earlier test received.
      await migrationPrisma.shopifyInventoryLevelFact.updateMany({
        where: { shopId: shopBId },
        data: { availableQuantity: 5, onHandQuantity: 5 },
      });
      if (from === 1) {
        await migrationPrisma.shopifyLocationFact.createMany({
          data: LOCATION_NUMBERS.map((l) => ({
            shopId: shopBId,
            shopifyGid: bigLocation(l),
            name: `Shop ${l}`,
            isActive: true,
            fulfillsOnlineOrders: true,
            shipsInventory: true,
            isFulfillmentService: false,
            hasActiveInventory: true,
            ...live,
          })),
        });
      }
      for (let first = from; first <= to; first += 1_000) {
        const numbers = Array.from(
          { length: Math.min(1_000, to - first + 1) },
          (_, index) => first + index,
        );
        await migrationPrisma.shopifyVariantFact.createMany({
          data: numbers.map((n) => ({
            shopId: shopBId,
            shopifyGid: bigVariant(n),
            shopifyProductGid: PRODUCT,
            title: `Variant ${n}`,
            selectedOptions: [],
            priceAmount: "10.00",
            currencyCode: "USD",
            ...live,
          })),
        });
        await migrationPrisma.shopifyInventoryItemFact.createMany({
          data: numbers.map((n) => ({
            shopId: shopBId,
            shopifyGid: bigItem(n),
            shopifyVariantGid: bigVariant(n),
            tracked: true,
            requiresShipping: true,
            unitCostAmount: "4.00",
            unitCostCurrencyCode: "USD",
            unitCostAccess: "PRESENT",
            ...live,
          })),
        });
        await migrationPrisma.shopifyInventoryLevelFact.createMany({
          data: numbers.flatMap((n) =>
            LOCATION_NUMBERS.map((l) => ({
              shopId: shopBId,
              inventoryItemGid: bigItem(n),
              locationGid: bigLocation(l),
              isActive: true,
              availableQuantity: 5,
              onHandQuantity: 5,
              ...live,
            })),
          ),
        });
      }
    }

    /**
     * Adds one unit to `count` levels: one location, every `step`th variant,
     * and other variants on every `turn`.
     */
    const receiveStock = (turn: number, variants: number, count: number, step = 1) =>
      withMigrationPg((client) =>
        client.query(
          `UPDATE "ShopifyInventoryLevelFact"
           SET "availableQuantity" = "availableQuantity" + 1,
               "onHandQuantity" = "onHandQuantity" + 1
           WHERE "shopId" = $1
             AND "locationGid" = $2
             AND "inventoryItemGid" IN (
               SELECT 'gid://shopify/InventoryItem/' || (500001 + ($3::int + i * $4::int) % $5::int)
               FROM generate_series(0, $6::int - 1) AS i
             )`,
          [shopBId, bigLocation(1 + (turn % LOCATIONS)), turn * count, step, variants, count],
        ),
      );

    const bytesStored = async (): Promise<number> => {
      const [size] = await migrationPrisma.$queryRaw<Array<{ bytes: bigint }>>`
        SELECT pg_total_relation_size('"DailyStockLevel"') AS bytes`;
      return Number(size.bytes);
    };

    it("takes a year of days in a small part of the room a full copy of every day would take", async () => {
      // 600 variants at 5 locations, plus the 20 seeded levels; 2% of the
      // levels move every day.
      const variants = 600;
      const levels = variants * LOCATIONS + 20;
      await seedLargeCatalog(variants);
      await migrationPrisma.$executeRawUnsafe(`VACUUM FULL "DailyStockLevel"`);
      const empty = await bytesStored();

      const first = "2025-01-01";
      expect(await capture(dbB(), first)).toEqual({ captured: true, levelCount: levels });
      const oneFullCopy = (await bytesStored()) - empty;
      for (let turn = 1; turn < 365; turn += 1) {
        await receiveStock(turn, variants, 60);
        await capture(dbB(), addLocalDays(first, turn));
      }
      const year = (await bytesStored()) - empty;

      const fullCopies = await dbB().dailyStockSnapshot.count({ where: { baseLocalDate: null } });
      const rows = await dbB().dailyStockLevel.count({});
      // 60 of 3,020 levels a day reach a full copy's size after 51 days.
      expect(fullCopies).toBe(8);
      expect(rows).toBe(fullCopies * levels + (365 - fullCopies) * 60);
      // Bytes per variant, location and year.
      const perLevelYear = year / levels;
      expect(perLevelYear).toBeLessThan(12_000);
      expect(year).toBeLessThan(0.05 * 365 * oneFullCopy);
      // A day near the end of a run of changes reads as the catalog stood.
      const lateDay = await loadStockLevelsOn(dbB(), addLocalDays(first, 363));
      expect(lateDay).toHaveLength(levels);
      expect(lateDay.reduce((sum, level) => sum + (level.onHand ?? 0), 0)).toBe(
        levels * 5 + 363 * 60,
      );
    }, 300_000);

    it("captures 30,000 levels in parts of the size production uses, and goes on after it is cut off", async () => {
      const variants = 6_000;
      const levels = variants * LOCATIONS + 20;
      await seedLargeCatalog(variants);
      // Stock moves in every part of the catalog, and one variant leaves it.
      await capture(dbB(), "2026-03-01");
      await receiveStock(1, variants, 300, 20);
      await migrationPrisma.shopifyInventoryItemFact.updateMany({
        where: { shopId: shopBId, shopifyGid: bigItem(5_000) },
        data: { tracked: false },
      });
      expect(await rowsStoredFor(dbB(), "2026-03-01")).toBe(levels);

      const input = {
        day: day("2026-03-02"),
        timeZone: "UTC",
        capturedAt: new Date("2026-03-03T00:10:00Z"),
      };
      expect(await captureStockSnapshotPart(dbB(), input)).toEqual({ status: "more" });
      expect(await headerOf(dbB(), "2026-03-02")).toMatchObject({
        partial: true,
        // The seeded twelve sort before the generated ones.
        resumeAfterVariantGid: bigVariant(CAPTURE_PART_VARIANTS - 12),
      });
      expect(await loadStockLevelsOn(dbB(), "2026-03-02")).toEqual([]);
      // The run stops here; the next one stores the two parts that are left.
      expect(await captureStockSnapshotPart(dbB(), input)).toEqual({ status: "more" });
      expect(await captureStockSnapshot(dbB(), input)).toEqual({
        captured: true,
        levelCount: levels - LOCATIONS,
      });

      expect(await headerOf(dbB(), "2026-03-02")).toMatchObject({
        baseLocalDate: "2026-03-01",
        partial: false,
        rowCount: 300 + LOCATIONS,
        levelCount: levels - LOCATIONS,
        onHandTotal: BigInt((levels - LOCATIONS) * 5 + 300),
      });
      const stock = await loadStockLevelsOn(dbB(), "2026-03-02");
      expect(stock).toHaveLength(levels - LOCATIONS);
      expect(stock.some((level) => level.variantGid === bigVariant(5_000))).toBe(false);
      expect(stock.reduce((sum, level) => sum + (level.onHand ?? 0), 0)).toBe(
        (levels - LOCATIONS) * 5 + 300,
      );
      expect(await loadStockLevelsOn(dbB(), "2026-03-01")).toHaveLength(levels);
    }, 300_000);
  });
});
