/**
 * Suggested transfers (F-083) against PostgreSQL 16 with RLS applied: what a
 * location is short of, where the units can come from, what open transfers
 * already bring or take, and the draft that is started from a suggestion.
 * The arithmetic of one suggestion is covered in
 * app/services/transfer-suggestions.test.ts.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PrismaClient } from "@prisma/client";
import type { InventoryActor } from "../../../app/services/inventory-writes/types";
import {
  NOTHING_SUGGESTED_MESSAGE,
  UNKNOWN_DESTINATION_MESSAGE,
  readTransferSuggestions,
  startSuggestedTransfer,
  type TransferSuggestionsRead,
} from "../../../app/services/transfers/transfer-suggestions.server";
import { groupSuggestionsBySource } from "../../../app/services/transfers/transfer-suggestions";
import {
  addTransferLine,
  createTransfer,
} from "../../../app/services/transfers/transfer.server";
import { resolveAuthorityAfterVerifiedAuth } from "../../../app/tenant/bootstrap.server";
import {
  createTenantDb,
  type TenantDb,
} from "../../../app/tenant/tenant-db.server";
import { item, location } from "./fake-shopify-inventory";
import { resetSchemaAndApplyEnforcement } from "./helpers";
import {
  completeInventoryItemData,
  completeInventoryLevelData,
  completeLocationData,
} from "./pr5-f3-test-helpers";

const SHOP_A = "transfer-suggestions-a.myshopify.com";
const SHOP_B = "transfer-suggestions-b.myshopify.com";

const variant = (n: number) => `gid://shopify/ProductVariant/${n}`;
const RED = variant(1);
const WHITE = variant(2);
const ROSE = variant(3);
const GIFT_CARD = variant(4);
const UNLINKED = variant(5);
const TEA = variant(6);
const GONE = variant(7);

const WAREHOUSE = location(11);
const SHOP_FLOOR = location(12);
const BACK_ROOM = location(13);
const CLOSED_STORE = location(14);
const OTHER_SHOPS_LOCATION = location(21);

const STAFF: InventoryActor = {
  shopifyUserId: "42",
  displayName: "Dana Picker",
  channel: "ADMIN",
};

type Read = Extract<TransferSuggestionsRead, { ok: true }>;

describe("suggested transfers", () => {
  let prisma: PrismaClient;
  let dbA: TenantDb;
  let dbB: TenantDb;
  let shopAId: string;
  let shopBId: string;
  let levelSeq = 0;

  /** Synced available units: `[item number, location number, units]`. */
  const stock = (
    rows: Array<[item: number, location: number, available: number | null]>,
    shopId = shopAId,
  ) =>
    prisma.shopifyInventoryLevelFact.createMany({
      data: rows.map(([itemId, locationId, available]) =>
        completeInventoryLevelData({
          id: `level-${(levelSeq += 1)}`,
          shopId,
          itemId: String(itemId),
          locationId: String(locationId),
          available,
        }),
      ),
    });

  /** Levels set on the replenishment levels page: `[variant, location, minimum, shelf limit]`. */
  const levels = (
    rows: Array<
      [variantGid: string, scopeKey: string, minimum: number, shelf?: number]
    >,
    shopId = shopAId,
  ) =>
    prisma.replenishmentVariantRule.createMany({
      data: rows.map(([variantGid, scopeKey, minimumQuantity, shelf]) => ({
        shopId,
        variantGid,
        scopeKey,
        minimumQuantity,
        shelfLimitQuantity: shelf ?? null,
      })),
    });

  async function read(
    destination: string | null = SHOP_FLOOR,
    limits?: Parameters<typeof readTransferSuggestions>[2],
  ): Promise<Read> {
    const result = await readTransferSuggestions(dbA, destination, limits);
    if (!result.ok) throw new Error(result.message);
    return result;
  }

  /** `title: quantity from source`, or `title: nobody` when no location can spare any. */
  const summary = (result: Read) =>
    result.suggestions
      .map(
        (line) =>
          `${line.title}: ${line.source ? `${line.quantity} of ${line.needed} from ${line.source.name}` : `${line.needed} from nobody`}`,
      )
      .sort();

  async function draft(
    from: string,
    to: string,
    lines: Array<[variantId: string, quantity: number]>,
  ) {
    const created = await createTransfer(dbA, {
      shop: SHOP_A,
      sourceLocationId: from,
      destinationLocationId: to,
      notes: null,
      actor: STAFF,
    });
    if (!created.ok) throw new Error(created.error);
    for (const [shopifyVariantId, quantity] of lines) {
      const added = await addTransferLine(dbA, {
        transferId: created.transferId,
        shopifyVariantId,
        quantity,
      });
      if (!added.ok) throw new Error(added.error);
    }
    return created.transferId;
  }

  /** The shop floor is short of red (4 of 10, shelf 24) and rosé (1 of 6). */
  async function shortShopFloor() {
    await stock([
      [101, 12, 4],
      [101, 11, 50],
      [101, 13, 9],
      [102, 12, 5],
      [102, 11, 80],
      [103, 12, 1],
      [103, 11, 3],
      [103, 13, 2],
    ]);
    await levels([
      [RED, SHOP_FLOOR, 10, 24],
      [WHITE, SHOP_FLOOR, 5],
      [ROSE, SHOP_FLOOR, 6],
      // The warehouse keeps its own 3 rosé.
      [ROSE, WAREHOUSE, 3],
    ]);
  }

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
    shopBId = shopB.id;

    await prisma.shopifyLocationFact.createMany({
      data: [
        {
          ...completeLocationData({ id: "11", shopId: shopA.id }),
          name: "Warehouse",
        },
        {
          ...completeLocationData({ id: "12", shopId: shopA.id }),
          name: "Shop floor",
        },
        {
          ...completeLocationData({ id: "13", shopId: shopA.id }),
          name: "Back room",
        },
        {
          ...completeLocationData({ id: "14", shopId: shopA.id }),
          name: "Closed store",
          isActive: false,
        },
        {
          ...completeLocationData({ id: "21", shopId: shopB.id }),
          name: "Their store",
        },
        // The worst case for isolation: the other shop holds rows under the
        // very same location, item and variant IDs.
        {
          ...completeLocationData({ id: "11", shopId: shopB.id }),
          id: "b-11",
          name: "Their warehouse",
        },
        {
          ...completeLocationData({ id: "12", shopId: shopB.id }),
          id: "b-12",
          name: "Their floor",
        },
      ],
    });
    await prisma.shopifyInventoryItemFact.createMany({
      data: [
        ...[101, 102, 103, 106].map((n) => ({
          ...completeInventoryItemData({ id: String(n), shopId: shopA.id }),
          shopifyVariantGid: null,
        })),
        {
          ...completeInventoryItemData({ id: "104", shopId: shopA.id }),
          shopifyVariantGid: null,
          tracked: false,
        },
        {
          ...completeInventoryItemData({ id: "201", shopId: shopB.id }),
          shopifyVariantGid: null,
        },
        {
          ...completeInventoryItemData({ id: "101", shopId: shopB.id }),
          id: "b-101",
          shopifyVariantGid: null,
        },
      ],
    });
    await prisma.shopifyVariantCache.createMany({
      data: [
        {
          id: RED,
          title: "Red wine",
          sku: "RED-750",
          inventoryItemId: item(101),
        },
        {
          id: WHITE,
          title: "White wine",
          sku: "WHT-750",
          inventoryItemId: item(102),
        },
        {
          id: ROSE,
          title: "Rosé",
          sku: "ROSE-750",
          inventoryItemId: item(103),
        },
        {
          id: GIFT_CARD,
          title: "Gift card",
          sku: "GIFT",
          inventoryItemId: item(104),
        },
        {
          id: UNLINKED,
          title: "Unlinked gin",
          sku: "GIN",
          inventoryItemId: null,
        },
        { id: TEA, title: "Tea", sku: null, inventoryItemId: item(106) },
      ].map((v) => ({
        shop: SHOP_A,
        shopId: shopA.id,
        shopifyVariantId: v.id,
        title: v.title,
        sku: v.sku,
        barcode: null,
        inventoryItemId: v.inventoryItemId,
      })),
    });
    await prisma.shopifyVariantCache.createMany({
      data: [
        { id: variant(9), title: "Other shop's whisky", item: item(201) },
        { id: RED, title: "Their red", item: item(101) },
      ].map((v) => ({
        shop: SHOP_B,
        shopId: shopB.id,
        shopifyVariantId: v.id,
        title: v.title,
        sku: "RED-750",
        barcode: null,
        inventoryItemId: v.item,
      })),
    });

    const authority = async (domain: string) =>
      (
        await resolveAuthorityAfterVerifiedAuth({
          verifiedDomain: domain,
          source: "verified_admin_request",
          correlationId: "transfer-suggestions-test",
          createIfMissing: false,
        })
      ).tenant;
    dbA = createTenantDb(await authority(SHOP_A));
    dbB = createTenantDb(await authority(SHOP_B));
  }, 180_000);

  beforeEach(async () => {
    await prisma.$executeRawUnsafe(
      `TRUNCATE TABLE "TransferLineItem", "TransferOrder",
         "ReplenishmentVariantRule", "ShopifyInventoryLevelFact" CASCADE`,
    );
  });

  afterAll(async () => {
    await prisma?.$disconnect();
  });

  describe("what a location is short of", () => {
    it("lists the items below their minimum, each from the location with the most to spare, and no item that is at its minimum", async () => {
      await shortShopFloor();

      const result = await read();

      expect(result.destination).toEqual({
        id: SHOP_FLOOR,
        name: "Shop floor",
      });
      expect(result.itemsChecked).toBe(3);
      expect(result).toMatchObject({
        capped: false,
        leftOut: 0,
        openTransfersCapped: false,
      });
      // Red is filled to its shelf limit from the warehouse (50 against the
      // back room's 9). Rosé: the warehouse keeps its own minimum of 3, so
      // the back room's 2 are all there is.
      expect(summary(result)).toEqual([
        "Red wine: 20 of 20 from Warehouse",
        "Rosé: 2 of 5 from Back room",
      ]);
      expect(
        result.suggestions.find((line) => line.title === "Red wine"),
      ).toEqual({
        variantId: RED,
        title: "Red wine",
        sku: "RED-750",
        minimum: 10,
        fillTo: 24,
        available: 4,
        coming: 0,
        needed: 20,
        source: { locationId: WAREHOUSE, name: "Warehouse", spare: 50 },
        quantity: 20,
      });
    });

    it("judges each location by its own minimums", async () => {
      await shortShopFloor();

      // Nothing has a minimum at the back room.
      expect((await read(BACK_ROOM)).itemsChecked).toBe(0);
      // The warehouse has exactly its 3 rosé.
      const warehouse = await read(WAREHOUSE);
      expect(warehouse.itemsChecked).toBe(1);
      expect(warehouse.suggestions).toEqual([]);
    });

    it("does not use a location that is closed, or whose stock was never synced, as a source", async () => {
      await stock([
        [101, 12, 0],
        [101, 14, 500],
        [101, 13, null],
      ]);
      await levels([[RED, SHOP_FLOOR, 10]]);

      expect(summary(await read())).toEqual(["Red wine: 10 from nobody"]);
    });

    it("leaves out and counts the items it cannot judge", async () => {
      await stock([
        [101, 12, 4],
        [101, 11, 50],
        // The gift card is not tracked in Shopify; tea has no stock figure
        // at the shop floor.
        [104, 12, 0],
        [104, 11, 9],
        [106, 11, 30],
      ]);
      await levels([
        [RED, SHOP_FLOOR, 10],
        [GIFT_CARD, SHOP_FLOOR, 5],
        [UNLINKED, SHOP_FLOOR, 5],
        [TEA, SHOP_FLOOR, 5],
        [GONE, SHOP_FLOOR, 5],
      ]);

      const result = await read();

      expect(result.itemsChecked).toBe(5);
      expect(result.leftOut).toBe(4);
      expect(summary(result)).toEqual(["Red wine: 6 of 6 from Warehouse"]);
    });

    it("works through only so many items and says there are more", async () => {
      await shortShopFloor();

      const result = await read(SHOP_FLOOR, { items: 2, openTransfers: 2_000 });

      expect(result.capped).toBe(true);
      expect(result.itemsChecked).toBe(2);
      // By variant: red and white; rosé waits.
      expect(summary(result)).toEqual(["Red wine: 20 of 20 from Warehouse"]);
    });

    it("refuses a location that is closed, unknown, another shop's, or not given", async () => {
      await shortShopFloor();
      const refused = { ok: false, message: UNKNOWN_DESTINATION_MESSAGE };

      expect(await readTransferSuggestions(dbA, CLOSED_STORE)).toEqual(refused);
      expect(await readTransferSuggestions(dbA, location(999))).toEqual(
        refused,
      );
      expect(await readTransferSuggestions(dbA, OTHER_SHOPS_LOCATION)).toEqual(
        refused,
      );
      expect(await readTransferSuggestions(dbA, null)).toEqual(refused);
    });
  });

  describe("units open transfers already bring or take", () => {
    it("counts a draft to the location as coming, so the same units are not suggested twice", async () => {
      await shortShopFloor();
      await draft(WAREHOUSE, SHOP_FLOOR, [[RED, 6]]);

      // 4 in stock and 6 on a draft meet the minimum of 10.
      expect(summary(await read())).toEqual(["Rosé: 2 of 5 from Back room"]);

      // 3 more on a second draft from the back room: still only 13 of 24,
      // and nothing is suggested, because the minimum is met.
      await draft(BACK_ROOM, SHOP_FLOOR, [[RED, 3]]);
      expect(summary(await read())).toEqual(["Rosé: 2 of 5 from Back room"]);
    });

    it("counts a smaller draft and still asks for the rest", async () => {
      await shortShopFloor();
      await draft(WAREHOUSE, SHOP_FLOOR, [[RED, 2]]);

      const result = await read();

      // 4 + 2 is below 10, so it is filled to 24: 18 more. The warehouse has
      // promised 2 of its 50.
      expect(
        result.suggestions.find((line) => line.variantId === RED),
      ).toMatchObject({
        coming: 2,
        needed: 18,
        source: { locationId: WAREHOUSE, spare: 48 },
        quantity: 18,
      });
    });

    it("counts what is in transit and not in stock yet, and nothing that was received, rejected or returned", async () => {
      await shortShopFloor();
      const id = await draft(WAREHOUSE, SHOP_FLOOR, [[RED, 8]]);
      await prisma.transferOrder.update({
        where: { id },
        data: { status: "IN_TRANSIT", shippedAt: new Date() },
      });
      // 8 left the warehouse: 2 are in stock, 1 was rejected, 1 is counted in
      // and not posted yet. 5 are still to come. The synced figures moved
      // with them.
      await prisma.transferLineItem.updateMany({
        where: { transferOrderId: id },
        data: {
          shippedQty: 8,
          receivedQty: 2,
          rejectedQty: 1,
          pendingReceiveQty: 1,
        },
      });

      const result = await read();

      // 4 + 5 is still below 10.
      expect(
        result.suggestions.find((line) => line.variantId === RED),
      ).toMatchObject({
        coming: 5,
        needed: 15,
        // Shipped units are out of the warehouse's stock figure already:
        // nothing is promised on top.
        source: { locationId: WAREHOUSE, spare: 50 },
      });
    });

    it("does not offer units a source has promised to a draft going elsewhere", async () => {
      await shortShopFloor();
      // The back room's 2 rosé are on a draft to the warehouse.
      await draft(BACK_ROOM, WAREHOUSE, [[ROSE, 2]]);

      expect(summary(await read())).toEqual([
        "Red wine: 20 of 20 from Warehouse",
        "Rosé: 5 from nobody",
      ]);
    });

    it("counts nothing on a transfer that was cancelled or finished", async () => {
      await shortShopFloor();
      const cancelled = await draft(WAREHOUSE, SHOP_FLOOR, [[RED, 6]]);
      const received = await draft(WAREHOUSE, SHOP_FLOOR, [[RED, 6]]);
      await prisma.transferOrder.update({
        where: { id: cancelled },
        data: { status: "CANCELLED" },
      });
      await prisma.transferOrder.update({
        where: { id: received },
        data: { status: "RECEIVED" },
      });

      expect(
        (await read()).suggestions.find((line) => line.variantId === RED),
      ).toMatchObject({ coming: 0, needed: 20, source: { spare: 50 } });
    });

    it("says so when more transfers are open than it reads", async () => {
      await shortShopFloor();
      await draft(WAREHOUSE, SHOP_FLOOR, [[RED, 1]]);
      await draft(WAREHOUSE, SHOP_FLOOR, [[RED, 1]]);

      expect(
        (await read(SHOP_FLOOR, { items: 2_000, openTransfers: 1 }))
          .openTransfersCapped,
      ).toBe(true);
      expect((await read()).openTransfersCapped).toBe(false);
    });
  });

  describe("another shop", () => {
    it("is not moved by the other shop's levels, stock or transfers under the same IDs, and the other shop is judged by its own alone", async () => {
      await shortShopFloor();
      const before = await read();

      await levels([[RED, SHOP_FLOOR, 9_999]], shopBId);
      await stock(
        [
          [101, 12, 0],
          [101, 11, 9_999],
        ],
        shopBId,
      );
      await prisma.transferOrder.create({
        data: {
          shop: SHOP_B,
          shopId: shopBId,
          sourceLocationId: WAREHOUSE,
          destinationLocationId: SHOP_FLOOR,
          status: "DRAFT",
          lineItems: {
            create: [{ shopId: shopBId, shopifyVariantId: RED, quantity: 40 }],
          },
        },
      });

      expect(await read()).toEqual(before);

      const theirs = await readTransferSuggestions(dbB, SHOP_FLOOR);
      if (!theirs.ok) throw new Error(theirs.message);
      expect(theirs.destination).toEqual({
        id: SHOP_FLOOR,
        name: "Their floor",
      });
      expect(theirs.itemsChecked).toBe(1);
      // Their own 0 in stock, 40 on their own draft, their own 9,999 minus
      // those 40 to spare: none of this shop's 4, 50 or 9.
      expect(theirs.suggestions).toEqual([
        {
          variantId: RED,
          title: "Their red",
          sku: "RED-750",
          minimum: 9_999,
          fillTo: 9_999,
          available: 0,
          coming: 40,
          needed: 9_959,
          source: {
            locationId: WAREHOUSE,
            name: "Their warehouse",
            spare: 9_959,
          },
          quantity: 9_959,
        },
      ]);
      // A location only this shop has is no location of theirs.
      expect(await readTransferSuggestions(dbB, BACK_ROOM)).toEqual({
        ok: false,
        message: UNKNOWN_DESTINATION_MESSAGE,
      });
      expect(
        await startSuggestedTransfer(dbB, {
          shop: SHOP_B,
          destinationLocationId: BACK_ROOM,
          sourceLocationId: WAREHOUSE,
          actor: STAFF,
        }),
      ).toEqual({ ok: false, error: UNKNOWN_DESTINATION_MESSAGE });
      expect(
        await prisma.transferOrder.count({ where: { shopId: shopAId } }),
      ).toBe(0);
    });
  });

  describe("starting a draft from a suggestion", () => {
    const start = (from: string | null, to: string | null = SHOP_FLOOR) =>
      startSuggestedTransfer(dbA, {
        shop: SHOP_A,
        destinationLocationId: to,
        sourceLocationId: from,
        actor: STAFF,
      });

    it("starts a draft from the source with the suggested items and quantities, and changes no stock", async () => {
      await shortShopFloor();
      const stockBefore = await prisma.shopifyInventoryLevelFact.findMany({
        orderBy: { id: "asc" },
      });

      const started = await start(WAREHOUSE);

      if (!started.ok) throw new Error(started.error);
      expect(started.items).toBe(1);
      const transfer = await prisma.transferOrder.findUniqueOrThrow({
        where: { id: started.transferId },
        include: { lineItems: true },
      });
      expect(transfer).toMatchObject({
        status: "DRAFT",
        sourceLocationId: WAREHOUSE,
        destinationLocationId: SHOP_FLOOR,
        createdByUserId: "42",
        notes:
          "Started from suggested transfers: items below their minimum at Shop floor.",
      });
      expect(
        transfer.lineItems.map((line) => [
          line.shopifyVariantId,
          line.quantity,
        ]),
      ).toEqual([[RED, 20]]);
      expect(await prisma.inventoryOperation.count()).toBe(0);
      expect(
        await prisma.shopifyInventoryLevelFact.findMany({
          orderBy: { id: "asc" },
        }),
      ).toEqual(stockBefore);
    });

    it("suggests nothing from that source a second time, and starts no second draft", async () => {
      await shortShopFloor();
      const first = await start(WAREHOUSE);
      expect(first.ok).toBe(true);

      // The 20 red are on the draft now.
      expect(
        groupSuggestionsBySource((await read()).suggestions).groups.map(
          (group) => group.name,
        ),
      ).toEqual(["Back room"]);
      expect(await start(WAREHOUSE)).toEqual({
        ok: false,
        error: NOTHING_SUGGESTED_MESSAGE,
      });
      expect(await prisma.transferOrder.count()).toBe(1);
    });

    it("gives a source only what it can spare", async () => {
      await shortShopFloor();

      const started = await start(BACK_ROOM);

      if (!started.ok) throw new Error(started.error);
      const lines = await prisma.transferLineItem.findMany({
        where: { transferOrderId: started.transferId },
      });
      expect(
        lines.map((line) => [line.shopifyVariantId, line.quantity]),
      ).toEqual([[ROSE, 2]]);
    });

    it("starts nothing from a source with nothing to give, a closed or unknown one, the location itself, or none", async () => {
      await shortShopFloor();
      const nothing = { ok: false, error: NOTHING_SUGGESTED_MESSAGE };

      // No item has a minimum at the warehouse's expense here.
      await prisma.shopifyInventoryLevelFact.updateMany({
        where: { locationGid: BACK_ROOM },
        data: { availableQuantity: 0 },
      });
      expect(await start(BACK_ROOM)).toEqual(nothing);
      expect(await start(CLOSED_STORE)).toEqual(nothing);
      expect(await start(OTHER_SHOPS_LOCATION)).toEqual(nothing);
      expect(await start(SHOP_FLOOR)).toEqual(nothing);
      expect(await start(null)).toEqual(nothing);
      expect(await start(WAREHOUSE, CLOSED_STORE)).toEqual({
        ok: false,
        error: UNKNOWN_DESTINATION_MESSAGE,
      });
      expect(await prisma.transferOrder.count()).toBe(0);
    });
  });
});
