/**
 * The worker's look for stock changes that were started and left, against the
 * real ledger, documents and row security: what it finds, what it leaves out,
 * that each shop's changes stay with that shop, and that it changes nothing.
 */
import { randomUUID } from "node:crypto";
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
import {
  executeInventoryOperation,
  type ExecuteInventoryOperationOptions,
} from "../../../app/services/inventory-writes/execute.server";
import { recordInventoryOperation } from "../../../app/services/inventory-writes/ledger.server";
import type {
  InventoryActor,
  InventoryOperationDraft,
} from "../../../app/services/inventory-writes/types";
import {
  checkUnfinishedStockChanges,
  LEFT_UNFINISHED_AFTER_MS,
} from "../../../app/services/unfinished-stock-changes.server";
import {
  addTransferLine,
  createTransfer,
  shipTransfer,
} from "../../../app/services/transfers/transfer.server";
import { receiveTransfer } from "../../../app/services/transfers/transfer-receiving.server";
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
} from "./pr5-f3-test-helpers";

const SHOP_A = "unfinished-a.myshopify.com";
const SHOP_B = "unfinished-b.myshopify.com";
const RED = "gid://shopify/ProductVariant/1";
const WHITE = "gid://shopify/ProductVariant/2";

const STAFF: InventoryActor = {
  shopifyUserId: "42",
  displayName: "Sam Synthetic",
  channel: "ADMIN",
};

