/**
 * The transfer workflow end to end against the inventory ledger: building a
 * draft from scanned or pasted codes, the stock check before shipping,
 * receiving in parts by scan, rejected units, closing a transfer short, and
 * what the pages read back. Disposable PostgreSQL 16 with RLS applied, and the
 * in-memory Shopify double from the ledger suite. Plain ship, receive and
 * cancel are covered in stocktake-transfer-ledger.test.ts.
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type { PrismaClient } from "@prisma/client";
import type { ExecuteInventoryOperationOptions } from "../../../app/services/inventory-writes/execute.server";
import type { ReadLevelQuantities } from "../../../app/services/inventory-writes/shopify-levels.server";
import type { InventoryActor } from "../../../app/services/inventory-writes/types";
import { transferStatusBadge } from "../../../app/services/transfers/transfer-display";
import { readTransferPaper } from "../../../app/services/transfers/transfer-documents.server";
import {
  getTransfer,
  getTransferHistory,
  getTransferLines,
  listTransferLinesForExport,
  listTransfers,
  transferLedgerStanding,
} from "../../../app/services/transfers/transfer-read.server";
import { readTransferLabelRun } from "../../../app/services/transfers/transfer-labels.server";
import {
  MAX_TRANSFER_LINES,
  transferAttention,
} from "../../../app/services/transfers/transfer-quantities";
import {
  closeTransfer,
  countInOutstandingUnits,
  postTransferReceipt,
  receiveTransfer,
  recordTransferReceiptScan,
  setTransferReceiveQuantity,
  setTransferRejectedQuantity,
} from "../../../app/services/transfers/transfer-receiving.server";
import {
  isTransferBusy,
  TRANSFER_BUSY_MESSAGE,
} from "../../../app/services/transfers/transfer-core.server";
import {
  getShopInTransitValue,
  getTransferInTransitValue,
  listTransferLineValues,
} from "../../../app/services/transfers/transfer-value.server";
import {
  addTransferItems,
  addTransferLine,
  cancelTransfer,
  createTransfer,
  removeTransferLine,
  setTransferLineQuantity,
  setTransferPickedQuantity,
  setTransferShipsInParts,
  shipNextTransferShipment,
  shipTransfer,
} from "../../../app/services/transfers/transfer.server";
import { resolveAuthorityAfterVerifiedAuth } from "../../../app/tenant/bootstrap.server";
import {
  createTenantDb,
  type TenantDb,
} from "../../../app/tenant/tenant-db.server";
import { FakeShopify, item, location } from "./fake-shopify-inventory";
import { resetSchemaAndApplyEnforcement } from "./helpers";
import {
  completeInventoryItemData,
  completeLocationData,
  completeProductData,
  completeVariantData,
} from "./pr5-f3-test-helpers";

const SHOP_A = "transfer-workflow-a.myshopify.com";
const SHOP_B = "transfer-workflow-b.myshopify.com";

const variant = (n: number) => `gid://shopify/ProductVariant/${n}`;
const RED = variant(1);
const WHITE = variant(2);
const ROSE = variant(3);
const TWIN_A = variant(4);
const TWIN_B = variant(5);
const UNLINKED = variant(6);
const UNTRACKED = variant(7);
const OTHER_SHOPS = variant(9);

const SOURCE = location(11);
const DESTINATION = location(12);
const OTHER_SHOPS_LOCATION = location(21);

const STAFF: InventoryActor = {
  shopifyUserId: "42",
  displayName: "Dana Picker",
  channel: "ADMIN",
};
const RECEIVER: InventoryActor = {
  shopifyUserId: "77",
  displayName: "Sam Receiver",
  channel: "ADMIN",
};

const NOT_IN_TRANSIT = "Only a transfer that is in transit can be received.";
const NOT_DRAFT =
  "This transfer has already been shipped or cancelled. Its lines can no longer be changed.";
const SWITCHED_OFF =
  "Transfer inventory changes are switched off for this app. Nothing was sent to Shopify and the transfer was not changed.";

describe("transfer workflow", () => {
  let prisma: PrismaClient;
  let dbA: TenantDb;
  let dbB: TenantDb;
  let shopify: FakeShopify;

  const enabled = (
    extra: Partial<ExecuteInventoryOperationOptions> = {},
  ): ExecuteInventoryOperationOptions => ({
    sendBatch: shopify.send,
    isCapabilityEnabled: () => true,
    ...extra,
  });
  const switchedOff = (): ExecuteInventoryOperationOptions => ({
    sendBatch: shopify.send,
    isCapabilityEnabled: () => false,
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

  /**
   * Shopify's available quantities as the stock check reads them: the fake's
   * own levels, except where `overrides` names an `item|location` pair.
   */
  const reader =
    (overrides: Record<string, number | null> = {}): ReadLevelQuantities =>
    async (locationId, inventoryItemIds) =>
      new Map(
        inventoryItemIds.map((id) => {
          const key = `${id}|${locationId}`;
          const live = shopify.level(
            Number(id.split("/").pop()),
            Number(locationId.split("/").pop()),
          );
          return [id, key in overrides ? overrides[key] : live];
        }),
      );

  const operations = (sourceType: string, sourceId: string) =>
    prisma.inventoryOperation.findMany({
      where: { sourceType, sourceId },
      orderBy: { createdAt: "asc" },
      include: { lines: { orderBy: { lineNumber: "asc" } } },
    });

  const load = (id: string) =>
    prisma.transferOrder.findUniqueOrThrow({
      where: { id },
      include: { lineItems: { orderBy: { id: "asc" } } },
    });

  const lineOf = async (id: string, shopifyVariantId: string) =>
    (await load(id)).lineItems.find(
      (line) => line.shopifyVariantId === shopifyVariantId,
    )!;

  const levels = () => ({
    redSource: shopify.level(101, 11),
    whiteSource: shopify.level(102, 11),
    redDestination: shopify.level(101, 12),
    whiteDestination: shopify.level(102, 12),
  });

  async function draftTransfer(
    lines: Array<[variantId: string, quantity: number]> = [
      [RED, 4],
      [WHITE, 6],
    ],
    actor: InventoryActor | null = STAFF,
  ) {
    const created = await createTransfer(dbA, {
      shop: SHOP_A,
      sourceLocationId: SOURCE,
      destinationLocationId: DESTINATION,
      notes: null,
      actor,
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

  /** A transfer in transit: 4 red and 6 white have left the source. */
  async function shippedTransfer(
    lines?: Array<[variantId: string, quantity: number]>,
  ) {
    const id = await draftTransfer(lines);
    const shipped = await shipTransfer(dbA, null, STAFF, id, enabled());
    if (!shipped.ok) throw new Error(shipped.error);
    return id;
  }

  const scan = (transferId: string, code: string, quantity?: number) =>
    recordTransferReceiptScan(dbA, { transferId, code, quantity });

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

    await prisma.shopifyLocationFact.createMany({
      data: [
        completeLocationData({ id: "11", shopId: shopA.id }),
        completeLocationData({ id: "12", shopId: shopA.id }),
        completeLocationData({ id: "21", shopId: shopB.id }),
      ],
    });
    await prisma.shopifyInventoryItemFact.createMany({
      data: [
        ...[101, 102, 103, 104, 105].map((n) => ({
          ...completeInventoryItemData({ id: String(n), shopId: shopA.id }),
          shopifyVariantGid: null,
        })),
        {
          ...completeInventoryItemData({ id: "107", shopId: shopA.id }),
          shopifyVariantGid: null,
          tracked: false,
        },
        {
          ...completeInventoryItemData({ id: "201", shopId: shopB.id }),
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
          barcode: "5010001",
          inventoryItemId: item(101),
        },
        {
          id: WHITE,
          title: "White wine",
          sku: "WHT-750",
          barcode: "5010002",
          inventoryItemId: item(102),
        },
        {
          id: ROSE,
          title: "Rosé",
          sku: "ROSE-750",
          barcode: "5010003",
          inventoryItemId: item(103),
        },
        {
          id: TWIN_A,
          title: "Twin A",
          sku: "TWIN-A",
          barcode: "5019999",
          inventoryItemId: item(104),
        },
        {
          id: TWIN_B,
          title: "Twin B",
          sku: "TWIN-B",
          barcode: "5019999",
          inventoryItemId: item(105),
        },
        {
          id: UNLINKED,
          title: "Unlinked gin",
          sku: "GIN-UNLINKED",
          barcode: null,
          inventoryItemId: null,
        },
        {
          id: UNTRACKED,
          title: "Gift card",
          sku: "GIFT-CARD",
          barcode: null,
          inventoryItemId: item(107),
        },
      ].map((v) => ({
        shop: SHOP_A,
        shopId: shopA.id,
        shopifyVariantId: v.id,
        title: v.title,
        sku: v.sku,
        barcode: v.barcode,
        inventoryItemId: v.inventoryItemId,
      })),
    });
    // The other shop sells an item under the same SKU; it must never match here.
    await prisma.shopifyVariantCache.create({
      data: {
        shop: SHOP_B,
        shopId: shopB.id,
        shopifyVariantId: OTHER_SHOPS,
        title: "Other shop's whisky",
        sku: "RED-750",
        barcode: "5010001",
        inventoryItemId: item(201),
      },
    });

    const authority = async (domain: string) =>
      (
        await resolveAuthorityAfterVerifiedAuth({
          verifiedDomain: domain,
          source: "verified_admin_request",
          correlationId: "transfer-workflow-test",
          createIfMissing: false,
        })
      ).tenant;
    dbA = createTenantDb(await authority(SHOP_A));
    dbB = createTenantDb(await authority(SHOP_B));
  }, 180_000);

  beforeEach(async () => {
    await prisma.$executeRawUnsafe(
      `TRUNCATE TABLE "InventoryOperationLine", "InventoryOperation",
         "TransferLineItem", "TransferOrder" CASCADE`,
    );
    shopify = new FakeShopify();
    shopify.setLevel(101, 10, 11);
    shopify.setLevel(102, 20, 11);
    shopify.setLevel(103, 5, 11);
  });

  afterAll(async () => {
    await prisma?.$disconnect();
  });

  describe("a transfer of the most lines a transfer may carry", () => {
    const numbers = Array.from({ length: MAX_TRANSFER_LINES }, (_, i) => 5000 + i);

    beforeAll(async () => {
      const { id: shopId } = await prisma.shop.findUniqueOrThrow({
        where: { myshopifyDomain: SHOP_A },
      });
      await prisma.shopifyInventoryItemFact.createMany({
        data: numbers.map((n) => ({
          ...completeInventoryItemData({ id: String(n), shopId }),
          shopifyVariantGid: null,
        })),
      });
      await prisma.shopifyVariantCache.createMany({
        data: numbers.map((n) => ({
          shop: SHOP_A,
          shopId,
          shopifyVariantId: variant(n),
          title: `Item ${n}`,
          sku: `BULK-${n}`,
          barcode: null,
          inventoryItemId: item(n),
        })),
      });
      // A database under load: every statement that updates lines waits. Lines
      // updated one at a time then outlast the transaction they are in.
      await prisma.$executeRawUnsafe(
        `CREATE FUNCTION slow_line_update() RETURNS trigger LANGUAGE plpgsql
           AS $$ BEGIN PERFORM pg_sleep(0.02); RETURN NULL; END $$`,
      );
      await prisma.$executeRawUnsafe(
        `CREATE TRIGGER slow_line_update AFTER UPDATE ON "TransferLineItem"
           FOR EACH STATEMENT EXECUTE FUNCTION slow_line_update()`,
      );
    });

    afterAll(async () => {
      await prisma.$executeRawUnsafe(
        `DROP FUNCTION slow_line_update() CASCADE`,
      );
      const ids = numbers.map(variant);
      await prisma.shopifyVariantCache.deleteMany({
        where: { shopifyVariantId: { in: ids } },
      });
      await prisma.shopifyInventoryItemFact.deleteMany({
        where: { shopifyGid: { in: numbers.map(item) } },
      });
    });

    it("ships and is received in one go, each line with its own quantity", async () => {
      const id = await draftTransfer([]);
      const { shopId } = await load(id);
      const quantityOf = (n: number) => 1 + (n % 5);
      await prisma.transferLineItem.createMany({
        data: numbers.map((n) => ({
          shopId,
          transferOrderId: id,
          shopifyVariantId: variant(n),
          quantity: quantityOf(n),
        })),
      });
      for (const n of numbers) shopify.setLevel(n, 10, 11);

      expect(await shipTransfer(dbA, null, STAFF, id, enabled())).toMatchObject({
        ok: true,
      });

      const shipped = await load(id);
      expect(shipped.status).toBe("IN_TRANSIT");
      expect(shipped.lineItems.map((line) => line.shippedQty)).toEqual(
        shipped.lineItems.map((line) => line.quantity),
      );

      expect(
        await receiveTransfer(dbA, null, RECEIVER, id, enabled()),
      ).toMatchObject({ ok: true });

      const received = await load(id);
      expect(received.status).toBe("RECEIVED");
      expect(received.lineItems.map((line) => line.receivedQty)).toEqual(
        received.lineItems.map((line) => line.quantity),
      );
      for (const n of numbers) {
        expect(shopify.level(n, 11)).toBe(10 - quantityOf(n));
        expect(shopify.level(n, 12)).toBe(quantityOf(n));
      }
    }, 120_000);
  });

  describe("building a draft", () => {
    it("adds pasted items by SKU or barcode, with a SKU and a barcode of one item on one line", async () => {
      const id = await draftTransfer([]);

      const first = await addTransferItems(dbA, {
        transferId: id,
        itemsText: "RED-750\t3\n5010001\n\nWHT-750, 2\n",
      });

      expect(first).toEqual({
        ok: true,
        added: 2,
        updated: 0,
        items: [
          { title: "Red wine", quantity: 4 },
          { title: "White wine", quantity: 2 },
        ],
      });
      expect(
        (await load(id)).lineItems.map((l) => [l.shopifyVariantId, l.quantity]),
      ).toEqual([
        [RED, 4],
        [WHITE, 2],
      ]);

      expect(
        await addTransferItems(dbA, { transferId: id, itemsText: "RED-750;6" }),
      ).toEqual({
        ok: true,
        added: 0,
        updated: 1,
        items: [{ title: "Red wine", quantity: 10 }],
      });
      expect((await lineOf(id, RED)).quantity).toBe(10);
      expect((await load(id)).lineItems).toHaveLength(2);
    });

    it("adds nothing when any pasted line cannot be added, and says why for each", async () => {
      const id = await draftTransfer([]);

      const result = await addTransferItems(dbA, {
        transferId: id,
        itemsText: [
          "RED-750,2",
          "NOPE",
          "5019999",
          "GIN-UNLINKED",
          "GIFT-CARD,1",
        ].join("\n"),
      });

      expect(result).toEqual({
        ok: false,
        error:
          "Some lines could not be added. Nothing was added to the transfer.",
        details: [
          "Line 2: no item has the barcode or SKU NOPE.",
          expect.stringMatching(/^Line 3: 5019999 matches 2 items \(/),
          "Line 4: Shopify inventory is not linked yet for Unlinked gin. Choose Sync catalog on the Home page.",
          "Line 5: Gift card is not tracked for inventory in Shopify, so it cannot be transferred.",
        ],
      });
      expect((await load(id)).lineItems).toEqual([]);

      expect(
        await addTransferItems(dbA, { transferId: id, itemsText: "RED-750,0" }),
      ).toMatchObject({
        ok: false,
        details: [expect.stringContaining('Line 1: "0" is not a whole number')],
      });
      expect(
        await addTransferItems(dbA, { transferId: id, itemsText: "  \n" }),
      ).toEqual({
        ok: false,
        error: "Enter at least one SKU or barcode.",
        details: [],
      });
      expect((await load(id)).lineItems).toEqual([]);
    });

    it("changes and removes lines only while the transfer is a draft", async () => {
      const id = await draftTransfer();
      const other = await draftTransfer([[ROSE, 1]]);
      const red = await lineOf(id, RED);
      await setTransferPickedQuantity(dbA, { lineId: red.id, pickedQty: 3 });

      expect(
        await setTransferLineQuantity(dbA, {
          lineId: red.id,
          quantity: 2,
          transferId: id,
        }),
      ).toEqual({ ok: true });
      expect(await lineOf(id, RED)).toMatchObject({
        quantity: 2,
        pickedQty: 2,
      });

      expect(
        await setTransferLineQuantity(dbA, { lineId: red.id, quantity: 0 }),
      ).toMatchObject({ ok: false });
      // A line is changed only through the transfer it belongs to.
      expect(
        await setTransferLineQuantity(dbA, {
          lineId: red.id,
          quantity: 9,
          transferId: other,
        }),
      ).toEqual({ ok: false, error: "Transfer line not found" });
      expect(
        await removeTransferLine(dbA, { lineId: red.id, transferId: other }),
      ).toEqual({ ok: false, error: "Transfer line not found" });
      expect((await lineOf(id, RED)).quantity).toBe(2);

      expect(
        await removeTransferLine(dbA, { lineId: red.id, transferId: id }),
      ).toEqual({ ok: true });
      expect((await load(id)).lineItems.map((l) => l.shopifyVariantId)).toEqual(
        [WHITE],
      );

      await shipTransfer(dbA, null, STAFF, id, enabled());
      const white = await lineOf(id, WHITE);
      expect(
        await setTransferLineQuantity(dbA, { lineId: white.id, quantity: 1 }),
      ).toEqual({ ok: false, error: NOT_DRAFT });
      expect(await removeTransferLine(dbA, { lineId: white.id })).toEqual({
        ok: false,
        error: NOT_DRAFT,
      });
      expect(
        await addTransferItems(dbA, { transferId: id, itemsText: "RED-750" }),
      ).toEqual({ ok: false, error: NOT_DRAFT, details: [] });
      expect(await lineOf(id, WHITE)).toMatchObject({ quantity: 6 });
    });

    it("records who created, shipped and cancelled a transfer", async () => {
      const id = await draftTransfer();
      expect((await load(id)).createdByUserId).toBe("42");

      const shippedAt = new Date("2026-11-14T09:00:00Z");
      await shipTransfer(dbA, null, RECEIVER, id, {
        ...enabled(),
        now: () => shippedAt,
      });
      expect(await load(id)).toMatchObject({
        status: "IN_TRANSIT",
        shippedAt,
        shippedByUserId: "77",
      });

      const draft = await draftTransfer([[ROSE, 1]], null);
      expect((await load(draft)).createdByUserId).toBeNull();
      const cancelledAt = new Date("2026-11-14T10:00:00Z");
      await cancelTransfer(dbA, null, RECEIVER, draft, {
        ...enabled(),
        now: () => cancelledAt,
      });
      expect(await load(draft)).toMatchObject({
        status: "CANCELLED",
        cancelledAt,
        cancelledByUserId: "77",
      });
    });
  });

  it("holds at most 1,000 items, and still takes more units of an item it has", async () => {
    const id = await draftTransfer([[RED, 1]]);
    const { shopId } = await load(id);
    await prisma.transferLineItem.createMany({
      data: Array.from({ length: 998 }, (_, index) => ({
        shopId,
        transferOrderId: id,
        shopifyVariantId: variant(10_000 + index),
        quantity: 1,
      })),
    });

    expect(
      await addTransferItems(dbA, { transferId: id, itemsText: "WHT-750,2" }),
    ).toMatchObject({ ok: true, added: 1 });
    expect(await prisma.transferLineItem.count()).toBe(1_000);

    expect(
      await addTransferItems(dbA, {
        transferId: id,
        itemsText: "RED-750,3\nROSE-750,1",
      }),
    ).toMatchObject({
      ok: false,
      error:
        "A transfer can hold at most 1,000 items. Put the rest on another transfer.",
    });
    expect(await prisma.transferLineItem.count()).toBe(1_000);
    expect((await lineOf(id, RED)).quantity).toBe(1);

    expect(
      await addTransferItems(dbA, { transferId: id, itemsText: "RED-750,3" }),
    ).toMatchObject({ ok: true, added: 0, updated: 1 });
    expect((await lineOf(id, RED)).quantity).toBe(4);
  });

  describe("the stock check before shipping", () => {
    it("stops when the source has fewer units than the transfer takes, until that is confirmed", async () => {
      const id = await draftTransfer();
      const short = reader({ [`${item(101)}|${SOURCE}`]: 3 });

      const stopped = await shipTransfer(dbA, null, STAFF, id, {
        ...enabled(),
        readQuantities: short,
      });

      expect(stopped).toEqual({
        ok: false,
        error: expect.stringContaining(
          "The source location does not have enough stock for every item. Nothing was sent to Shopify.",
        ),
        problems: [
          {
            shopifyVariantId: RED,
            title: "Red wine",
            message:
              "Shopify shows 3 available at the source; the transfer takes 4 units.",
          },
        ],
        blocker: "SOURCE_SHORT",
      });
      expect(shopify.requests).toHaveLength(0);
      expect(await prisma.inventoryOperation.count()).toBe(0);
      expect((await load(id)).status).toBe("DRAFT");

      const confirmed = await shipTransfer(dbA, null, STAFF, id, {
        ...enabled(),
        readQuantities: short,
        allowShortSource: true,
      });

      expect(confirmed).toEqual({ ok: true, alreadyDone: false });
      expect((await load(id)).status).toBe("IN_TRANSIT");
      expect(levels()).toMatchObject({ redSource: 6, whiteSource: 14 });
    });

    it("ships without asking when the source has exactly the units the transfer takes", async () => {
      const id = await draftTransfer();

      const shipped = await shipTransfer(dbA, null, STAFF, id, {
        ...enabled(),
        readQuantities: reader({
          [`${item(101)}|${SOURCE}`]: 4,
          [`${item(102)}|${SOURCE}`]: 6,
        }),
      });

      expect(shipped).toEqual({ ok: true, alreadyDone: false });
      expect((await load(id)).status).toBe("IN_TRANSIT");
    });

    it("refuses an item Shopify does not stock at the source or the destination, confirmed or not", async () => {
      const id = await draftTransfer();

      const noDestination = await shipTransfer(dbA, null, STAFF, id, {
        ...enabled(),
        readQuantities: reader({ [`${item(102)}|${DESTINATION}`]: null }),
        allowShortSource: true,
      });
      expect(noDestination).toMatchObject({
        ok: false,
        error: expect.stringContaining(
          "Some items cannot be transferred between these locations yet.",
        ),
        problems: [
          {
            shopifyVariantId: WHITE,
            message: expect.stringContaining(
              "Shopify does not stock this item at the destination",
            ),
          },
        ],
        blocker: null,
      });

      const noSource = await shipTransfer(dbA, null, STAFF, id, {
        ...enabled(),
        readQuantities: reader({ [`${item(101)}|${SOURCE}`]: null }),
        allowShortSource: true,
      });
      expect(noSource).toMatchObject({
        ok: false,
        problems: [
          {
            shopifyVariantId: RED,
            message: "Shopify does not stock this item at the source location.",
          },
        ],
        blocker: null,
      });

      expect(shopify.requests).toHaveLength(0);
      expect((await load(id)).status).toBe("DRAFT");
    });

    it("sends nothing when Shopify's quantities cannot be read", async () => {
      const id = await draftTransfer();

      const result = await shipTransfer(dbA, null, STAFF, id, {
        ...enabled(),
        readQuantities: async () => {
          throw new Error("Shopify is throttling");
        },
      });

      expect(result).toEqual({
        ok: false,
        error:
          "Shopify's current quantities could not be read. Nothing was sent to Shopify. Try again in a moment.",
        problems: [],
        blocker: null,
      });
      expect(shopify.requests).toHaveLength(0);
      expect((await load(id)).status).toBe("DRAFT");
    });

    it("checks only the units that have not left yet when a partly sent shipment is retried", async () => {
      const id = await draftTransfer();
      rejectNextChangeAt(1);
      await shipTransfer(dbA, null, STAFF, id, {
        ...enabled(),
        readQuantities: reader(),
      });
      expect(levels()).toMatchObject({ redSource: 6, whiteSource: 20 });

      // The red units are already out of the source; had they been checked
      // again, 0 available would have stopped the retry.
      const retried = await shipTransfer(dbA, null, STAFF, id, {
        ...enabled(),
        readQuantities: reader({ [`${item(101)}|${SOURCE}`]: 0 }),
      });

      expect(retried).toEqual({ ok: true, alreadyDone: false });
      expect(levels()).toMatchObject({ redSource: 6, whiteSource: 14 });
    });
  });

  describe("receiving", () => {
    it("counts scanned units in without touching Shopify, then posts them as a partial receipt", async () => {
      const id = await shippedTransfer();
      const sent = shopify.requests.length;

      expect(await scan(id, "RED-750")).toEqual({
        ok: true,
        title: "Red wine",
        countedIn: 1,
        outstanding: 3,
      });
      expect(await scan(id, " 5010001 ", 2)).toEqual({
        ok: true,
        title: "Red wine",
        countedIn: 3,
        outstanding: 1,
      });
      expect(shopify.requests).toHaveLength(sent);
      expect(await lineOf(id, RED)).toMatchObject({
        pendingReceiveQty: 3,
        receivedQty: 0,
      });

      const posted = await postTransferReceipt(
        dbA,
        null,
        RECEIVER,
        id,
        enabled(),
      );

      expect(posted).toEqual({
        ok: true,
        alreadyDone: false,
        receivedUnits: 3,
        completed: false,
      });
      expect(levels()).toEqual({
        redSource: 6,
        whiteSource: 14,
        redDestination: 3,
        whiteDestination: 0,
      });
      const partly = await load(id);
      expect(partly).toMatchObject({
        status: "IN_TRANSIT",
        receivedAt: null,
        receivedByUserId: null,
      });
      expect(await lineOf(id, RED)).toMatchObject({
        pendingReceiveQty: 0,
        receivedQty: 3,
      });
      const [receipt, ...rest] = await operations("TransferReceipt", id);
      expect(rest).toEqual([]);
      expect(receipt).toMatchObject({
        kind: "TRANSFER",
        status: "APPLIED",
        reason: "movement_received",
        actorShopifyUserId: "77",
      });
      expect(
        receipt.lines.map((l) => [l.inventoryItemGid, l.locationGid, l.delta]),
      ).toEqual([[item(101), DESTINATION, 3]]);

      const receivedAt = new Date("2026-11-14T12:00:00Z");
      const finished = await receiveTransfer(dbA, null, RECEIVER, id, {
        ...enabled(),
        now: () => receivedAt,
      });

      expect(finished).toEqual({
        ok: true,
        alreadyDone: false,
        receivedUnits: 7,
        completed: true,
      });
      // The second receipt sends only what the first one did not.
      expect(
        shopify.requests
          .at(-1)!
          .changes.map((c) => [c.inventoryItemId, c.locationId, c.delta]),
      ).toEqual([
        [item(101), DESTINATION, 1],
        [item(102), DESTINATION, 6],
      ]);
      expect(levels()).toMatchObject({
        redDestination: 4,
        whiteDestination: 6,
      });
      expect(await load(id)).toMatchObject({
        status: "RECEIVED",
        receivedAt,
        receivedByUserId: "77",
        shortResolution: null,
      });
    });

    it("refuses a scan of an unknown item, an item not on the transfer, or more units than were shipped", async () => {
      const id = await shippedTransfer();

      expect(await scan(id, "NOPE")).toEqual({
        ok: false,
        error: "No item in this shop's catalog has the barcode or SKU NOPE.",
      });
      expect(await scan(id, "ROSE-750")).toEqual({
        ok: false,
        error: "Rosé is not on this transfer.",
      });
      expect(await scan(id, "5019999")).toMatchObject({
        ok: false,
        error: expect.stringContaining("5019999 matches 2 items"),
      });
      expect(await scan(id, "   ")).toEqual({
        ok: false,
        error: "Scan or type a barcode or SKU.",
      });
      expect(await scan(id, "RED-750", 0)).toMatchObject({ ok: false });
      expect(await scan(id, "RED-750", 5)).toEqual({
        ok: false,
        error:
          "Only 4 units of Red wine are still to be received on this transfer.",
      });
      expect((await lineOf(id, RED)).pendingReceiveQty).toBe(0);

      expect(await scan(id, "RED-750", 4)).toMatchObject({
        ok: true,
        outstanding: 0,
      });
      expect(await scan(id, "RED-750")).toEqual({
        ok: false,
        error:
          "Every unit of Red wine shipped on this transfer is already accounted for.",
      });
      expect((await lineOf(id, RED)).pendingReceiveQty).toBe(4);

      const draft = await draftTransfer([[ROSE, 1]]);
      expect(await scan(draft, "ROSE-750")).toEqual({
        ok: false,
        error: NOT_IN_TRANSIT,
      });
    });

    it("takes a barcode two catalog items share as the one that is on the transfer", async () => {
      shopify.setLevel(104, 3, 11);
      const id = await shippedTransfer([[TWIN_A, 2]]);

      expect(await scan(id, "5019999")).toEqual({
        ok: true,
        title: "Twin A",
        countedIn: 1,
        outstanding: 1,
      });
    });

    it("asks for another code when both items sharing a barcode are on the transfer", async () => {
      shopify.setLevel(104, 3, 11);
      shopify.setLevel(105, 3, 11);
      const id = await shippedTransfer([
        [TWIN_A, 2],
        [TWIN_B, 2],
      ]);

      expect(await scan(id, "5019999")).toEqual({
        ok: false,
        error:
          "5019999 matches 2 items (Twin A, Twin B). Use a barcode or SKU that only one item has.",
      });
      expect((await lineOf(id, TWIN_A)).pendingReceiveQty).toBe(0);
      expect((await lineOf(id, TWIN_B)).pendingReceiveQty).toBe(0);

      expect(await scan(id, "TWIN-B")).toMatchObject({
        ok: true,
        title: "Twin B",
        countedIn: 1,
      });
      expect((await lineOf(id, TWIN_A)).pendingReceiveQty).toBe(0);
    });

    it("bounds the typed units of a line by what is still to be received", async () => {
      const id = await shippedTransfer();
      const red = await lineOf(id, RED);
      const set = (quantity: number) =>
        setTransferReceiveQuantity(dbA, {
          lineId: red.id,
          quantity,
          transferId: id,
        });

      expect(await set(3)).toEqual({ ok: true });
      expect((await lineOf(id, RED)).pendingReceiveQty).toBe(3);
      expect(await set(5)).toEqual({
        ok: false,
        error: "Only 4 units of this item are still to be received.",
      });
      expect(await set(-1)).toMatchObject({ ok: false });
      expect(await set(0)).toEqual({ ok: true });
      expect((await lineOf(id, RED)).pendingReceiveQty).toBe(0);

      await set(3);
      await postTransferReceipt(dbA, null, RECEIVER, id, enabled());
      expect(await set(2)).toEqual({
        ok: false,
        error: "Only 1 unit of this item is still to be received.",
      });
      expect(await set(1)).toEqual({ ok: true });

      expect(await countInOutstandingUnits(dbA, { transferId: id })).toEqual({
        ok: true,
        units: 6,
      });
      expect(
        (await load(id)).lineItems.map((l) => [
          l.shopifyVariantId,
          l.pendingReceiveQty,
        ]),
      ).toEqual([
        [RED, 1],
        [WHITE, 6],
      ]);
    });

    it("posts nothing when no units are counted in", async () => {
      const id = await shippedTransfer();
      const sent = shopify.requests.length;

      expect(
        await postTransferReceipt(dbA, null, RECEIVER, id, enabled()),
      ).toMatchObject({
        ok: false,
        error:
          "No units are counted in. Scan or enter the units that arrived, then post the receipt.",
      });
      expect(shopify.requests).toHaveLength(sent);
      expect(await operations("TransferReceipt", id)).toEqual([]);
    });

    it("adds stock once when a receipt is posted twice at the same time", async () => {
      const id = await shippedTransfer();
      await countInOutstandingUnits(dbA, { transferId: id });
      const sent = shopify.requests.length;

      const results = await Promise.all([
        postTransferReceipt(dbA, null, RECEIVER, id, enabled()),
        postTransferReceipt(dbA, null, RECEIVER, id, enabled()),
      ]);

      expect(results.some((r) => r.ok)).toBe(true);
      expect(shopify.requests).toHaveLength(sent + 1);
      expect(levels()).toMatchObject({
        redDestination: 4,
        whiteDestination: 6,
      });
      expect((await load(id)).status).toBe("RECEIVED");
      expect(
        (await load(id)).lineItems.map((l) => [
          l.receivedQty,
          l.pendingReceiveQty,
        ]),
      ).toEqual([
        [4, 0],
        [6, 0],
      ]);
    });

    it("keeps units counted in while a receipt was posting for the next post", async () => {
      const id = await shippedTransfer();
      await scan(id, "RED-750", 2);
      let lateScan: unknown;

      const posted = await postTransferReceipt(
        dbA,
        null,
        RECEIVER,
        id,
        enabled({
          sendBatch: async (request) => {
            lateScan ??= await scan(id, "RED-750");
            return shopify.send(request);
          },
        }),
      );

      expect(lateScan).toMatchObject({ ok: true, countedIn: 3 });
      expect(posted).toMatchObject({
        ok: false,
        error: expect.stringContaining(
          "Units were counted in or changed while this receipt was being posted.",
        ),
      });
      expect(levels().redDestination).toBe(2);
      expect(await lineOf(id, RED)).toMatchObject({
        pendingReceiveQty: 3,
        receivedQty: 0,
      });

      expect(
        await postTransferReceipt(dbA, null, RECEIVER, id, enabled()),
      ).toEqual({
        ok: true,
        alreadyDone: false,
        receivedUnits: 3,
        completed: false,
      });
      expect(shopify.requests.at(-1)!.changes).toEqual([
        expect.objectContaining({ inventoryItemId: item(101), delta: 1 }),
      ]);
      expect(levels().redDestination).toBe(3);
    });

    it("keeps rejected units out of stock at both locations and finishes when the rest is received", async () => {
      const id = await shippedTransfer();
      const white = await lineOf(id, WHITE);
      const reject = (rejectedQty: number, note: string | null) =>
        setTransferRejectedQuantity(dbA, {
          lineId: white.id,
          rejectedQty,
          note,
          transferId: id,
        });

      expect(await reject(2, "  Broken in transit  ")).toEqual({ ok: true });
      expect(await lineOf(id, WHITE)).toMatchObject({
        rejectedQty: 2,
        rejectNote: "Broken in transit",
      });
      expect(await reject(7, null)).toEqual({
        ok: false,
        error:
          "At most 6 units of this item can be rejected: the rest is already received or counted in.",
      });
      expect(await reject(1, "x".repeat(201))).toEqual({
        ok: false,
        error: "The reason can be at most 200 characters.",
      });
      expect(await scan(id, "WHT-750", 5)).toEqual({
        ok: false,
        error:
          "Only 4 units of White wine are still to be received on this transfer.",
      });
      const sent = shopify.requests.length;

      const finished = await receiveTransfer(
        dbA,
        null,
        RECEIVER,
        id,
        enabled(),
      );

      expect(finished).toEqual({
        ok: true,
        alreadyDone: false,
        receivedUnits: 8,
        completed: true,
      });
      expect(shopify.requests).toHaveLength(sent + 1);
      expect(levels()).toEqual({
        redSource: 6,
        whiteSource: 14,
        redDestination: 4,
        whiteDestination: 4,
      });
      const header = (await getTransfer(dbA, id))!;
      const { totals } = await getTransferLines(dbA, {
        transfer: header,
        filter: "all",
        page: 1,
      });
      expect(totals).toMatchObject({
        shipUnits: 10,
        receivedUnits: 8,
        rejectedUnits: 2,
        writtenOffUnits: 0,
        returnedUnits: 0,
        outstandingUnits: 0,
      });
      expect(transferStatusBadge(header.status, totals).label).toBe(
        "Received with rejects",
      );
      // Finished: rejects can no longer be changed.
      expect(await reject(0, null)).toEqual({
        ok: false,
        error: NOT_IN_TRANSIT,
      });
    });

    it("clears the reason when rejected units are set back to zero", async () => {
      const id = await shippedTransfer();
      const red = await lineOf(id, RED);
      await setTransferRejectedQuantity(dbA, {
        lineId: red.id,
        rejectedQty: 1,
        note: "Cork damage",
      });

      await setTransferRejectedQuantity(dbA, {
        lineId: red.id,
        rejectedQty: 0,
        note: "Cork damage",
      });

      expect(await lineOf(id, RED)).toMatchObject({
        rejectedQty: 0,
        rejectNote: null,
      });
    });

    it("sends nothing and keeps the counted units while the kill switch is off", async () => {
      const id = await shippedTransfer();
      await scan(id, "RED-750", 2);
      const sent = shopify.requests.length;

      expect(
        await postTransferReceipt(dbA, null, RECEIVER, id, switchedOff()),
      ).toEqual({
        ok: false,
        error: SWITCHED_OFF,
        problems: [],
        blocker: null,
      });
      expect(
        await receiveTransfer(dbA, null, RECEIVER, id, switchedOff()),
      ).toMatchObject({ ok: false, error: SWITCHED_OFF });

      expect(shopify.requests).toHaveLength(sent);
      expect(await operations("TransferReceipt", id)).toEqual([]);
      expect(await load(id)).toMatchObject({ status: "IN_TRANSIT" });
      expect(
        (await load(id)).lineItems.map((l) => l.pendingReceiveQty),
      ).toEqual([2, 0]);
    });
  });

  describe("closing a transfer short", () => {
    /** In transit with 3 of 4 red received: 1 red and 6 white are missing. */
    async function partlyReceived() {
      const id = await shippedTransfer();
      await scan(id, "RED-750", 3);
      const posted = await postTransferReceipt(
        dbA,
        null,
        RECEIVER,
        id,
        enabled(),
      );
      if (!posted.ok) throw new Error(posted.error);
      return id;
    }

    const close = (
      id: string,
      resolution: unknown,
      options: ExecuteInventoryOperationOptions = enabled(),
    ) => closeTransfer(dbA, null, RECEIVER, id, { resolution }, options);

    it("asks what to do with missing units before it closes", async () => {
      const id = await partlyReceived();
      const sent = shopify.requests.length;

      for (const resolution of [undefined, "", "LOST"]) {
        expect(await close(id, resolution)).toMatchObject({
          ok: false,
          error: expect.stringContaining(
            "7 units shipped on this transfer did not arrive.",
          ),
        });
      }
      expect(shopify.requests).toHaveLength(sent);
      expect((await load(id)).status).toBe("IN_TRANSIT");
    });

    it("puts missing units back into stock at the source", async () => {
      const id = await partlyReceived();
      const closedAt = new Date("2026-11-14T15:00:00Z");

      const closed = await closeTransfer(
        dbA,
        null,
        RECEIVER,
        id,
        { resolution: "RETURNED" },
        { ...enabled(), now: () => closedAt },
      );

      expect(closed).toEqual({
        ok: true,
        alreadyDone: false,
        missingUnits: 7,
        resolution: "RETURNED",
      });
      expect(levels()).toEqual({
        redSource: 7,
        whiteSource: 20,
        redDestination: 3,
        whiteDestination: 0,
      });
      expect(await load(id)).toMatchObject({
        status: "RECEIVED",
        receivedAt: closedAt,
        receivedByUserId: "77",
        shortResolution: "RETURNED",
      });
      expect(
        (await load(id)).lineItems.map((l) => [
          l.shopifyVariantId,
          l.receivedQty,
          l.returnedQty,
        ]),
      ).toEqual([
        [RED, 3, 1],
        [WHITE, 0, 6],
      ]);
      const shipment = await operations("TransferShipment", id);
      expect(shipment).toHaveLength(2);
      expect(shipment[1]).toMatchObject({
        status: "APPLIED",
        reason: "movement_canceled",
        actorShopifyUserId: "77",
      });
      expect(
        shipment[1].lines.map((l) => [
          l.inventoryItemGid,
          l.locationGid,
          l.delta,
        ]),
      ).toEqual([
        [item(101), SOURCE, 1],
        [item(102), SOURCE, 6],
      ]);

      const sent = shopify.requests.length;
      expect(await close(id, "RETURNED")).toEqual({
        ok: true,
        alreadyDone: true,
        missingUnits: 0,
        resolution: null,
      });
      expect(await scan(id, "WHT-750")).toEqual({
        ok: false,
        error: NOT_IN_TRANSIT,
      });
      expect(
        await postTransferReceipt(dbA, null, RECEIVER, id, enabled()),
      ).toMatchObject({ ok: true, alreadyDone: true });
      expect(shopify.requests).toHaveLength(sent);

      const header = (await getTransfer(dbA, id))!;
      const { totals } = await getTransferLines(dbA, {
        transfer: header,
        filter: "all",
        page: 1,
      });
      expect(totals).toMatchObject({
        shipUnits: 10,
        receivedUnits: 3,
        returnedUnits: 7,
        writtenOffUnits: 0,
        outstandingUnits: 0,
      });
      expect(transferStatusBadge(header.status, totals).label).toBe(
        "Closed short",
      );
    });

    it("writes missing units off without sending anything to Shopify", async () => {
      const id = await partlyReceived();
      const sent = shopify.requests.length;

      expect(await close(id, "WRITTEN_OFF")).toEqual({
        ok: true,
        alreadyDone: false,
        missingUnits: 7,
        resolution: "WRITTEN_OFF",
      });

      expect(shopify.requests).toHaveLength(sent);
      expect(levels()).toEqual({
        redSource: 6,
        whiteSource: 14,
        redDestination: 3,
        whiteDestination: 0,
      });
      expect(await load(id)).toMatchObject({
        status: "RECEIVED",
        shortResolution: "WRITTEN_OFF",
      });
      expect((await load(id)).lineItems.map((l) => l.returnedQty)).toEqual([
        0, 0,
      ]);
      const header = (await getTransfer(dbA, id))!;
      const view = await getTransferLines(dbA, {
        transfer: header,
        filter: "all",
        page: 1,
      });
      expect(view.totals).toMatchObject({
        receivedUnits: 3,
        returnedUnits: 0,
        writtenOffUnits: 7,
      });
      expect(view.lines.map((l) => [l.title, l.writtenOffQty])).toEqual([
        ["Red wine", 1],
        ["White wine", 6],
      ]);
    });

    it("finishes a transfer whose remaining units were all rejected, with nothing to decide", async () => {
      const id = await shippedTransfer([[RED, 4]]);
      const red = await lineOf(id, RED);
      await setTransferRejectedQuantity(dbA, {
        lineId: red.id,
        rejectedQty: 4,
        note: "Wrong vintage",
      });
      const sent = shopify.requests.length;

      expect(await close(id, undefined)).toEqual({
        ok: true,
        alreadyDone: false,
        missingUnits: 0,
        resolution: null,
      });

      expect(shopify.requests).toHaveLength(sent);
      expect(await load(id)).toMatchObject({
        status: "RECEIVED",
        shortResolution: null,
      });
      expect(levels()).toMatchObject({ redSource: 6, redDestination: 0 });
    });

    it("does not close a draft, a Shopify-managed transfer, or one with units counted in and not posted", async () => {
      const draft = await draftTransfer();
      expect(await close(draft, "RETURNED")).toMatchObject({
        ok: false,
        error: "Only a transfer that is in transit can be closed.",
      });

      const id = await partlyReceived();
      await scan(id, "WHT-750", 2);
      expect(await close(id, "RETURNED")).toMatchObject({
        ok: false,
        error: expect.stringContaining(
          "Units are counted in and not posted yet.",
        ),
      });

      const white = await lineOf(id, WHITE);
      await setTransferReceiveQuantity(dbA, { lineId: white.id, quantity: 0 });
      await prisma.transferOrder.update({
        where: { id },
        data: { shopifyTransferId: "gid://shopify/InventoryTransfer/1" },
      });
      expect(await close(id, "RETURNED")).toMatchObject({
        ok: false,
        error: expect.stringContaining("Receive it in Shopify admin"),
      });

      expect((await load(id)).status).toBe("IN_TRANSIT");
      expect(levels()).toMatchObject({ redSource: 6, whiteSource: 14 });
    });

    it("stays in transit when part of the return fails, takes no receipt meanwhile, and finishes on the next close", async () => {
      const id = await shippedTransfer();
      rejectNextChangeAt(1);

      const failed = await close(id, "RETURNED");

      expect(failed).toMatchObject({
        ok: false,
        error: expect.stringContaining("The transfer stays in transit."),
        problems: [{ shopifyVariantId: WHITE, title: "White wine" }],
      });
      expect((await load(id)).status).toBe("IN_TRANSIT");
      expect(levels()).toMatchObject({ redSource: 10, whiteSource: 14 });
      expect((await load(id)).lineItems.map((l) => l.returnedQty)).toEqual([
        0, 0,
      ]);

      // Part of the stock is back at the source, so none of it may also be
      // received at the destination.
      const sent = shopify.requests.length;
      expect(
        await receiveTransfer(dbA, null, RECEIVER, id, enabled()),
      ).toMatchObject({
        ok: false,
        error: expect.stringContaining(
          "Closing this transfer was started and part of its stock is already back at the source",
        ),
      });
      expect(shopify.requests).toHaveLength(sent);
      expect(
        (await load(id)).lineItems.map((l) => l.pendingReceiveQty),
      ).toEqual([0, 0]);

      expect(await close(id, "RETURNED")).toEqual({
        ok: true,
        alreadyDone: false,
        missingUnits: 10,
        resolution: "RETURNED",
      });
      expect(shopify.requests.at(-1)!.changes).toEqual([
        expect.objectContaining({ inventoryItemId: item(102), delta: 6 }),
      ]);
      expect(levels()).toEqual({
        redSource: 10,
        whiteSource: 20,
        redDestination: 0,
        whiteDestination: 0,
      });
      expect(await load(id)).toMatchObject({
        status: "RECEIVED",
        shortResolution: "RETURNED",
      });
    });

    it("returns nothing to the source while the kill switch is off", async () => {
      const id = await partlyReceived();
      const sent = shopify.requests.length;

      expect(await close(id, "RETURNED", switchedOff())).toEqual({
        ok: false,
        error: SWITCHED_OFF,
        problems: [],
        blocker: null,
      });

      expect(shopify.requests).toHaveLength(sent);
      expect(await operations("TransferShipment", id)).toHaveLength(1);
      expect((await load(id)).status).toBe("IN_TRANSIT");
    });

    it("takes no posted receipt while a return is unfinished", async () => {
      const id = await shippedTransfer();
      rejectNextChangeAt(1);
      await close(id, "RETURNED");
      // Counted in on another device before it saw the close.
      expect(await scan(id, "RED-750", 1)).toMatchObject({ ok: true });
      const sent = shopify.requests.length;

      expect(
        await postTransferReceipt(dbA, null, RECEIVER, id, enabled()),
      ).toEqual({
        ok: false,
        error:
          "Closing this transfer was started and part of its stock is already back at the source, so nothing more can be received. Close the transfer again to finish.",
        problems: [],
        blocker: null,
      });

      expect(shopify.requests).toHaveLength(sent);
      expect(await lineOf(id, RED)).toMatchObject({
        receivedQty: 0,
        pendingReceiveQty: 1,
      });
      expect(levels()).toMatchObject({ redDestination: 0, redSource: 10 });
    });

    it("does not close while the last receipt is still on its way to Shopify", async () => {
      const id = await shippedTransfer();
      await scan(id, "RED-750", 3);
      shopify.loseNextResponse();
      expect(
        await postTransferReceipt(dbA, null, RECEIVER, id, enabled()),
      ).toMatchObject({ ok: false });
      // Shopify added the units; its answer never arrived.
      expect(levels()).toMatchObject({ redDestination: 3 });
      const red = await lineOf(id, RED);
      expect(
        await setTransferReceiveQuantity(dbA, {
          lineId: red.id,
          quantity: 0,
          transferId: id,
        }),
      ).toEqual({ ok: true });
      const sent = shopify.requests.length;

      expect(await close(id, "WRITTEN_OFF")).toEqual({
        ok: false,
        error:
          "The last receipt has not finished posting. Post the receipt again, then close the transfer.",
        problems: [],
        blocker: null,
      });
      expect(shopify.requests).toHaveLength(sent);
      expect((await load(id)).status).toBe("IN_TRANSIT");

      // Posting again confirms the lost receipt, then takes back the units
      // that are no longer counted in.
      expect(
        await postTransferReceipt(dbA, null, RECEIVER, id, enabled()),
      ).toEqual({
        ok: true,
        alreadyDone: false,
        receivedUnits: 0,
        completed: false,
      });
      expect(levels()).toMatchObject({ redDestination: 0, redSource: 6 });

      expect(await close(id, "WRITTEN_OFF")).toEqual({
        ok: true,
        alreadyDone: false,
        missingUnits: 10,
        resolution: "WRITTEN_OFF",
      });
    });

    it("adds no stock at the destination for a transfer the ledger never saw leave", async () => {
      const id = await draftTransfer();
      await prisma.transferOrder.update({
        where: { id },
        data: { status: "IN_TRANSIT" },
      });
      expect(await scan(id, "RED-750", 2)).toMatchObject({ ok: true });
      const refusal = {
        ok: false,
        error:
          "ProPo has no complete record of this transfer leaving the source location, so it will not add stock at the destination.",
        problems: [],
        blocker: null,
      };

      expect(
        await postTransferReceipt(dbA, null, RECEIVER, id, enabled()),
      ).toEqual(refusal);
      expect(await receiveTransfer(dbA, null, RECEIVER, id, enabled())).toEqual(
        refusal,
      );

      expect(shopify.requests).toHaveLength(0);
      expect(await prisma.inventoryOperation.count()).toBe(0);
      expect(await lineOf(id, RED)).toMatchObject({
        receivedQty: 0,
        pendingReceiveQty: 2,
      });
      expect(levels()).toMatchObject({
        redDestination: 0,
        whiteDestination: 0,
      });
    });

    it("neither returns nor writes off units of a transfer the ledger never saw leave", async () => {
      const id = await draftTransfer();
      await prisma.transferOrder.update({
        where: { id },
        data: { status: "IN_TRANSIT" },
      });

      for (const resolution of ["RETURNED", "WRITTEN_OFF"]) {
        expect(await close(id, resolution)).toEqual({
          ok: false,
          error:
            "ProPo has no complete record of this transfer leaving the source location, so it will not add stock at the destination.",
          problems: [],
          blocker: null,
        });
      }

      expect(shopify.requests).toHaveLength(0);
      expect(await prisma.inventoryOperation.count()).toBe(0);
      expect(await load(id)).toMatchObject({
        status: "IN_TRANSIT",
        shortResolution: null,
      });
      expect(levels()).toMatchObject({ redSource: 10, whiteSource: 20 });
    });
  });

  describe("shipping in several shipments", () => {
    const pick = (lineId: string, pickedQty: number, db: TenantDb = dbA) =>
      setTransferPickedQuantity(db, { lineId, pickedQty });
    const shipNext = (
      id: string,
      options: Parameters<typeof shipNextTransferShipment>[4] = enabled(),
    ) => shipNextTransferShipment(dbA, null, STAFF, id, options);
    const quantities = async (id: string) =>
      (await load(id)).lineItems.map((l) => [
        l.shopifyVariantId,
        l.shippedQty,
        l.pickedQty,
      ]);
    const shipmentLines = async (id: string) =>
      (await operations("TransferShipment", id)).map((operation) =>
        operation.lines.map((l) => [
          l.inventoryItemGid,
          l.locationGid,
          l.delta,
        ]),
      );

    /** A draft of 4 red and 6 white that ships in parts, with these units picked. */
    async function partsDraft(picked: { red?: number; white?: number } = {}) {
      const id = await draftTransfer();
      const set = await setTransferShipsInParts(dbA, {
        transferId: id,
        shipsInParts: true,
      });
      if (!set.ok) throw new Error(set.error);
      const red = await lineOf(id, RED);
      const white = await lineOf(id, WHITE);
      if (picked.red) await pick(red.id, picked.red);
      if (picked.white) await pick(white.id, picked.white);
      return { id, red, white };
    }

    /** In transit in parts: 1 of 4 red has left the source, no white yet. */
    async function firstShipmentSent() {
      const draft = await partsDraft({ red: 1 });
      const shipped = await shipTransfer(dbA, null, STAFF, draft.id, enabled());
      if (!shipped.ok) throw new Error(shipped.error);
      return draft;
    }

    it("switches a draft between one shipment and several, and no other transfer", async () => {
      const id = await draftTransfer();
      expect((await load(id)).shipsInParts).toBe(false);

      expect(
        await setTransferShipsInParts(dbA, {
          transferId: id,
          shipsInParts: true,
        }),
      ).toEqual({ ok: true });
      expect((await load(id)).shipsInParts).toBe(true);
      expect(
        await setTransferShipsInParts(dbA, {
          transferId: id,
          shipsInParts: false,
        }),
      ).toEqual({ ok: true });
      expect((await load(id)).shipsInParts).toBe(false);

      const shipped = await shippedTransfer();
      expect(
        await setTransferShipsInParts(dbA, {
          transferId: shipped,
          shipsInParts: true,
        }),
      ).toEqual({
        ok: false,
        error: "Only a draft can be changed between one shipment and several.",
      });
      expect((await load(shipped)).shipsInParts).toBe(false);
      expect(
        await setTransferShipsInParts(dbA, {
          transferId: "missing",
          shipsInParts: true,
        }),
      ).toEqual({ ok: false, error: "Transfer not found" });
    });

    it("ships nothing while no units are entered for the first shipment", async () => {
      const { id } = await partsDraft();

      expect(await shipTransfer(dbA, null, STAFF, id, enabled())).toMatchObject(
        {
          ok: false,
          error:
            "No units are entered to ship now. Enter the units of at least one item that leave with this shipment.",
        },
      );
      expect(shopify.requests).toHaveLength(0);
      expect((await load(id)).status).toBe("DRAFT");
    });

    it("sends only the picked units with the first shipment and keeps the rest to ship later", async () => {
      const { id } = await partsDraft({ red: 1 });
      const shippedAt = new Date("2026-11-20T09:00:00Z");

      const shipped = await shipTransfer(dbA, null, STAFF, id, {
        ...enabled(),
        now: () => shippedAt,
      });

      expect(shipped).toEqual({ ok: true, alreadyDone: false });
      expect(levels()).toEqual({
        redSource: 9,
        whiteSource: 20,
        redDestination: 0,
        whiteDestination: 0,
      });
      expect(await load(id)).toMatchObject({
        status: "IN_TRANSIT",
        shipsInParts: true,
        shippedAt,
        shippedByUserId: "42",
      });
      // Nothing of the white has left; nothing is picked for the next shipment yet.
      expect(await quantities(id)).toEqual([
        [RED, 1, 0],
        [WHITE, 0, 0],
      ]);
      expect(await shipmentLines(id)).toEqual([[[item(101), SOURCE, -1]]]);

      // Pressing ship again sends nothing more.
      const sent = shopify.requests.length;
      expect(await shipTransfer(dbA, null, STAFF, id, enabled())).toEqual({
        ok: true,
        alreadyDone: true,
      });
      expect(shopify.requests).toHaveLength(sent);
    });

    it("ships in one go when every unit is entered for the first shipment", async () => {
      const { id } = await partsDraft({ red: 4, white: 6 });

      await shipTransfer(dbA, null, STAFF, id, enabled());

      // Nothing is left to ship, so the transfer is written like any other.
      expect(await load(id)).toMatchObject({
        status: "IN_TRANSIT",
        shipsInParts: false,
      });
      expect(await quantities(id)).toEqual([
        [RED, 4, 4],
        [WHITE, 6, 6],
      ]);
    });

    it("writes a transfer that ships in one go as before, with its shipped units on each line", async () => {
      const id = await draftTransfer();
      await pick((await lineOf(id, RED)).id, 3);

      await shipTransfer(dbA, null, STAFF, id, enabled());

      expect((await load(id)).shipsInParts).toBe(false);
      expect(await quantities(id)).toEqual([
        [RED, 3, 3],
        [WHITE, 6, 6],
      ]);
    });

    it("takes the units of the next shipment, up to what has not shipped", async () => {
      const { id, red, white } = await firstShipmentSent();

      expect(await pick(red.id, 3)).toEqual({ ok: true });
      expect(await pick(white.id, 6)).toEqual({ ok: true });
      expect(await pick(red.id, 4)).toEqual({
        ok: false,
        error: "Only 3 units of this item have not shipped yet.",
      });
      expect(await pick(white.id, -1)).toEqual({
        ok: false,
        error: "Enter the picked quantity as a whole number of 0 or more.",
      });
      expect(await quantities(id)).toEqual([
        [RED, 1, 3],
        [WHITE, 0, 6],
      ]);
      // Entering units moves no stock.
      expect(levels()).toMatchObject({ redSource: 9, whiteSource: 20 });
    });

    it("takes no units for a next shipment on a transfer that shipped in one go, or from another shop", async () => {
      const whole = await shippedTransfer();
      expect(await pick((await lineOf(whole, RED)).id, 1)).toEqual({
        ok: false,
        error: NOT_DRAFT,
      });

      const { id, red } = await firstShipmentSent();
      expect(await pick(red.id, 1, dbB)).toEqual({
        ok: false,
        error: "Transfer line not found",
      });
      expect(await quantities(id)).toEqual([
        [RED, 1, 0],
        [WHITE, 0, 0],
      ]);
    });

    it("sends the next shipment, and writes the transfer like any other once the last units have left", async () => {
      const { id, red, white } = await firstShipmentSent();
      await pick(red.id, 2);
      await pick(white.id, 6);

      expect(await shipNext(id)).toEqual({
        ok: true,
        alreadyDone: false,
        shippedUnits: 8,
        stillToShipUnits: 1,
      });
      expect(levels()).toMatchObject({ redSource: 7, whiteSource: 14 });
      expect(await load(id)).toMatchObject({
        status: "IN_TRANSIT",
        shipsInParts: true,
      });
      expect(await quantities(id)).toEqual([
        [RED, 3, 0],
        [WHITE, 6, 0],
      ]);

      await pick(red.id, 1);
      expect(await shipNext(id)).toEqual({
        ok: true,
        alreadyDone: false,
        shippedUnits: 1,
        stillToShipUnits: 0,
      });
      expect(levels()).toMatchObject({ redSource: 6, whiteSource: 14 });
      expect((await load(id)).shipsInParts).toBe(false);
      expect(await quantities(id)).toEqual([
        [RED, 4, 4],
        [WHITE, 6, 6],
      ]);
      // One ledger entry per shipment, each as the staff member who sent it.
      expect(await shipmentLines(id)).toEqual([
        [[item(101), SOURCE, -1]],
        [
          [item(101), SOURCE, -2],
          [item(102), SOURCE, -6],
        ],
        [[item(101), SOURCE, -1]],
      ]);

      // Nothing is left to ship.
      const sent = shopify.requests.length;
      expect(await shipNext(id)).toMatchObject({
        ok: false,
        error: "Nothing on this transfer is waiting to ship.",
      });
      expect(shopify.requests).toHaveLength(sent);
    });

    it("refuses a next shipment with no units, on a draft, when switched off, and on a transfer that shipped in one go", async () => {
      const { id, red } = await firstShipmentSent();
      const sent = shopify.requests.length;

      expect(await shipNext(id)).toMatchObject({
        ok: false,
        error:
          "No units are entered to ship now. Enter the units of at least one item that leave with this shipment.",
      });
      await pick(red.id, 2);
      expect(await shipNext(id, switchedOff())).toMatchObject({
        ok: false,
        error: SWITCHED_OFF,
      });
      expect(await shipNext((await partsDraft({ red: 1 })).id)).toMatchObject({
        ok: false,
        error: "This transfer has not shipped yet. Ship it first.",
      });
      expect(await shipNext(await shippedTransfer())).toMatchObject({
        ok: false,
        error: "Nothing on this transfer is waiting to ship.",
      });
      expect(
        await shipNextTransferShipment(dbB, null, STAFF, id, enabled()),
      ).toMatchObject({ ok: false, error: "Transfer not found" });
      // Only the shipments of the two other transfers were sent meanwhile.
      expect(await shipmentLines(id)).toHaveLength(1);
      expect(shopify.requests).toHaveLength(sent + 1);
      expect(await quantities(id)).toEqual([
        [RED, 1, 2],
        [WHITE, 0, 0],
      ]);
    });

    it("checks the source for the units of the next shipment only", async () => {
      const { id, red } = await firstShipmentSent();
      await pick(red.id, 3);
      const sent = shopify.requests.length;

      const short = await shipNext(id, {
        ...enabled(),
        readQuantities: reader({ [`${item(101)}|${SOURCE}`]: 2 }),
      });

      expect(short).toMatchObject({
        ok: false,
        blocker: "SOURCE_SHORT",
        problems: [
          {
            title: "Red wine",
            message:
              "Shopify shows 2 available at the source; the transfer takes 3 units.",
          },
        ],
      });
      expect(shopify.requests).toHaveLength(sent);

      expect(
        await shipNext(id, {
          ...enabled(),
          readQuantities: reader({ [`${item(101)}|${SOURCE}`]: 2 }),
          allowShortSource: true,
        }),
      ).toEqual({
        ok: true,
        alreadyDone: false,
        shippedUnits: 3,
        stillToShipUnits: 6,
      });
    });

    it("finishes a next shipment that Shopify applied only in part, without sending a confirmed change twice", async () => {
      const { id, red, white } = await firstShipmentSent();
      await pick(red.id, 2);
      await pick(white.id, 6);

      rejectNextChangeAt(1);
      const partly = await shipNext(id);

      expect(partly).toMatchObject({ ok: false });
      // The red left the source; the transfer does not show it as shipped yet.
      expect(levels()).toMatchObject({ redSource: 7, whiteSource: 20 });
      expect(await quantities(id)).toEqual([
        [RED, 1, 2],
        [WHITE, 0, 6],
      ]);
      // Nothing is received while the source is out of line with the transfer.
      await scan(id, "RED-750", 1);
      expect(
        await postTransferReceipt(dbA, null, RECEIVER, id, enabled()),
      ).toMatchObject({
        ok: false,
        error: expect.stringContaining(
          "The last shipment of this transfer did not finish",
        ),
      });

      expect(await shipNext(id)).toEqual({
        ok: true,
        alreadyDone: false,
        shippedUnits: 8,
        stillToShipUnits: 1,
      });
      expect(levels()).toMatchObject({ redSource: 7, whiteSource: 14 });
      expect(await quantities(id)).toEqual([
        [RED, 3, 0],
        [WHITE, 6, 0],
      ]);
      const sent = (await shipmentLines(id)).flat();
      expect(sent.filter(([itemId]) => itemId === item(101))).toEqual([
        [item(101), SOURCE, -1],
        [item(101), SOURCE, -2],
      ]);
    });

    it("puts back what an unfinished shipment took out when its units are set back to none", async () => {
      const { id, red, white } = await firstShipmentSent();
      await pick(red.id, 2);
      await pick(white.id, 6);
      rejectNextChangeAt(1);
      await shipNext(id);
      expect(levels()).toMatchObject({ redSource: 7 });

      await pick(red.id, 0);
      await pick(white.id, 0);
      expect(await shipNext(id)).toEqual({
        ok: true,
        alreadyDone: false,
        shippedUnits: 0,
        stillToShipUnits: 9,
      });

      expect(levels()).toMatchObject({ redSource: 9, whiteSource: 20 });
      expect(await quantities(id)).toEqual([
        [RED, 1, 0],
        [WHITE, 0, 0],
      ]);
    });

    it("receives what has shipped and stays open for what has not", async () => {
      const { id, red, white } = await firstShipmentSent();

      // Only the one unit that left can be counted in.
      expect(await scan(id, "RED-750", 2)).toEqual({
        ok: false,
        error:
          "Only 1 unit of Red wine is still to be received on this transfer.",
      });
      // No white has left the source yet, and the refusal says so.
      expect(await scan(id, "WHT-750")).toEqual({
        ok: false,
        error:
          "No more White wine can be received yet: 6 units have not left the source.",
      });

      const first = await receiveTransfer(dbA, null, RECEIVER, id, enabled());
      expect(first).toEqual({
        ok: true,
        alreadyDone: false,
        receivedUnits: 1,
        completed: false,
      });
      expect(await load(id)).toMatchObject({
        status: "IN_TRANSIT",
        receivedAt: null,
      });
      expect(levels()).toMatchObject({ redDestination: 1 });

      await pick(red.id, 3);
      await pick(white.id, 6);
      await shipNext(id);
      const last = await receiveTransfer(dbA, null, RECEIVER, id, enabled());

      expect(last).toEqual({
        ok: true,
        alreadyDone: false,
        receivedUnits: 9,
        completed: true,
      });
      expect((await load(id)).status).toBe("RECEIVED");
      expect(levels()).toEqual({
        redSource: 6,
        whiteSource: 14,
        redDestination: 4,
        whiteDestination: 6,
      });
    });

    it("closes with units that never shipped left in stock at the source", async () => {
      const { id, red } = await firstShipmentSent();
      await receiveTransfer(dbA, null, RECEIVER, id, enabled());
      // Units entered for a shipment that is never sent.
      await pick(red.id, 2);
      const sent = shopify.requests.length;

      const closed = await closeTransfer(
        dbA,
        null,
        RECEIVER,
        id,
        { resolution: null },
        enabled(),
      );

      expect(closed).toEqual({
        ok: true,
        alreadyDone: false,
        missingUnits: 0,
        resolution: null,
      });
      // Closing moved no stock: the nine units that never shipped are where they were.
      expect(shopify.requests).toHaveLength(sent);
      expect(levels()).toEqual({
        redSource: 9,
        whiteSource: 20,
        redDestination: 1,
        whiteDestination: 0,
      });
      expect(await load(id)).toMatchObject({
        status: "RECEIVED",
        shipsInParts: false,
        shortResolution: null,
      });
      expect(await quantities(id)).toEqual([
        [RED, 1, 1],
        [WHITE, 0, 0],
      ]);
      // Nothing more ships or is entered to ship on a closed transfer.
      expect(await pick(red.id, 1)).toEqual({ ok: false, error: NOT_DRAFT });
      expect(await shipNext(id)).toMatchObject({
        ok: false,
        error: "Nothing on this transfer is waiting to ship.",
      });
    });

    it("returns to the source only units that shipped when it is closed short", async () => {
      const { id, red, white } = await firstShipmentSent();
      await pick(red.id, 1);
      await pick(white.id, 2);
      await shipNext(id);
      await scan(id, "RED-750", 1);
      await postTransferReceipt(dbA, null, RECEIVER, id, enabled());
      expect(levels()).toMatchObject({ redSource: 8, whiteSource: 18 });

      const closed = await closeTransfer(
        dbA,
        null,
        RECEIVER,
        id,
        { resolution: "RETURNED" },
        enabled(),
      );

      // One red and two white shipped and did not arrive.
      expect(closed).toMatchObject({ ok: true, missingUnits: 3 });
      expect(levels()).toEqual({
        redSource: 9,
        whiteSource: 20,
        redDestination: 1,
        whiteDestination: 0,
      });
      expect(
        (await load(id)).lineItems.map((l) => [
          l.shopifyVariantId,
          l.shippedQty,
          l.receivedQty,
          l.returnedQty,
        ]),
      ).toEqual([
        [RED, 2, 1, 1],
        [WHITE, 2, 0, 2],
      ]);
    });

    it("puts back what an unfinished shipment took out when the transfer is closed instead", async () => {
      const { id, red, white } = await firstShipmentSent();
      await receiveTransfer(dbA, null, RECEIVER, id, enabled());
      await pick(red.id, 2);
      await pick(white.id, 6);
      rejectNextChangeAt(1);
      await shipNext(id);
      expect(levels()).toMatchObject({ redSource: 7, whiteSource: 20 });

      const closed = await closeTransfer(
        dbA,
        null,
        RECEIVER,
        id,
        { resolution: null },
        enabled(),
      );

      expect(closed).toMatchObject({ ok: true, missingUnits: 0 });
      expect(levels()).toMatchObject({ redSource: 9, whiteSource: 20 });
      expect(await load(id)).toMatchObject({
        status: "RECEIVED",
        shipsInParts: false,
      });
    });

    it("tells the page what is still to ship and when a later shipment did not finish", async () => {
      const { id, red, white } = await firstShipmentSent();
      const read = async () => {
        const header = (await getTransfer(dbA, id))!;
        const lines = await getTransferLines(dbA, {
          transfer: header,
          filter: "open",
          page: 1,
        });
        return {
          header,
          lines,
          attention: transferAttention(
            header.status,
            lines.totals,
            transferLedgerStanding(await getTransferHistory(dbA, id)),
            header.shipsInParts,
          ),
        };
      };

      const first = await read();
      expect(first.header.shipsInParts).toBe(true);
      expect(first.attention).toBeNull();
      expect(first.lines.totals).toMatchObject({
        requestedUnits: 10,
        shipUnits: 1,
        outstandingUnits: 1,
        toShipUnits: 9,
        nextShipmentUnits: 0,
      });
      // A line with units still to ship is open even when nothing of it is in transit.
      expect(
        first.lines.lines.map((l) => [l.title, l.shipQty, l.toShipQty]),
      ).toEqual([
        ["Red wine", 1, 3],
        ["White wine", 0, 6],
      ]);
      expect(
        transferStatusBadge(first.header.status, first.lines.totals).label,
      ).toBe("Partly shipped");
      const [listed] = (await listTransfers(dbA, { view: "open", page: 1 }))
        .transfers;
      expect(listed.totals).toMatchObject({ shipUnits: 1, toShipUnits: 9 });
      expect(
        (await listTransferLinesForExport(dbA, first.header)).map((l) => [
          l.shipQty,
          l.toShipQty,
        ]),
      ).toEqual([
        [1, 3],
        [0, 6],
      ]);

      await pick(red.id, 2);
      await pick(white.id, 6);
      expect((await read()).lines.totals.nextShipmentUnits).toBe(8);
      rejectNextChangeAt(1);
      await shipNext(id);
      expect((await read()).attention).toBe("NEXT_SHIPMENT_UNFINISHED");

      await shipNext(id);
      const second = await read();
      expect(second.attention).toBeNull();
      expect(second.lines.totals).toMatchObject({
        shipUnits: 9,
        toShipUnits: 1,
        nextShipmentUnits: 0,
      });
    });

    it("sends one shipment when the next shipment is pressed twice at the same moment", async () => {
      const { id, red } = await firstShipmentSent();
      await pick(red.id, 2);

      const results = await Promise.all([shipNext(id), shipNext(id)]);

      // Two units left once, and one request is told so. The other is told
      // the shipment had already been sent, or is refused; it is never told
      // that units were shipped or put back.
      const done = results.flatMap((result) => (result.ok ? [result] : []));
      expect(done.filter((result) => result.shippedUnits === 2)).toEqual([
        { ok: true, alreadyDone: false, shippedUnits: 2, stillToShipUnits: 7 },
      ]);
      expect(done.filter((result) => result.shippedUnits !== 2)).toEqual(
        done.length === 2
          ? [
              {
                ok: true,
                alreadyDone: true,
                shippedUnits: 0,
                stillToShipUnits: 7,
              },
            ]
          : [],
      );
      expect(levels()).toMatchObject({ redSource: 7 });
      expect(await quantities(id)).toEqual([
        [RED, 3, 0],
        [WHITE, 0, 0],
      ]);
      const sent = (await shipmentLines(id)).flat();
      expect(sent).toEqual([
        [item(101), SOURCE, -1],
        [item(101), SOURCE, -2],
      ]);
    });

    it("does not call the transfer closed when its last shipment is pressed twice at the same moment", async () => {
      const { id, red, white } = await firstShipmentSent();
      await pick(red.id, 3);
      await pick(white.id, 6);

      const results = await Promise.all([shipNext(id), shipNext(id)]);

      const done = results.flatMap((result) => (result.ok ? [result] : []));
      expect(done.filter((result) => result.shippedUnits === 9)).toHaveLength(
        1,
      );
      for (const result of results) {
        if (result.ok) {
          expect(result.stillToShipUnits).toBe(0);
          expect(result.alreadyDone).toBe(result.shippedUnits === 0);
        } else {
          expect(result.error).not.toContain("was closed");
        }
      }
      expect(levels()).toMatchObject({ redSource: 6, whiteSource: 14 });
      expect(await load(id)).toMatchObject({
        status: "IN_TRANSIT",
        shipsInParts: false,
      });
      expect(await quantities(id)).toEqual([
        [RED, 4, 4],
        [WHITE, 6, 6],
      ]);
    });

    it("moves no stock for a next shipment that read the transfer before another press shipped the rest", async () => {
      const { id, red, white } = await firstShipmentSent();
      await pick(red.id, 3);

      // The first press reads the transfer (3 red picked, no white) and is
      // held up at its stock check. Meanwhile the white units are picked and
      // a second press ships everything that was left.
      let heldUp = false;
      let second: Awaited<ReturnType<typeof shipNext>> | undefined;
      const first = await shipNext(id, {
        ...enabled(),
        readQuantities: async (...args) => {
          if (!heldUp) {
            heldUp = true;
            await pick(white.id, 6);
            second = await shipNext(id);
          }
          return reader()(...args);
        },
      });

      expect(second).toEqual({
        ok: true,
        alreadyDone: false,
        shippedUnits: 9,
        stillToShipUnits: 0,
      });
      const afterSecond = [
        [item(101), SOURCE, -1],
        [item(101), SOURCE, -3],
        [item(102), SOURCE, -6],
      ];
      // The first press is refused and records nothing: its document had no
      // white units in it, and settling it would have put all six back.
      expect(first).toMatchObject({
        ok: false,
        error: expect.stringContaining(
          "This transfer was changed while its stock was being moved",
        ),
      });
      expect((await shipmentLines(id)).flat().sort()).toEqual(
        afterSecond.sort(),
      );
      expect(levels()).toMatchObject({ redSource: 6, whiteSource: 14 });
      expect(await load(id)).toMatchObject({
        status: "IN_TRANSIT",
        shipsInParts: false,
      });
      expect(await quantities(id)).toEqual([
        [RED, 4, 4],
        [WHITE, 6, 6],
      ]);
    });

    it("moves no stock for a next shipment whose units were changed after it read them", async () => {
      const { id, red, white } = await firstShipmentSent();
      await pick(red.id, 3);
      await pick(white.id, 2);
      const sent = shopify.requests.length;

      // Held up at its stock check, while the white units are set to none.
      let heldUp = false;
      const stale = await shipNext(id, {
        ...enabled(),
        readQuantities: async (...args) => {
          if (!heldUp) {
            heldUp = true;
            await pick(white.id, 0);
          }
          return reader()(...args);
        },
      });

      expect(stale).toMatchObject({ ok: false });
      expect(shopify.requests).toHaveLength(sent);
      expect(levels()).toMatchObject({ redSource: 9, whiteSource: 20 });
      expect(await quantities(id)).toEqual([
        [RED, 1, 3],
        [WHITE, 0, 0],
      ]);

      // The next press ships the transfer as it now stands.
      expect(await shipNext(id)).toEqual({
        ok: true,
        alreadyDone: false,
        shippedUnits: 3,
        stillToShipUnits: 6,
      });
      expect(levels()).toMatchObject({ redSource: 6, whiteSource: 20 });
    });

    it("does not let a draft be switched to several shipments while its shipment is part-way", async () => {
      const id = await draftTransfer();
      rejectNextChangeAt(1);
      await shipTransfer(dbA, null, STAFF, id, enabled());
      // The red units are out of the source and the transfer is still a draft.
      expect(levels()).toMatchObject({ redSource: 6, whiteSource: 20 });
      expect((await load(id)).status).toBe("DRAFT");

      expect(
        await setTransferShipsInParts(dbA, {
          transferId: id,
          shipsInParts: true,
        }),
      ).toEqual({
        ok: false,
        error: expect.stringContaining(
          "Shipping this transfer was started and did not finish",
        ),
      });
      expect((await load(id)).shipsInParts).toBe(false);

      // Shipping again finishes it as it was started.
      expect(await shipTransfer(dbA, null, STAFF, id, enabled())).toEqual({
        ok: true,
        alreadyDone: false,
      });
      expect(levels()).toMatchObject({ redSource: 6, whiteSource: 14 });
      expect(await load(id)).toMatchObject({
        status: "IN_TRANSIT",
        shipsInParts: false,
      });
    });

    it("does not switch a draft back to one shipment while its first shipment is part-way, and says that stock is out when its units are set to none", async () => {
      const { id, red, white } = await partsDraft({ red: 1, white: 2 });
      rejectNextChangeAt(1);
      await shipTransfer(dbA, null, STAFF, id, enabled());
      expect(levels()).toMatchObject({ redSource: 9, whiteSource: 20 });

      expect(
        await setTransferShipsInParts(dbA, {
          transferId: id,
          shipsInParts: false,
        }),
      ).toMatchObject({ ok: false });
      expect((await load(id)).shipsInParts).toBe(true);

      // With every unit set back to none there is nothing to ship; the
      // refusal says that stock is still out and how to get it back.
      await pick(red.id, 0);
      await pick(white.id, 0);
      const sent = shopify.requests.length;
      expect(await shipTransfer(dbA, null, STAFF, id, enabled())).toMatchObject(
        {
          ok: false,
          error: expect.stringContaining(
            "stock that the last try took out of the source is still out",
          ),
        },
      );
      expect(shopify.requests).toHaveLength(sent);

      expect(await cancelTransfer(dbA, null, STAFF, id, enabled())).toEqual({
        ok: true,
        alreadyDone: false,
      });
      expect(levels()).toMatchObject({ redSource: 10, whiteSource: 20 });
      expect((await load(id)).status).toBe("CANCELLED");
    });

    it("still calls a close that Shopify has not answered a close, on a transfer that ships in parts", async () => {
      const { id } = await firstShipmentSent();
      const attention = async () => {
        const header = (await getTransfer(dbA, id))!;
        const lines = await getTransferLines(dbA, {
          transfer: header,
          filter: "all",
          page: 1,
        });
        return transferAttention(
          header.status,
          lines.totals,
          transferLedgerStanding(await getTransferHistory(dbA, id)),
          header.shipsInParts,
        );
      };
      const close = () =>
        closeTransfer(
          dbA,
          null,
          RECEIVER,
          id,
          { resolution: "RETURNED" },
          enabled(),
        );

      // The return reaches Shopify, and its answer does not reach the app.
      shopify.loseNextResponse();
      expect(await close()).toMatchObject({ ok: false });

      expect((await load(id)).status).toBe("IN_TRANSIT");
      expect(await attention()).toBe("RETURN_UNFINISHED");

      expect(await close()).toMatchObject({ ok: true, resolution: "RETURNED" });
      expect(levels()).toMatchObject({ redSource: 10 });
      expect(await load(id)).toMatchObject({
        status: "RECEIVED",
        shipsInParts: false,
      });
    });

    it("never ships again a transfer that earlier code shipped whole while it was marked for several shipments", async () => {
      // Code from before this feature ships a draft whole, keeps the shipped
      // units in `pickedQty`, and leaves the flag and `shippedQty` alone.
      const id = await shippedTransfer();
      await prisma.transferLineItem.updateMany({
        where: { transferOrderId: id },
        data: { shippedQty: null },
      });
      await prisma.transferOrder.update({
        where: { id },
        data: { shipsInParts: true },
      });
      const red = await lineOf(id, RED);
      expect([red.pickedQty, red.shippedQty]).toEqual([4, null]);
      const sent = shopify.requests.length;

      // Its shipped units are not units picked for a next shipment.
      expect(await shipNext(id)).toMatchObject({
        ok: false,
        error: "Nothing on this transfer is waiting to ship.",
      });
      expect(await pick(red.id, 1)).toEqual({ ok: false, error: NOT_DRAFT });
      expect(await pick(red.id, 0)).toEqual({ ok: false, error: NOT_DRAFT });
      expect(shopify.requests).toHaveLength(sent);
      expect(levels()).toMatchObject({ redSource: 6, whiteSource: 14 });
      expect((await lineOf(id, RED)).pickedQty).toBe(4);

      // The pages read it as shipped in one go.
      expect((await getTransfer(dbA, id))!.shipsInParts).toBe(false);
      const listed = (
        await listTransfers(dbA, { view: "open", page: 1 })
      ).transfers.find((transfer) => transfer.id === id)!;
      expect(listed.shipsInParts).toBe(false);
      expect(listed.totals).toMatchObject({
        shipUnits: 10,
        toShipUnits: 0,
        nextShipmentUnits: 0,
      });

      // Receiving every shipped unit finishes it, like any other transfer.
      expect(
        await receiveTransfer(dbA, null, RECEIVER, id, enabled()),
      ).toMatchObject({ ok: true, completed: true });
      expect(await load(id)).toMatchObject({ status: "RECEIVED" });
    });

    it("refuses shipped units above the quantity a line asks for in the database", async () => {
      const { id, red } = await firstShipmentSent();

      await expect(
        prisma.transferLineItem.update({
          where: { id: red.id },
          data: { shippedQty: 5 },
        }),
      ).rejects.toThrow(/TransferLineItem_shippedQty_within_quantity/);
      await expect(
        prisma.transferLineItem.update({
          where: { id: red.id },
          data: { shippedQty: -1 },
        }),
      ).rejects.toThrow(/TransferLineItem_shippedQty_within_quantity/);
      expect((await lineOf(id, RED)).shippedQty).toBe(1);
    });
  });

  describe("what the pages read", () => {
    it("lists open and closed transfers newest first, with where their units stand", async () => {
      const draft = await draftTransfer([[ROSE, 2]]);
      const inTransit = await shippedTransfer();
      await scan(inTransit, "RED-750", 3);
      await postTransferReceipt(dbA, null, RECEIVER, inTransit, enabled());
      await scan(inTransit, "WHT-750", 2);
      const cancelled = await draftTransfer([[RED, 1]]);
      await cancelTransfer(dbA, null, STAFF, cancelled, enabled());

      const open = await listTransfers(dbA, { view: "open", page: 1 });
      expect(open.hasMore).toBe(false);
      expect(open.transfers.map((t) => [t.id, t.status])).toEqual([
        [inTransit, "IN_TRANSIT"],
        [draft, "DRAFT"],
      ]);
      expect(open.transfers[0].totals).toEqual({
        lineCount: 2,
        requestedUnits: 10,
        shipUnits: 10,
        receivedUnits: 3,
        countedInUnits: 2,
        rejectedUnits: 0,
        returnedUnits: 0,
        writtenOffUnits: 0,
        outstandingUnits: 5,
        toShipUnits: 0,
        nextShipmentUnits: 0,
      });
      expect(
        transferStatusBadge("IN_TRANSIT", open.transfers[0].totals).label,
      ).toBe("Partly received");
      expect(open.transfers[1].totals).toMatchObject({
        lineCount: 1,
        shipUnits: 2,
        outstandingUnits: 0,
      });

      const closed = await listTransfers(dbA, { view: "closed", page: 1 });
      expect(closed.transfers.map((t) => [t.id, t.status])).toEqual([
        [cancelled, "CANCELLED"],
      ]);
      // A cancelled transfer never left the source.
      expect(closed.transfers[0].totals).toMatchObject({
        requestedUnits: 1,
        shipUnits: 0,
      });
    });

    it("pages the list", async () => {
      for (let n = 0; n < 21; n += 1) await draftTransfer([]);

      const first = await listTransfers(dbA, { view: "open", page: 1 });
      const second = await listTransfers(dbA, { view: "open", page: 2 });

      expect(first.transfers).toHaveLength(20);
      expect(first.hasMore).toBe(true);
      expect(second.transfers).toHaveLength(1);
      expect(second.hasMore).toBe(false);
      expect(
        new Set([...first.transfers, ...second.transfers].map((t) => t.id))
          .size,
      ).toBe(21);
    });

    it("describes the lines of a transfer and narrows them to the ones still open", async () => {
      const id = await shippedTransfer();
      await scan(id, "RED-750", 4);
      await postTransferReceipt(dbA, null, RECEIVER, id, enabled());
      const white = await lineOf(id, WHITE);
      await setTransferRejectedQuantity(dbA, {
        lineId: white.id,
        rejectedQty: 1,
        note: "Leaking",
      });
      const header = (await getTransfer(dbA, id))!;

      const all = await getTransferLines(dbA, {
        transfer: header,
        filter: "all",
        page: 1,
      });
      expect(all).toMatchObject({ total: 2, page: 1, pageCount: 1 });
      expect(all.lines).toEqual([
        expect.objectContaining({
          shopifyVariantId: RED,
          title: "Red wine",
          sku: "RED-750",
          barcode: "5010001",
          shipQty: 4,
          receivedQty: 4,
          outstandingQty: 0,
        }),
        expect.objectContaining({
          shopifyVariantId: WHITE,
          title: "White wine",
          shipQty: 6,
          receivedQty: 0,
          rejectedQty: 1,
          rejectNote: "Leaking",
          outstandingQty: 5,
          writtenOffQty: 0,
        }),
      ]);

      const open = await getTransferLines(dbA, {
        transfer: header,
        filter: "open",
        page: 7,
      });
      expect(open).toMatchObject({ total: 1, page: 1, pageCount: 1 });
      expect(open.lines.map((l) => l.shopifyVariantId)).toEqual([WHITE]);
      expect(open.totals.lineCount).toBe(2);

      expect(
        (await listTransferLinesForExport(dbA, header)).map((l) => l.title),
      ).toEqual(["Red wine", "White wine"]);
    });

    it("reads a transfer for printing: every item, both addresses and where the units stand", async () => {
      const id = await shippedTransfer();
      await scan(id, "RED-750", 3);
      await postTransferReceipt(dbA, null, RECEIVER, id, enabled());
      await prisma.shopifyLocationFact.update({
        where: { id: "11" },
        data: {
          address1: "1 Cellar Lane",
          city: "Napa",
          provinceCode: "CA",
          zip: "94558",
          countryCode: "US",
        },
      });

      try {
        const paper = await readTransferPaper(dbA, id);

        expect(paper).toMatchObject({
          reference: `T-${id.slice(-6).toUpperCase()}`,
          statusLabel: "Partly received",
          source: {
            name: "Location 11",
            addressLines: ["1 Cellar Lane", "Napa, CA 94558", "US"],
          },
          destination: { name: "Location 12", addressLines: [] },
          totals: {
            lineCount: 2,
            shipUnits: 10,
            receivedUnits: 3,
            outstandingUnits: 7,
          },
        });
        expect(paper?.transfer.id).toBe(id);
        expect(
          paper?.lines.map((l) => [l.title, l.sku, l.shipQty, l.receivedQty]),
        ).toEqual([
          ["Red wine", "RED-750", 4, 3],
          ["White wine", "WHT-750", 6, 0],
        ]);
      } finally {
        await prisma.shopifyLocationFact.update({
          where: { id: "11" },
          data: {
            address1: null,
            city: null,
            provinceCode: null,
            zip: null,
            countryCode: null,
          },
        });
      }
    });

    it("prints a location Shopify no longer has without its old name", async () => {
      const id = await draftTransfer();
      await prisma.shopifyLocationFact.update({
        where: { id: "12" },
        data: {
          existenceState: "ABSENT",
          existenceKind: "ABSENT_CONFIRMED_QUERY",
          deletedAt: new Date("2026-11-12T09:00:00.000Z"),
          deletionSource: "CONFIRMED_QUERY",
        },
      });

      try {
        const paper = await readTransferPaper(dbA, id);

        expect(paper?.source.name).toBe("Location 11");
        expect(paper?.destination).toEqual({
          name: "Location no longer in Shopify",
          addressLines: [],
        });
      } finally {
        await prisma.shopifyLocationFact.update({
          where: { id: "12" },
          data: {
            existenceState: "LIVE",
            existenceKind: "LIVE_REFETCH",
            deletedAt: null,
            deletionSource: null,
          },
        });
      }
    });

    it("lays the papers out for the country the stock leaves from, read from the shop's own locations", async () => {
      const id = await draftTransfer();
      const country = (locationId: string, countryCode: string | null) =>
        prisma.shopifyLocationFact.update({
          where: { id: locationId },
          data: { countryCode },
        });
      const paperSize = async () =>
        (await readTransferPaper(dbA, id))?.paperSize;

      try {
        // No country synced: US Letter, as before.
        expect(await paperSize()).toBe("LETTER");
        // The other shop's location is in Germany; that is not this shop's paper.
        await country("21", "DE");
        expect(await paperSize()).toBe("LETTER");
        await country("11", "GB");
        expect(await paperSize()).toBe("A4");
        await country("11", "US");
        await country("12", "FR");
        expect(await paperSize()).toBe("LETTER");
        // Without a country at the source, the destination's decides.
        await country("11", null);
        expect(await paperSize()).toBe("A4");
      } finally {
        await Promise.all(
          ["11", "12", "21"].map((each) => country(each, null)),
        );
      }
    });

    it("never prints another shop's location, even when a transfer names it", async () => {
      const id = await draftTransfer();
      // No page can save this; it stands for a row that went wrong.
      await prisma.transferOrder.update({
        where: { id },
        data: { destinationLocationId: OTHER_SHOPS_LOCATION },
      });

      const paper = await readTransferPaper(dbA, id);

      expect(paper?.destination.name).toBe("Location no longer in Shopify");
      expect(JSON.stringify(paper)).not.toContain("Location 21");
    });

    it("reads a transfer's history from the ledger: what left, arrived and went back, and who did it", async () => {
      const id = await shippedTransfer();
      await scan(id, "RED-750", 3);
      await postTransferReceipt(dbA, null, RECEIVER, id, enabled());
      await closeTransfer(
        dbA,
        null,
        RECEIVER,
        id,
        { resolution: "RETURNED" },
        enabled(),
      );

      const history = await getTransferHistory(dbA, id);

      expect(
        history.map((event) => [
          event.leg,
          event.netUnits,
          event.staffUserId,
          event.staffName,
          event.status,
          event.unfinished,
          event.refusedChangeCount,
        ]),
      ).toEqual([
        ["shipment", -10, "42", "Dana Picker", "APPLIED", false, 0],
        ["receipt", 3, "77", "Sam Receiver", "APPLIED", false, 0],
        ["shipment", 7, "77", "Sam Receiver", "APPLIED", false, 0],
      ]);
    });

    it("shows a refused change in the history", async () => {
      const id = await draftTransfer();
      rejectNextChangeAt(1);
      await shipTransfer(dbA, null, STAFF, id, enabled());

      const [event, ...rest] = await getTransferHistory(dbA, id);

      expect(rest).toEqual([]);
      expect(event).toMatchObject({
        leg: "shipment",
        netUnits: -4,
        status: "PARTIALLY_APPLIED",
        refusedChangeCount: 1,
      });
    });

    /** What the transfer page is told is unfinished, read the way its loader reads it. */
    async function attention(id: string) {
      const header = (await getTransfer(dbA, id))!;
      const { totals } = await getTransferLines(dbA, {
        transfer: header,
        filter: "all",
        page: 1,
      });
      return transferAttention(
        header.status,
        totals,
        transferLedgerStanding(await getTransferHistory(dbA, id)),
      );
    }

    it("tells the page which step did not finish, until it is finished", async () => {
      const id = await draftTransfer();
      expect(await attention(id)).toBeNull();

      rejectNextChangeAt(1);
      await shipTransfer(dbA, null, STAFF, id, enabled());
      expect((await load(id)).status).toBe("DRAFT");
      expect(await attention(id)).toBe("SHIPMENT_UNFINISHED");

      await shipTransfer(dbA, null, STAFF, id, enabled());
      expect((await load(id)).status).toBe("IN_TRANSIT");
      expect(await attention(id)).toBeNull();

      // Units that are counted in and not posted are not out of line.
      await scan(id, "RED-750", 2);
      await scan(id, "WHT-750", 3);
      expect(await attention(id)).toBeNull();

      rejectNextChangeAt(1);
      await postTransferReceipt(dbA, null, RECEIVER, id, enabled());
      expect(await attention(id)).toBe("RECEIPT_UNFINISHED");

      await postTransferReceipt(dbA, null, RECEIVER, id, enabled());
      expect(await attention(id)).toBeNull();

      rejectNextChangeAt(1);
      await closeTransfer(
        dbA,
        null,
        RECEIVER,
        id,
        { resolution: "RETURNED" },
        enabled(),
      );
      expect((await load(id)).status).toBe("IN_TRANSIT");
      expect(await attention(id)).toBe("RETURN_UNFINISHED");

      await closeTransfer(
        dbA,
        null,
        RECEIVER,
        id,
        { resolution: "RETURNED" },
        enabled(),
      );
      expect((await load(id)).status).toBe("RECEIVED");
      expect(await attention(id)).toBeNull();
    });

    it("keeps pointing at a partly shipped draft until its stock is back", async () => {
      const id = await draftTransfer();
      rejectNextChangeAt(1);
      await shipTransfer(dbA, null, STAFF, id, enabled());

      rejectNextChangeAt(0);
      expect(
        await cancelTransfer(dbA, null, STAFF, id, enabled()),
      ).toMatchObject({ ok: false });
      expect((await load(id)).status).toBe("DRAFT");
      expect(await attention(id)).toBe("SHIPMENT_UNFINISHED");

      expect(await cancelTransfer(dbA, null, STAFF, id, enabled())).toEqual({
        ok: true,
        alreadyDone: false,
      });
      expect(levels()).toMatchObject({ redSource: 10, whiteSource: 20 });
      expect(await attention(id)).toBeNull();
    });

    it("points at a transfer in transit that the ledger never saw leave", async () => {
      const id = await draftTransfer();
      await prisma.transferOrder.update({
        where: { id },
        data: { status: "IN_TRANSIT" },
      });

      expect(await attention(id)).toBe("NO_SHIPMENT_RECORD");
    });
  });

  describe("labels for a transfer's items", () => {
    const labels = (db: TenantDb, id: string) =>
      readTransferLabelRun(db, id, null);

    it("counts the units asked for on a draft, and the units that left once it has shipped", async () => {
      const id = await draftTransfer();
      const red = await lineOf(id, RED);
      // Only 3 of the 4 red are picked: 3 ship.
      await setTransferPickedQuantity(dbA, { lineId: red.id, pickedQty: 3 });

      expect(await labels(dbA, id)).toEqual({
        ok: true,
        source: {
          transferId: id,
          draft: true,
          first: 1,
          last: 2,
          total: 2,
          next: null,
          capped: 0,
        },
        items: [
          { variantId: RED, count: 4 },
          { variantId: WHITE, count: 6 },
        ],
      });

      const shipped = await shipTransfer(dbA, null, STAFF, id, enabled());
      if (!shipped.ok) throw new Error(shipped.error);
      expect(await labels(dbA, id)).toMatchObject({
        source: { draft: false, total: 2 },
        items: [
          { variantId: RED, count: 3 },
          { variantId: WHITE, count: 6 },
        ],
      });
    });

    it("has none for a cancelled transfer", async () => {
      const id = await draftTransfer([[RED, 2]]);
      await cancelTransfer(dbA, null, STAFF, id, enabled());

      expect(await labels(dbA, id)).toEqual({
        ok: false,
        message: "That transfer was cancelled, so it has no units to label.",
      });
    });

    it("answers another shop's transfer exactly like one that does not exist", async () => {
      const id = await shippedTransfer();
      const unknown = await labels(dbA, "clxnosuchtransfer00000001");

      expect(unknown).toEqual({
        ok: false,
        message: "No transfer of this shop has those items.",
      });
      expect(await labels(dbB, id)).toEqual(unknown);
      expect(await readTransferLabelRun(dbB, id, "1")).toEqual(unknown);
      expect(await labels(dbA, id)).toMatchObject({ ok: true });
    });
  });

  describe("what stock in transit is worth", () => {
    let shopAId: string;
    let shopBId: string;

    /** Shopify's unit cost of an item, as a catalog sync would leave it. */
    async function setCost(
      itemNumber: number,
      amount: string | null,
      access: "PRESENT" | "NULL" | "OMITTED_NO_PERMISSION" = amount === null
        ? "NULL"
        : "PRESENT",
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

    const valueOf = async (id: string, db: TenantDb = dbA) =>
      getTransferInTransitValue(db, (await getTransfer(dbA, id))!);
    const usd = (amount: string) => [{ currencyCode: "USD", amount }];

    /** The other shop has 5 of its own item in transit, under Red wine's variant ID. */
    const otherShopsTransfer = () =>
      prisma.transferOrder.create({
        data: {
          shop: SHOP_B,
          shopId: shopBId,
          sourceLocationId: OTHER_SHOPS_LOCATION,
          destinationLocationId: location(22),
          status: "IN_TRANSIT",
          lineItems: {
            create: [
              {
                shopId: shopBId,
                shopifyVariantId: RED,
                quantity: 5,
                shippedQty: 5,
              },
            ],
          },
        },
      });

    beforeAll(async () => {
      [shopAId, shopBId] = await Promise.all(
        [SHOP_A, SHOP_B].map(
          async (myshopifyDomain) =>
            (
              await prisma.shop.findUniqueOrThrow({
                where: { myshopifyDomain },
              })
            ).id,
        ),
      );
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
      await prisma.shopifyInventoryItemFact.update({
        where: {
          shopId_shopifyGid: { shopId: shopBId, shopifyGid: item(201) },
        },
        data: {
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
      await setCost(103, null);
    });

    afterAll(async () => {
      await prisma.shopifyInventoryItemFact.updateMany({
        where: { shopId: { in: [shopAId, shopBId] } },
        data: {
          shopifyVariantGid: null,
          unitCostAmount: null,
          unitCostCurrencyCode: null,
          unitCostAccess: "NULL",
        },
      });
      await prisma.shopifyVariantFact.deleteMany({
        where: {
          shopifyProductGid: {
            in: ["gid://shopify/Product/9001", "gid://shopify/Product/9002"],
          },
        },
      });
      await prisma.shopifyProductFact.deleteMany({
        where: { id: { in: ["9001", "9002"] } },
      });
    });

    it("values what has left the source at Shopify's unit cost, until it is in stock at the destination", async () => {
      const id = await shippedTransfer();

      // 4 red at 4.25 and 6 white at 12.50.
      expect(await valueOf(id)).toEqual({
        units: 10,
        totals: usd("92"),
        uncostedUnits: 0,
      });

      // Counted in at the destination, not posted: Shopify does not have it in stock yet.
      await scan(id, "RED-750", 3);
      expect(await valueOf(id)).toMatchObject({ units: 10, totals: usd("92") });

      await postTransferReceipt(dbA, null, RECEIVER, id, enabled());
      expect(await valueOf(id)).toEqual({
        units: 7,
        totals: usd("79.25"),
        uncostedUnits: 0,
      });

      // A rejected unit arrived and is not on its way any more.
      const white = await lineOf(id, WHITE);
      await setTransferRejectedQuantity(dbA, {
        lineId: white.id,
        rejectedQty: 1,
        note: "Leaking",
      });
      expect(await valueOf(id)).toMatchObject({
        units: 6,
        totals: usd("66.75"),
      });

      // Closed short: the missing units are back at the source, nothing is on its way.
      const closed = await closeTransfer(
        dbA,
        null,
        RECEIVER,
        id,
        { resolution: "RETURNED" },
        enabled(),
      );
      expect(closed).toMatchObject({ ok: true });
      expect((await load(id)).status).toBe("RECEIVED");
      expect(await valueOf(id)).toBeNull();
    });

    it("follows the cost Shopify has now, not the cost when the transfer shipped", async () => {
      const id = await shippedTransfer([[RED, 4]]);
      expect(await valueOf(id)).toMatchObject({ totals: usd("17") });

      await setCost(101, "5.000000");

      expect(await valueOf(id)).toMatchObject({ totals: usd("20") });
    });

    it("leaves out the units of an item without a readable unit cost and counts them", async () => {
      const id = await shippedTransfer([
        [RED, 4],
        [ROSE, 2],
      ]);

      expect(await valueOf(id)).toEqual({
        units: 6,
        totals: usd("17"),
        uncostedUnits: 2,
      });

      // A cost the app was not allowed to read is no cost, whatever is stored.
      await setCost(101, "4.250000", "OMITTED_NO_PERMISSION");
      expect(await valueOf(id)).toEqual({
        units: 6,
        totals: [],
        uncostedUnits: 6,
      });
    });

    it("counts only the units that have shipped of a transfer that ships in parts", async () => {
      const id = await draftTransfer();
      await setTransferShipsInParts(dbA, {
        transferId: id,
        shipsInParts: true,
      });
      const red = await lineOf(id, RED);
      await setTransferPickedQuantity(dbA, { lineId: red.id, pickedQty: 1 });
      await shipTransfer(dbA, null, STAFF, id, enabled());

      expect(await valueOf(id)).toEqual({
        units: 1,
        totals: usd("4.25"),
        uncostedUnits: 0,
      });

      // Picked for the next shipment, still at the source.
      const white = await lineOf(id, WHITE);
      await setTransferPickedQuantity(dbA, { lineId: white.id, pickedQty: 2 });
      expect(await valueOf(id)).toMatchObject({ units: 1 });

      await shipNextTransferShipment(dbA, null, STAFF, id, enabled());
      expect(await valueOf(id)).toMatchObject({
        units: 3,
        totals: usd("29.25"),
      });
    });

    it("has no figure for a draft, a cancelled transfer or a transfer Shopify moves itself", async () => {
      const draft = await draftTransfer();
      expect(await valueOf(draft)).toBeNull();

      await cancelTransfer(dbA, null, STAFF, draft, enabled());
      expect(await valueOf(draft)).toBeNull();

      const managed = await shippedTransfer();
      await prisma.transferOrder.update({
        where: { id: managed },
        data: { shopifyTransferId: "gid://shopify/InventoryTransfer/1" },
      });
      expect(await valueOf(managed)).toBeNull();
      expect(await getShopInTransitValue(dbA)).toBeNull();
    });

    it("gives the transfer report each line's units, cost and exact value, adding up to the page's figure", async () => {
      await setCost(101, "4.255000");
      const id = await shippedTransfer([
        [RED, 3],
        [WHITE, 6],
        [ROSE, 2],
      ]);
      await scan(id, "WHT-750", 6);
      await postTransferReceipt(dbA, null, RECEIVER, id, enabled());
      const header = (await getTransfer(dbA, id))!;
      const lines = await listTransferLinesForExport(dbA, header);

      const values = await listTransferLineValues(dbA, header, lines);

      const byVariant = new Map(
        lines.map((line) => [line.shopifyVariantId, values.get(line.id)]),
      );
      expect(byVariant.get(RED)).toMatchObject({ units: 3, value: "12.765" });
      expect(byVariant.get(RED)!.unitCost!.amount.toFixed()).toBe("4.255");
      // All of the white is in stock at the destination.
      expect(byVariant.get(WHITE)).toBeUndefined();
      expect(byVariant.get(ROSE)).toEqual({
        units: 2,
        unitCost: null,
        value: null,
      });
      expect(await valueOf(id)).toEqual({
        units: 5,
        totals: usd("12.765"),
        uncostedUnits: 2,
      });
    });

    it("adds up every transfer in transit for the list, and no draft, finished or cancelled one", async () => {
      expect(await getShopInTransitValue(dbA)).toBeNull();

      await shippedTransfer();
      const partly = await shippedTransfer([[RED, 2]]);
      await scan(partly, "RED-750", 1);
      await postTransferReceipt(dbA, null, RECEIVER, partly, enabled());
      await draftTransfer([[WHITE, 5]]);
      const cancelled = await draftTransfer([[RED, 1]]);
      await cancelTransfer(dbA, null, STAFF, cancelled, enabled());
      const arrived = await shippedTransfer([[ROSE, 2]]);
      await receiveTransfer(dbA, null, RECEIVER, arrived, enabled());
      expect((await load(arrived)).status).toBe("RECEIVED");

      // 4 red and 6 white on the first, 1 red still on its way on the second.
      expect(await getShopInTransitValue(dbA)).toEqual({
        transferCount: 2,
        units: 11,
        totals: usd("96.25"),
        uncostedUnits: 0,
      });
      // Three lines are in transit; a limit below that gives no figure.
      expect(await getShopInTransitValue(dbA, { lineLimit: 2 })).toBe(
        "TOO_MANY_LINES",
      );
      expect(await getShopInTransitValue(dbA, { lineLimit: 3 })).toMatchObject({
        units: 11,
      });
    });

    it("never counts another shop's transfers, and never uses another shop's cost", async () => {
      const theirs = await otherShopsTransfer();
      const ours = await shippedTransfer([[RED, 4]]);

      // Shop B's 5 units at its own 999.00; shop A's 4 at its own 4.25.
      expect(await getShopInTransitValue(dbB)).toEqual({
        transferCount: 1,
        units: 5,
        totals: usd("4995"),
        uncostedUnits: 0,
      });
      expect(await getShopInTransitValue(dbA)).toEqual({
        transferCount: 1,
        units: 4,
        totals: usd("17"),
        uncostedUnits: 0,
      });

      // Asked for by ID, the other shop's transfer has no lines to value.
      const asked = {
        id: theirs.id,
        status: "IN_TRANSIT",
        shopifyTransferId: null,
      };
      expect(await getTransferInTransitValue(dbA, asked)).toEqual({
        units: 0,
        totals: [],
        uncostedUnits: 0,
      });
      expect(await getTransferInTransitValue(dbB, asked)).toMatchObject({
        units: 5,
        totals: usd("4995"),
      });
      expect(
        await getTransferInTransitValue(dbB, {
          id: ours,
          status: "IN_TRANSIT",
          shopifyTransferId: null,
        }),
      ).toMatchObject({ units: 0 });
    });
  });

  describe("two people on one transfer at the same moment", () => {
    /**
     * Shop A's database handle, except that `before` runs once, just ahead of
     * the first transaction the caller opens: the moment between a service's
     * checks and the change it makes under the transfer's lock.
     */
    function beforeFirstTransaction(before: () => Promise<void>): TenantDb {
      let waiting = true;
      return new Proxy(dbA, {
        get(target, property) {
          const value: unknown = Reflect.get(target, property, target);
          if (typeof value !== "function") return value;
          if (property !== "$transaction") return value.bind(target);
          return async (...args: unknown[]) => {
            if (waiting) {
              waiting = false;
              await before();
            }
            return value.apply(target, args) as unknown;
          };
        },
      });
    }

    it("does not ship a quantity that was changed while the shipment was being sent", async () => {
      const id = await draftTransfer();
      const red = await lineOf(id, RED);

      const shipped = await shipTransfer(
        dbA,
        null,
        STAFF,
        id,
        enabled({
          sendBatch: async (request) => {
            const answer = await shopify.send(request);
            await setTransferLineQuantity(dbA, { lineId: red.id, quantity: 5 });
            return answer;
          },
        }),
      );

      expect(shipped).toEqual({
        ok: false,
        error:
          "A line was changed while this transfer was being shipped. Ship it again to apply the latest quantities.",
        problems: [],
        blocker: null,
      });
      expect(await load(id)).toMatchObject({
        status: "DRAFT",
        shippedAt: null,
      });
      expect(levels()).toMatchObject({ redSource: 6, whiteSource: 14 });

      expect(await shipTransfer(dbA, null, STAFF, id, enabled())).toEqual({
        ok: true,
        alreadyDone: false,
      });
      expect((await load(id)).status).toBe("IN_TRANSIT");
      expect(await lineOf(id, RED)).toMatchObject({
        quantity: 5,
        pickedQty: 5,
      });
      expect(levels()).toMatchObject({ redSource: 5, whiteSource: 14 });
    });

    const CHANGED_MEANWHILE = {
      ok: false,
      error:
        "This transfer was changed while its stock was being moved. Reload the page to see where it stands, then try again.",
      problems: [],
      blocker: null,
    };

    it("sends nothing for a shipment whose quantity was changed after it read the draft", async () => {
      const id = await draftTransfer();
      const red = await lineOf(id, RED);

      const shipped = await shipTransfer(
        beforeFirstTransaction(async () => {
          await setTransferLineQuantity(dbA, { lineId: red.id, quantity: 2 });
        }),
        null,
        STAFF,
        id,
        enabled(),
      );

      // Read with 4 red: sending them would have left 2 too many out.
      expect(shipped).toEqual(CHANGED_MEANWHILE);
      expect(shopify.requests).toHaveLength(0);
      expect(await operations("TransferShipment", id)).toEqual([]);
      expect(levels()).toMatchObject({ redSource: 10, whiteSource: 20 });
      expect((await load(id)).status).toBe("DRAFT");

      expect(await shipTransfer(dbA, null, STAFF, id, enabled())).toEqual({
        ok: true,
        alreadyDone: false,
      });
      expect(levels()).toMatchObject({ redSource: 8, whiteSource: 14 });
    });

    it("sends nothing for a shipment of a draft that was switched to several shipments after it was read", async () => {
      const id = await draftTransfer();

      const shipped = await shipTransfer(
        beforeFirstTransaction(async () => {
          expect(
            await setTransferShipsInParts(dbA, {
              transferId: id,
              shipsInParts: true,
            }),
          ).toEqual({ ok: true });
        }),
        null,
        STAFF,
        id,
        enabled(),
      );

      // Read as one shipment of everything; in parts, nothing is picked yet.
      expect(shipped).toEqual(CHANGED_MEANWHILE);
      expect(shopify.requests).toHaveLength(0);
      expect(levels()).toMatchObject({ redSource: 10, whiteSource: 20 });
      expect(await load(id)).toMatchObject({
        status: "DRAFT",
        shipsInParts: true,
      });
    });

    it("adds nothing at the destination for a receipt whose count was changed after it was read", async () => {
      const id = await shippedTransfer();
      const red = await lineOf(id, RED);
      await scan(id, "RED-750", 3);
      const sent = shopify.requests.length;

      const posted = await postTransferReceipt(
        beforeFirstTransaction(async () => {
          await setTransferReceiveQuantity(dbA, {
            lineId: red.id,
            quantity: 1,
          });
        }),
        null,
        RECEIVER,
        id,
        enabled(),
      );

      // Read with 3 counted in: posting them would have added 2 too many.
      expect(posted).toEqual(CHANGED_MEANWHILE);
      expect(shopify.requests).toHaveLength(sent);
      expect(await operations("TransferReceipt", id)).toEqual([]);
      expect(levels().redDestination).toBe(0);

      expect(
        await postTransferReceipt(dbA, null, RECEIVER, id, enabled()),
      ).toMatchObject({ ok: true, receivedUnits: 1 });
      expect(levels().redDestination).toBe(1);
    });

    it("puts nothing back at the source for a close that read the transfer before the missing units were received", async () => {
      const id = await shippedTransfer();
      await scan(id, "RED-750", 3);
      await postTransferReceipt(dbA, null, RECEIVER, id, enabled());
      const sent = shopify.requests.length;
      const shipments = (await operations("TransferShipment", id)).length;

      // Read with 1 red and 6 white missing. Before the return is recorded,
      // the white units arrive and are received.
      const closed = await closeTransfer(
        beforeFirstTransaction(async () => {
          await scan(id, "WHT-750", 6);
          expect(
            await postTransferReceipt(dbA, null, RECEIVER, id, enabled()),
          ).toMatchObject({ ok: true, receivedUnits: 6 });
        }),
        null,
        RECEIVER,
        id,
        { resolution: "RETURNED" },
        enabled(),
      );

      // Returning what it read as missing would have put 6 white units into
      // stock at the source that are in stock at the destination.
      expect(closed).toEqual(CHANGED_MEANWHILE);
      expect(shopify.requests).toHaveLength(sent + 1);
      expect(await operations("TransferShipment", id)).toHaveLength(shipments);
      expect(levels()).toMatchObject({
        redSource: 6,
        whiteSource: 14,
        whiteDestination: 6,
      });
      expect((await load(id)).status).toBe("IN_TRANSIT");

      // Closing again returns the one unit that is still missing.
      expect(
        await closeTransfer(
          dbA,
          null,
          RECEIVER,
          id,
          { resolution: "RETURNED" },
          enabled(),
        ),
      ).toMatchObject({ ok: true, missingUnits: 1, resolution: "RETURNED" });
      expect(levels()).toMatchObject({ redSource: 7, whiteSource: 14 });
      expect((await load(id)).status).toBe("RECEIVED");
    });

    it("does not cancel a draft whose shipment is on its way to Shopify", async () => {
      const id = await draftTransfer();
      let letShopifyAnswer = () => {};
      const shopifyHeld = new Promise<void>((resolve) => {
        letShopifyAnswer = resolve;
      });
      let shipping: ReturnType<typeof shipTransfer> | undefined;

      const db = beforeFirstTransaction(
        () =>
          new Promise<void>((requestSent) => {
            shipping = shipTransfer(
              dbA,
              null,
              STAFF,
              id,
              enabled({
                sendBatch: async (request) => {
                  requestSent();
                  await shopifyHeld;
                  return shopify.send(request);
                },
              }),
            );
          }),
      );

      const cancelled = await cancelTransfer(db, null, RECEIVER, id, enabled());

      expect(cancelled).toEqual({
        ok: false,
        error:
          "This transfer is being shipped right now. Reload the page, then cancel it again if it is still a draft.",
        problems: [],
        blocker: null,
      });
      expect(await load(id)).toMatchObject({
        status: "DRAFT",
        cancelledAt: null,
      });

      letShopifyAnswer();
      expect(await shipping).toEqual({ ok: true, alreadyDone: false });
      expect(await load(id)).toMatchObject({
        status: "IN_TRANSIT",
        cancelledAt: null,
        shippedByUserId: "42",
      });
      expect(levels()).toMatchObject({ redSource: 6, whiteSource: 14 });
      expect(shopify.requests).toHaveLength(1);
    });

    it("does not close a transfer as complete when a unit goes missing at the last moment", async () => {
      const id = await shippedTransfer();
      await scan(id, "RED-750", 3);
      await scan(id, "WHT-750", 6);
      await postTransferReceipt(dbA, null, RECEIVER, id, enabled());
      const red = await lineOf(id, RED);
      const rejectRed = (rejectedQty: number) =>
        setTransferRejectedQuantity(dbA, {
          lineId: red.id,
          rejectedQty,
          note: rejectedQty > 0 ? "Broken" : "",
          transferId: id,
        });
      expect(await rejectRed(1)).toMatchObject({ ok: true });
      const sent = shopify.requests.length;

      const closed = await closeTransfer(
        beforeFirstTransaction(async () => {
          expect(await rejectRed(0)).toMatchObject({ ok: true });
        }),
        null,
        RECEIVER,
        id,
        { resolution: undefined },
        enabled(),
      );

      expect(closed).toEqual({
        ok: false,
        error:
          "This transfer was changed while it was being closed. Reload the page to see where it stands, then close it again.",
        problems: [],
        blocker: null,
      });
      expect(await load(id)).toMatchObject({
        status: "IN_TRANSIT",
        receivedAt: null,
        shortResolution: null,
      });
      expect(shopify.requests).toHaveLength(sent);

      expect(
        await closeTransfer(
          dbA,
          null,
          RECEIVER,
          id,
          { resolution: undefined },
          enabled(),
        ),
      ).toMatchObject({
        ok: false,
        error: expect.stringContaining(
          "1 unit shipped on this transfer did not arrive.",
        ),
      });
    });

    /**
     * Someone else's request holds the transfer's lock for `ms`. `held`
     * settles once it has the lock, `released` once it has let go.
     */
    function holdTransfer(id: string, ms: number) {
      let gotLock!: () => void;
      const held = new Promise<void>((done) => (gotLock = done));
      const released = prisma.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT 1 FROM "TransferOrder" WHERE "id" = ${id} FOR UPDATE`;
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
    const BUSY = {
      ok: false,
      error: TRANSFER_BUSY_MESSAGE,
      problems: [],
      blocker: null,
    };

    it("tells a shipment that waited too long behind another change that the transfer was busy, and sends nothing", async () => {
      const id = await draftTransfer();
      const { held, released } = holdTransfer(id, HOLD_MS);
      await held;
      const warn = vi
        .spyOn(console, "warn")
        .mockImplementation(() => undefined);

      const shipped = await shipTransfer(dbA, null, STAFF, id, {
        ...enabled(),
        recordLimits: IMPATIENT,
      });
      const logged = warn.mock.calls;
      warn.mockRestore();

      expect(shipped).toEqual(BUSY);
      // One line in the server log, for the operator.
      expect(logged).toEqual([
        [
          "A transfer step ran out of time and was answered as busy",
          {
            transferId: id,
            step: "TransferShipment",
            error: expect.any(String),
          },
        ],
      ]);
      expect(await operations("TransferShipment", id)).toEqual([]);
      expect(shopify.requests).toHaveLength(0);
      await released;
      expect(await load(id)).toMatchObject({
        status: "DRAFT",
        shippedAt: null,
      });

      // The same press a moment later ships the transfer, once.
      expect(await shipTransfer(dbA, null, STAFF, id, enabled())).toEqual({
        ok: true,
        alreadyDone: false,
      });
      expect(await operations("TransferShipment", id)).toHaveLength(1);
      expect(levels()).toMatchObject({ redSource: 6, whiteSource: 14 });
    });

    it("tells a receipt that waited too long that the transfer was busy, and adds the units once when it is posted again", async () => {
      const id = await shippedTransfer();
      await scan(id, "RED-750", 3);
      const sent = shopify.requests.length;
      const { held, released } = holdTransfer(id, HOLD_MS);
      await held;

      const posted = await postTransferReceipt(dbA, null, RECEIVER, id, {
        ...enabled(),
        recordLimits: IMPATIENT,
      });

      expect(posted).toEqual(BUSY);
      expect(await operations("TransferReceipt", id)).toEqual([]);
      expect(shopify.requests).toHaveLength(sent);
      await released;
      // What was counted in is still counted in, and nothing is in stock yet.
      expect(await lineOf(id, RED)).toMatchObject({
        pendingReceiveQty: 3,
        receivedQty: 0,
      });
      expect(levels()).toMatchObject({ redDestination: 0 });

      expect(
        await postTransferReceipt(dbA, null, RECEIVER, id, enabled()),
      ).toMatchObject({ ok: true, alreadyDone: false, receivedUnits: 3 });
      expect(await operations("TransferReceipt", id)).toHaveLength(1);
      expect(levels()).toMatchObject({ redDestination: 3 });
    });

    /**
     * The case "nothing is sent to Shopify twice" has to hold for: Shopify
     * applied the movement, and the step that then moves the transfer on is
     * refused for time. A statement already waiting for the lock is not cut
     * off; it returns when the holder lets go, and the transaction is refused
     * at its next statement or its commit. So the lock is held past the
     * database client's own five seconds.
     */
    const PAST_THE_LIMIT_MS = 6_500;
    /** Shopify applies the movement, then someone else's request holds the transfer. */
    function holdAfterSending(id: string) {
      let released: Promise<unknown> = Promise.resolve();
      const options = enabled({
        sendBatch: async (request) => {
          const answer = await shopify.send(request);
          const hold = holdTransfer(id, PAST_THE_LIMIT_MS);
          released = hold.released;
          await hold.held;
          return answer;
        },
      });
      return { options, released: () => released };
    }

    it("finishes a shipment whose last step ran out of time after Shopify took the stock, without sending it again", async () => {
      const id = await draftTransfer();
      const { options, released } = holdAfterSending(id);

      const refused = await shipTransfer(dbA, null, STAFF, id, options).then(
        () => null,
        (err: unknown) => err,
      );

      await released();
      expect(isTransferBusy(refused)).toBe(true);
      expect(await load(id)).toMatchObject({ status: "DRAFT" });
      expect(
        (await operations("TransferShipment", id)).map((o) => o.status),
      ).toEqual(["APPLIED"]);
      expect(levels()).toMatchObject({ redSource: 6, whiteSource: 14 });
      expect(shopify.requests).toHaveLength(1);

      expect(await shipTransfer(dbA, null, STAFF, id, enabled())).toEqual({
        ok: true,
        alreadyDone: false,
      });
      expect(await load(id)).toMatchObject({ status: "IN_TRANSIT" });
      expect(shopify.requests).toHaveLength(1);
      expect(levels()).toMatchObject({ redSource: 6, whiteSource: 14 });
    }, 30_000);

    it("finishes a receipt whose last step ran out of time after Shopify added the stock, without adding it again", async () => {
      const id = await shippedTransfer();
      await scan(id, "RED-750", 3);
      const sent = shopify.requests.length;
      const { options, released } = holdAfterSending(id);

      const refused = await postTransferReceipt(
        dbA,
        null,
        RECEIVER,
        id,
        options,
      ).then(
        () => null,
        (err: unknown) => err,
      );

      await released();
      expect(isTransferBusy(refused)).toBe(true);
      expect(levels()).toMatchObject({ redDestination: 3 });
      expect(shopify.requests).toHaveLength(sent + 1);
      // The units are in Shopify but the transfer still shows them as counted in.
      expect(await lineOf(id, RED)).toMatchObject({
        pendingReceiveQty: 3,
        receivedQty: 0,
      });

      expect(
        await postTransferReceipt(dbA, null, RECEIVER, id, enabled()),
      ).toMatchObject({ ok: true, receivedUnits: 3 });
      expect(await lineOf(id, RED)).toMatchObject({
        pendingReceiveQty: 0,
        receivedQty: 3,
      });
      expect(shopify.requests).toHaveLength(sent + 1);
      expect(levels()).toMatchObject({ redDestination: 3 });
    }, 30_000);
  });

  it("gives another shop no way to read, count in, receive or close a transfer", async () => {
    const id = await shippedTransfer();
    const red = await lineOf(id, RED);
    const sent = shopify.requests.length;
    const notFound = {
      ok: false,
      error: "Transfer not found",
      problems: [],
      blocker: null,
    };

    expect(await getTransfer(dbB, id)).toBeNull();
    expect(await readTransferPaper(dbB, id)).toBeNull();
    expect(await getTransferHistory(dbB, id)).toEqual([]);
    expect(
      (await listTransfers(dbB, { view: "open", page: 1 })).transfers,
    ).toEqual([]);
    expect(
      await getTransferLines(dbB, {
        transfer: { id, status: "IN_TRANSIT", shipsInParts: false },
        filter: "all",
        page: 1,
      }),
    ).toMatchObject({ lines: [], total: 0 });

    expect(
      await recordTransferReceiptScan(dbB, { transferId: id, code: "RED-750" }),
    ).toEqual({ ok: false, error: "Transfer not found" });
    expect(
      await setTransferReceiveQuantity(dbB, { lineId: red.id, quantity: 1 }),
    ).toEqual({ ok: false, error: "Transfer line not found" });
    expect(
      await setTransferRejectedQuantity(dbB, {
        lineId: red.id,
        rejectedQty: 1,
        note: null,
      }),
    ).toEqual({ ok: false, error: "Transfer line not found" });
    expect(await countInOutstandingUnits(dbB, { transferId: id })).toEqual({
      ok: false,
      error: "Transfer not found",
    });
    expect(
      await postTransferReceipt(dbB, null, RECEIVER, id, enabled()),
    ).toEqual(notFound);
    expect(await receiveTransfer(dbB, null, RECEIVER, id, enabled())).toEqual(
      notFound,
    );
    expect(
      await closeTransfer(
        dbB,
        null,
        RECEIVER,
        id,
        { resolution: "RETURNED" },
        enabled(),
      ),
    ).toEqual(notFound);
    expect(
      await addTransferItems(dbB, { transferId: id, itemsText: "RED-750" }),
    ).toEqual({ ok: false, error: "Transfer not found", details: [] });

    expect(shopify.requests).toHaveLength(sent);
    expect(await load(id)).toMatchObject({ status: "IN_TRANSIT" });
    expect(
      (await load(id)).lineItems.map((l) => [
        l.pendingReceiveQty,
        l.rejectedQty,
        l.returnedQty,
      ]),
    ).toEqual([
      [0, 0, 0],
      [0, 0, 0],
    ]);
    // The other shop's own location is no part of this shop's transfers either.
    expect(
      await createTransfer(dbA, {
        shop: SHOP_A,
        sourceLocationId: OTHER_SHOPS_LOCATION,
        destinationLocationId: DESTINATION,
        notes: null,
      }),
    ).toMatchObject({ ok: false });
  });
});