describe("stock changes left unfinished", () => {
  let prisma: PrismaClient;
  let shopAId: string;
  let shopBId: string;
  let dbA: TenantDb;
  let dbB: TenantDb;
  let shopify: FakeShopify;

  const enabled = (): ExecuteInventoryOperationOptions => ({
    sendBatch: shopify.send,
    isCapabilityEnabled: () => true,
  });

  /** The check as it runs once everything above has been left alone for longer than the limit. */
  const checkLater = () =>
    checkUnfinishedStockChanges(
      new Date(Date.now() + LEFT_UNFINISHED_AFTER_MS + 60_000),
    );

  /** What the check finds, without the times. */
  const found = async () =>
    (await checkLater()).shops.map((shop) => ({
      shop: shop.myshopifyDomain,
      changes: shop.changes.map(
        ({ document, documentId, state }) =>
          `${document} ${documentId} ${state}`,
      ),
    }));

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

  const draft = (
    kind: InventoryOperationDraft["kind"],
    type: string,
    id: string,
    items: number[],
    locationNumber = 11,
  ): InventoryOperationDraft => ({
    kind,
    idempotencyKey: `${type}:${id}:1`,
    source: { type, id },
    reason: "correction",
    quantityName: "available",
    referenceDocumentUri: null,
    actor: STAFF,
    note: "Counted by Sam",
    lines: items.map((n) => ({
      inventoryItemId: item(n),
      variantId: null,
      locationId: location(locationNumber),
      delta: 1,
      changeFromQuantity: null,
    })),
  });

  async function record(db: TenantDb, input: InventoryOperationDraft) {
    return (await recordInventoryOperation(db, input)).operation.id;
  }

  const openCount = (shop: string, shopId: string) =>
    prisma.stocktake.create({
      data: {
        shop,
        shopId,
        locationId: location(11),
        name: "Cellar count",
        status: "IN_PROGRESS",
      },
    });

  async function draftTransfer() {
    const created = await createTransfer(dbA, {
      shop: SHOP_A,
      sourceLocationId: location(11),
      destinationLocationId: location(12),
      notes: null,
    });
    if (!created.ok) throw new Error(created.error);
    for (const shopifyVariantId of [RED, WHITE]) {
      await addTransferLine(dbA, {
        transferId: created.transferId,
        shopifyVariantId,
        quantity: 2,
      });
    }
    return created.transferId;
  }

  async function receiptWith(status: "PENDING" | "REVERSING" | "POSTED") {
    const supplier = await prisma.supplier.create({
      data: {
        shop: SHOP_A,
        shopId: shopAId,
        name: `Synthetic Supply ${randomUUID()}`,
      },
    });
    const order = await prisma.purchaseOrder.create({
      data: {
        shop: SHOP_A,
        shopId: shopAId,
        supplierId: supplier.id,
        locationId: location(11),
      },
    });
    const receipt = await prisma.purchaseOrderReceipt.create({
      data: {
        shopId: shopAId,
        purchaseOrderId: order.id,
        receiptNumber: 1,
        idempotencyKey: `receipt-${order.id}`,
        payloadDigest: "0".repeat(64),
        status,
        locationGid: location(11),
        note: "Box 3 was wet",
        actorChannel: "ADMIN",
      },
    });
    return receipt.id;
  }

  beforeAll(async () => {
    ({ prisma } = await resetSchemaAndApplyEnforcement());
    const [shopA, shopB] = await Promise.all(
      [SHOP_A, SHOP_B].map((myshopifyDomain) =>
        prisma.shop.create({
          data: { myshopifyDomain, processingEnabled: true },
        }),
      ),
    );
    shopAId = shopA.id;
    shopBId = shopB.id;
    await prisma.shopifyLocationFact.createMany({
      data: [
        completeLocationData({ id: "11", shopId: shopAId }),
        completeLocationData({ id: "12", shopId: shopAId }),
        completeLocationData({ id: "21", shopId: shopBId }),
      ],
    });
    await prisma.shopifyInventoryItemFact.createMany({
      data: [
        [101, shopAId] as const,
        [102, shopAId] as const,
        [201, shopBId] as const,
      ].map(([n, shopId]) => ({
        ...completeInventoryItemData({ id: String(n), shopId }),
        shopifyVariantGid: null,
      })),
    });
    await prisma.shopifyVariantCache.createMany({
      data: [
        [RED, "Red wine", 101] as const,
        [WHITE, "White wine", 102] as const,
      ].map(([shopifyVariantId, title, n]) => ({
        shop: SHOP_A,
        shopId: shopAId,
        shopifyVariantId,
        title,
        inventoryItemId: item(n),
      })),
    });
    const tenantDb = async (verifiedDomain: string) =>
      createTenantDb(
        (
          await resolveAuthorityAfterVerifiedAuth({
            verifiedDomain,
            source: "verified_admin_request",
            correlationId: "unfinished-stock-changes-test",
            createIfMissing: false,
          })
        ).tenant,
      );
    dbA = await tenantDb(SHOP_A);
    dbB = await tenantDb(SHOP_B);
  }, 180_000);

  beforeEach(async () => {
    await prisma.$executeRawUnsafe(
      `TRUNCATE TABLE "InventoryOperationLine", "InventoryOperation",
         "StocktakeLineItem", "Stocktake", "TransferLineItem", "TransferOrder",
         "PurchaseOrderReceipt", "PurchaseOrder", "Supplier" CASCADE`,
    );
    shopify = new FakeShopify();
    shopify.setLevel(101, 10, 11);
    shopify.setLevel(102, 20, 11);
  });

  afterAll(async () => {
    await prisma?.$disconnect();
  });

  it("finds nothing in a shop whose stock changes are finished", async () => {
    const adjustment = await record(
      dbA,
      draft("ADJUSTMENT", "InventoryAdjustment", "adj-1", [101]),
    );
    await executeInventoryOperation(dbA, null, adjustment, enabled());
    const transfer = await draftTransfer();
    await shipTransfer(dbA, null, STAFF, transfer, enabled());
    await openCount(SHOP_A, shopAId);
    await receiptWith("POSTED");

    // The transfer is still on its way, which is not a change left half-way.
    expect(await checkLater()).toEqual({ shops: [], failed: 0 });

    await receiveTransfer(dbA, null, STAFF, transfer, enabled());
    expect(await checkLater()).toEqual({ shops: [], failed: 0 });
  });

  it("finds an adjustment whose answer was lost, and not once it is finished", async () => {
    const id = await record(
      dbA,
      draft("ADJUSTMENT", "InventoryAdjustment", "adj-1", [101]),
    );
    shopify.loseNextResponse();
    await executeInventoryOperation(dbA, null, id, enabled());
    expect(await found()).toEqual([
      { shop: SHOP_A, changes: ["adjustment adj-1 RETRY_PENDING"] },
    ]);

    await executeInventoryOperation(dbA, null, id, enabled());
    expect(await found()).toEqual([]);
  });

  it("finds a change that was recorded and never sent", async () => {
    await record(
      dbA,
      draft("ADJUSTMENT", "InventoryAdjustment", "adj-1", [101]),
    );
    expect(await found()).toEqual([
      { shop: SHOP_A, changes: ["adjustment adj-1 PENDING"] },
    ]);
  });

  it("leaves out a change somebody touched in the last 15 minutes", async () => {
    await record(
      dbA,
      draft("ADJUSTMENT", "InventoryAdjustment", "adj-1", [101]),
    );
    const count = await openCount(SHOP_A, shopAId);
    const id = await record(
      dbA,
      draft("STOCKTAKE", "Stocktake", count.id, [101]),
    );
    await executeInventoryOperation(dbA, null, id, enabled());
    await receiptWith("PENDING");
    rejectNextChangeAt(1);
    await shipTransfer(dbA, null, STAFF, await draftTransfer(), enabled());

    expect(await checkUnfinishedStockChanges()).toEqual({
      shops: [],
      failed: 0,
    });
    expect((await found())[0].changes).toHaveLength(4);
  });

  it("finds an open count that already changed stock, once, by its request while that is open", async () => {
    const count = await openCount(SHOP_A, shopAId);
    const first = await record(
      dbA,
      draft("STOCKTAKE", "Stocktake", count.id, [101]),
    );
    await executeInventoryOperation(dbA, null, first, enabled());
    expect(await found()).toEqual([
      { shop: SHOP_A, changes: [`count ${count.id} PARTLY_APPLIED`] },
    ]);

    await record(dbA, {
      ...draft("STOCKTAKE", "Stocktake", count.id, [102]),
      idempotencyKey: `Stocktake:${count.id}:2`,
    });
    expect(await found()).toEqual([
      { shop: SHOP_A, changes: [`count ${count.id} PENDING`] },
    ]);
  });

  it("finds a draft transfer whose stock partly left the source, and not once it has shipped", async () => {
    const transfer = await draftTransfer();
    rejectNextChangeAt(1);
    expect(
      await shipTransfer(dbA, null, STAFF, transfer, enabled()),
    ).toMatchObject({ ok: false });
    expect(await found()).toEqual([
      {
        shop: SHOP_A,
        changes: [`transfer ${transfer} SHIPMENT_UNFINISHED`],
      },
    ]);

    expect(
      await shipTransfer(dbA, null, STAFF, transfer, enabled()),
    ).toMatchObject({ ok: true });
    expect(await found()).toEqual([]);
  });

  it("finds a transfer whose receipt Shopify took only in part", async () => {
    const transfer = await draftTransfer();
    await shipTransfer(dbA, null, STAFF, transfer, enabled());
    rejectNextChangeAt(1);
    await receiveTransfer(dbA, null, STAFF, transfer, enabled());
    expect(await found()).toEqual([
      { shop: SHOP_A, changes: [`transfer ${transfer} RECEIPT_UNFINISHED`] },
    ]);
  });

  it("finds receipts and reversals that were never counted", async () => {
    const pending = await receiptWith("PENDING");
    const reversing = await receiptWith("REVERSING");
    await receiptWith("POSTED");
    expect(await found()).toEqual([
      {
        shop: SHOP_A,
        changes: [
          `receipt ${pending} PENDING`,
          `receipt ${reversing} REVERSING`,
        ],
      },
    ]);
  });

  it("keeps each shop's changes with that shop", async () => {
    await record(
      dbA,
      draft("ADJUSTMENT", "InventoryAdjustment", "adj-a", [101]),
    );
    await record(
      dbB,
      draft("ADJUSTMENT", "InventoryAdjustment", "adj-b", [201], 21),
    );
    const result = await found();
    expect(result).toHaveLength(2);
    expect(result).toEqual(
      expect.arrayContaining([
        { shop: SHOP_A, changes: ["adjustment adj-a PENDING"] },
        { shop: SHOP_B, changes: ["adjustment adj-b PENDING"] },
      ]),
    );
  });

  it("carries on with the other shops when one cannot be read", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const read: string[] = [];
    const result = await checkUnfinishedStockChanges(new Date(), async () => {
      read.push("shop");
      if (read.length === 1) throw new Error("connection lost");
      return [];
    });
    expect(result).toEqual({ shops: [], failed: 1 });
    expect(read).toHaveLength(2);
    expect(error).toHaveBeenCalledWith(
      expect.stringMatching(/^Unfinished stock change check failed for /),
      "connection lost",
    );
    error.mockRestore();
  });

  it("leaves out a shop that uninstalled the app", async () => {
    await record(
      dbA,
      draft("ADJUSTMENT", "InventoryAdjustment", "adj-1", [101]),
    );
    const setProcessing = (processingEnabled: boolean) =>
      prisma.shop.update({
        where: { id: shopAId },
        data: { processingEnabled },
      });
    await setProcessing(false);
    try {
      expect(await found()).toEqual([]);
    } finally {
      await setProcessing(true);
    }
  });

  it("reports ids and states only, and changes nothing", async () => {
    const adjustment = await record(
      dbA,
      draft("ADJUSTMENT", "InventoryAdjustment", "adj-1", [101]),
    );
    shopify.loseNextResponse();
    await executeInventoryOperation(dbA, null, adjustment, enabled());
    await receiptWith("PENDING");
    const snapshot = async () =>
      JSON.stringify([
        await prisma.inventoryOperation.findMany(),
        await prisma.inventoryOperationLine.findMany(),
        await prisma.purchaseOrderReceipt.findMany(),
      ]);
    const before = await snapshot();
    const sent = shopify.requests.length;

    const result = await checkLater();

    for (const change of result.shops[0].changes) {
      expect(Object.keys(change).sort()).toEqual([
        "document",
        "documentId",
        "lastActivityAt",
        "state",
      ]);
    }
    expect(JSON.stringify(result)).not.toMatch(/Sam|wet|Synthetic/);
    expect(await snapshot()).toBe(before);
    expect(shopify.requests).toHaveLength(sent);
  });
});
