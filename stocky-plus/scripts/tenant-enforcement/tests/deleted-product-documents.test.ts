/**
 * What happens to stock documents that are still open when one of their
 * products is deleted in Shopify (issue 489). A transfer, a receipt, an
 * adjustment or a count must still finish for the products that are left.
 *
 * The cases about moving stock run twice: once while ProPo still lists the
 * product, which is how it stays while `FEATURE_PR5_ABSENCE_TOMBSTONE` is off,
 * and once after ProPo has confirmed the deletion. The merchant must get the
 * same result both times.
 *
 * Disposable PostgreSQL 16 with RLS applied, and the in-memory Shopify double
 * from the ledger suite, which refuses a deleted item the way Shopify does.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Prisma, type PrismaClient } from "@prisma/client";
import {
  reverseAdjustment,
  submitAdjustment,
} from "../../../app/services/adjustments/adjustment.server";
import type { ExecuteInventoryOperationOptions } from "../../../app/services/inventory-writes/execute.server";
import type { SendAdjustBatch } from "../../../app/services/inventory-writes/shopify-adjust.server";
import type { InventoryActor } from "../../../app/services/inventory-writes/types";
import type { PurchasingActor } from "../../../app/services/purchasing/actor.server";
import { loadPurchaseOrder } from "../../../app/services/purchasing/purchase-order-records.server";
import {
  createPurchaseOrderDraft,
  transitionPurchaseOrder,
} from "../../../app/services/purchasing/purchase-orders.server";
import {
  postPurchaseOrderReceipt,
  reversePurchaseOrderReceipt,
} from "../../../app/services/purchasing/receiving.server";
import { createSupplier } from "../../../app/services/purchasing/suppliers.server";
import {
  completeStocktake,
  createStocktake,
  saveStocktakeCount,
} from "../../../app/services/stocktakes/stocktake.server";
import { listStocktakeLinesForExport } from "../../../app/services/stocktakes/stocktake-read.server";
import {
  addTransferLine,
  cancelTransfer,
  createTransfer,
  shipTransfer,
} from "../../../app/services/transfers/transfer.server";
import {
  closeTransfer,
  countInOutstandingUnits,
  postTransferReceipt,
  receiveTransfer,
  setTransferReceiveQuantity,
  setTransferRejectedQuantity,
} from "../../../app/services/transfers/transfer-receiving.server";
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

const SHOP = "deleted-product-documents.myshopify.com";
const variant = (n: number) => `gid://shopify/ProductVariant/${n}`;

const RED = variant(1);
const WHITE = variant(2);
const ROSE = variant(3);
const SOURCE = location(11);
const DESTINATION = location(12);

const STAFF: InventoryActor = {
  shopifyUserId: "42",
  displayName: null,
  channel: "ADMIN",
};
const BUYER: PurchasingActor = { type: "STAFF", id: "42" };

describe("stock documents with a product that was deleted in Shopify", () => {
  let prisma: PrismaClient;
  let db: TenantDb;
  let shopId: string;
  let shopify: FakeShopify;
  /** Inventory items Shopify no longer knows. */
  let gone: Set<string>;

  const send: SendAdjustBatch = async (request) => {
    const missing = request.changes.flatMap((change, changeIndex) =>
      gone.has(change.inventoryItemId)
        ? [
            {
              code: "INVALID_INVENTORY_ITEM",
              message: "The specified inventory item could not be found.",
              changeIndex,
            },
          ]
        : [],
    );
    if (missing.length > 0) {
      shopify.next(() => ({ kind: "rejected", errors: missing }));
    }
    return shopify.send(request);
  };
  const enabled = (): ExecuteInventoryOperationOptions => ({
    sendBatch: send,
    isCapabilityEnabled: () => true,
  });
  const stock = () => ({
    redSource: shopify.level(101, 11),
    whiteSource: shopify.level(102, 11),
    redDestination: shopify.level(101, 12),
    whiteDestination: shopify.level(102, 12),
  });

  async function seedCatalog() {
    const wines = [
      { n: 1, name: "Red wine", sku: "RED-75" },
      { n: 2, name: "White wine", sku: "WHT-75" },
      { n: 3, name: "Rosé", sku: "ROSE-75" },
    ];
    await prisma.shopifyProductFact.createMany({
      data: wines.map(({ n, name }) =>
        completeProductData({ id: String(n), shopId, title: name }),
      ),
    });
    await prisma.shopifyVariantFact.createMany({
      data: wines.map(({ n, sku }) => ({
        ...completeVariantData({ id: String(n), shopId, productId: String(n) }),
        title: "75cl",
        sku,
      })),
    });
    await prisma.shopifyInventoryItemFact.createMany({
      data: wines.map(({ n }) =>
        completeInventoryItemData({
          id: String(100 + n),
          shopId,
          variantId: String(n),
        }),
      ),
    });
    await prisma.shopifyVariantCache.createMany({
      data: wines.map(({ n, name, sku }) => ({
        shop: SHOP,
        shopId,
        shopifyVariantId: variant(n),
        title: `${name} - 75cl`,
        sku,
        inventoryItemId: item(100 + n),
      })),
    });
  }

  /**
   * The product is gone from Shopify. A confirmed deletion also leaves its
   * facts ABSENT and no row in the catalog cache.
   */
  async function deleteInShopify(n: number, confirmed = true) {
    gone.add(item(100 + n));
    if (!confirmed) return;
    const absent = {
      existenceState: "ABSENT",
      existenceKind: "ABSENT_CONFIRMED_QUERY",
      deletedAt: new Date(),
      deletionSource: "CONFIRMED_QUERY",
    } as const;
    await prisma.shopifyProductFact.updateMany({
      where: { shopifyGid: `gid://shopify/Product/${n}` },
      data: absent,
    });
    await prisma.shopifyVariantFact.updateMany({
      where: { shopifyGid: variant(n) },
      data: absent,
    });
    await prisma.shopifyInventoryItemFact.updateMany({
      where: { shopifyGid: item(100 + n) },
      data: absent,
    });
    await prisma.shopifyVariantCache.deleteMany({
      where: { shopifyVariantId: variant(n) },
    });
  }

  beforeAll(async () => {
    ({ prisma } = await resetSchemaAndApplyEnforcement());
    const shop = await prisma.shop.create({
      data: { myshopifyDomain: SHOP, processingEnabled: true },
    });
    shopId = shop.id;
    const { tenant } = await resolveAuthorityAfterVerifiedAuth({
      verifiedDomain: SHOP,
      source: "verified_admin_request",
      correlationId: "deleted-product-documents-test",
      createIfMissing: false,
    });
    db = createTenantDb(tenant);
  }, 180_000);

  beforeEach(async () => {
    await prisma.$executeRawUnsafe(
      `TRUNCATE TABLE "InventoryOperationLine", "InventoryOperation",
         "StocktakeLineItem", "Stocktake", "TransferLineItem", "TransferOrder",
         "PurchaseOrderReceiptLine", "PurchaseOrderReceipt", "LeadTimeSnapshot",
         "PurchasingEvent", "PurchaseOrderCharge", "POLineItem", "PurchaseOrder",
         "Supplier", "AverageCostEvent", "VariantAverageCost",
         "ShopifyInventoryLevelFact", "ShopifyInventoryItemFact",
         "ShopifyVariantFact", "ShopifyProductFact", "ShopifyLocationFact",
         "ShopifyVariantCache" CASCADE`,
    );
    await prisma.shopifyLocationFact.createMany({
      data: [
        {
          ...completeLocationData({ id: "11", shopId }),
          name: "Warehouse",
        },
        {
          ...completeLocationData({ id: "12", shopId }),
          name: "Shop floor",
        },
      ],
    });
    await seedCatalog();
    gone = new Set();
    shopify = new FakeShopify();
    shopify.setLevel(101, 10, 11);
    shopify.setLevel(102, 20, 11);
    shopify.setLevel(103, 5, 11);
  });

  afterAll(async () => {
    await prisma?.$disconnect();
  });

  async function draftTransfer(lines: Array<[string, number]>) {
    const created = await createTransfer(db, {
      shop: SHOP,
      sourceLocationId: SOURCE,
      destinationLocationId: DESTINATION,
      notes: null,
    });
    if (!created.ok) throw new Error(created.error);
    for (const [shopifyVariantId, quantity] of lines) {
      expect(
        await addTransferLine(db, {
          transferId: created.transferId,
          shopifyVariantId,
          quantity,
        }),
      ).toMatchObject({ ok: true });
    }
    return created.transferId;
  }

  /** A count of Red and White at the source, 3 of each counted. */
  async function countedCellar() {
    await prisma.shopifyInventoryLevelFact.createMany({
      data: [101, 102].map((n) =>
        completeInventoryLevelData({
          id: `level-${n}`,
          shopId,
          itemId: String(n),
          locationId: "11",
        }),
      ),
    });
    const readQuantities = shopify.readAvailable;
    const created = await createStocktake(
      db,
      null,
      { shop: SHOP, locationId: SOURCE, name: "Cellar", actor: STAFF },
      { readQuantities },
    );
    if (!created.ok) throw new Error(created.error);
    const id = created.stocktakeId;
    const lines = await prisma.stocktakeLineItem.findMany({
      where: { stocktakeId: id },
    });
    for (const line of lines) {
      expect(
        await saveStocktakeCount(
          db,
          null,
          { lineId: line.id, countedQty: 3 },
          { readQuantities },
        ),
      ).toEqual({ ok: true });
    }
    const complete = () =>
      completeStocktake(db, null, STAFF, id, { ...enabled(), readQuantities });
    return { id, complete };
  }

  describe.each([
    { confirmed: false, when: "still listed in ProPo" },
    { confirmed: true, when: "removed from ProPo" },
  ])("moving stock while the deleted product is $when", ({ confirmed }) => {
    describe("a transfer on its way (issue 489, item 1)", () => {
      /** 4 Red and 6 White have left the source; then White is deleted. */
      async function shippedThenDeleted() {
        const id = await draftTransfer([
          [RED, 4],
          [WHITE, 6],
        ]);
        expect(
          await shipTransfer(db, null, STAFF, id, enabled()),
        ).toMatchObject({
          ok: true,
        });
        await deleteInShopify(2, confirmed);
        const lines = await prisma.transferLineItem.findMany({
          where: { transferOrderId: id },
        });
        const lineId = (shopifyVariantId: string) =>
          lines.find((line) => line.shopifyVariantId === shopifyVariantId)!.id;
        return { id, lineId };
      }
      const statusOf = async (id: string) =>
        (await prisma.transferOrder.findUniqueOrThrow({ where: { id } }))
          .status;

      it("receives the product that is left, then writes the deleted one off", async () => {
        const { id, lineId } = await shippedThenDeleted();
        await countInOutstandingUnits(db, { transferId: id });
        await setTransferReceiveQuantity(db, {
          lineId: lineId(WHITE),
          quantity: 0,
        });

        expect(
          await postTransferReceipt(db, null, STAFF, id, enabled()),
        ).toMatchObject({ ok: true, receivedUnits: 4, completed: false });
        expect(stock()).toMatchObject({ redSource: 6, redDestination: 4 });

        expect(
          await closeTransfer(
            db,
            null,
            STAFF,
            id,
            { resolution: "WRITTEN_OFF" },
            enabled(),
          ),
        ).toMatchObject({
          ok: true,
          missingUnits: 6,
          resolution: "WRITTEN_OFF",
        });
        expect(await statusOf(id)).toBe("RECEIVED");
        // Nothing was ever sent for the deleted product after it left the source.
        expect(
          shopify.requests
            .slice(1)
            .flatMap((request) => request.changes)
            .filter((change) => change.inventoryItemId === item(102)),
        ).toEqual([]);
      });

      it("puts the product that is left back at the source once the deleted one is rejected", async () => {
        const { id, lineId } = await shippedThenDeleted();
        expect(
          await setTransferRejectedQuantity(db, {
            lineId: lineId(WHITE),
            rejectedQty: 6,
            note: "Deleted in Shopify",
          }),
        ).toEqual({ ok: true });

        expect(
          await closeTransfer(
            db,
            null,
            STAFF,
            id,
            { resolution: "RETURNED" },
            enabled(),
          ),
        ).toMatchObject({ ok: true, missingUnits: 4, resolution: "RETURNED" });
        expect(stock()).toMatchObject({ redSource: 10, redDestination: 0 });
        expect(await statusOf(id)).toBe("RECEIVED");
      });

      it("receive everything takes in what is left and names the deleted product as the line that is not", async () => {
        const { id } = await shippedThenDeleted();

        const result = await receiveTransfer(db, null, STAFF, id, enabled());

        expect(stock()).toMatchObject({
          redDestination: 4,
          whiteDestination: 0,
        });
        expect(result).toMatchObject({
          ok: false,
          problems: [
            {
              shopifyVariantId: WHITE,
              title: expect.stringContaining("White wine"),
            },
          ],
        });
        expect(await statusOf(id)).toBe("IN_TRANSIT");
      });
    });

    it("a half-shipped draft gives back the product that is left when it is cancelled (item 1, found while testing)", async () => {
      const id = await draftTransfer([
        [RED, 4],
        [WHITE, 6],
        [ROSE, 2],
      ]);
      shopify.next(() => ({
        kind: "rejected",
        errors: [
          {
            code: "ITEM_NOT_STOCKED_AT_LOCATION",
            message: "The item is not stocked at the location.",
            changeIndex: 2,
          },
        ],
      }));
      expect(await shipTransfer(db, null, STAFF, id, enabled())).toMatchObject({
        ok: false,
      });
      expect(stock()).toMatchObject({ redSource: 6, whiteSource: 14 });
      await deleteInShopify(2, confirmed);

      await cancelTransfer(db, null, STAFF, id, enabled());

      expect(stock()).toMatchObject({ redSource: 10 });
    });

    it("a half-applied count finishes for the product that is left (item 1, found while testing)", async () => {
      const { id, complete } = await countedCellar();
      shopify.next((request) => ({
        kind: "rejected",
        errors: [
          {
            code: "ITEM_NOT_STOCKED_AT_LOCATION",
            message: "The item is not stocked at the location.",
            changeIndex: request.changes.findIndex(
              (change) => change.inventoryItemId === item(101),
            ),
          },
        ],
      }));
      expect(await complete()).toMatchObject({ ok: false });
      expect(stock()).toMatchObject({ redSource: 10, whiteSource: 3 });
      await deleteInShopify(2, confirmed);

      expect(await complete()).toMatchObject({ ok: true });
      expect(stock()).toMatchObject({ redSource: 3 });
      expect(
        (await prisma.stocktake.findUniqueOrThrow({ where: { id } })).status,
      ).toBe("COMPLETED");
    });

    describe("undoing a change (issue 489, item 2)", () => {
      it("reverses the lines of a receipt that are left and marks the deleted one as refused", async () => {
        const supplier = await createSupplier(db, BUYER, {
          name: "Acme Supply",
          accountNumber: null,
          contactName: null,
          contactEmail: null,
          contactPhone: null,
          preferredContactMethod: null,
          website: null,
          addressLine1: null,
          addressLine2: null,
          city: null,
          region: null,
          postalCode: null,
          countryCode: null,
          currency: "USD",
          paymentTerms: null,
          shippingTerms: null,
          defaultTaxRatePercent: null,
          defaultLeadTimeDays: null,
          defaultRestockDays: null,
          minimumOrderValue: null,
          vendorNotes: null,
        });
        const today = "2026-11-10";
        const created = await createPurchaseOrderDraft(
          db,
          BUYER,
          {
            supplierId: supplier.id,
            locationGid: SOURCE,
            lines: [
              { variantGid: RED, quantity: 4 },
              { variantGid: WHITE, quantity: 2 },
            ].map((line) => ({
              ...line,
              unitCost: new Prisma.Decimal("2.50"),
            })),
          },
          { today },
        );
        await transitionPurchaseOrder(db, BUYER, created.id, 1, "markOrdered", {
          today,
        });
        const po = await loadPurchaseOrder(db, created.id);
        const received = await postPurchaseOrderReceipt(
          db,
          null,
          STAFF,
          {
            purchaseOrderId: po.id,
            idempotencyKey: randomUUID(),
            lines: po.lineItems.map((line) => ({
              lineItemId: line.id,
              acceptedQty: line.orderedQty,
            })),
          },
          enabled(),
        );
        expect(received.receipt).toMatchObject({ status: "POSTED" });
        expect(stock()).toMatchObject({ redSource: 14, whiteSource: 22 });
        await deleteInShopify(2, confirmed);

        const result = await reversePurchaseOrderReceipt(
          db,
          null,
          STAFF,
          { receiptId: received.receipt!.id },
          enabled(),
        );

        expect(stock()).toMatchObject({ redSource: 10 });
        expect(result.receipt).toMatchObject({ status: "PARTIALLY_REVERSED" });
        const left = (await loadPurchaseOrder(db, po.id)).lineItems;
        expect(
          Object.fromEntries(
            left.map((line) => [line.shopifyVariantId, line.receivedQty]),
          ),
        ).toEqual({ [RED]: 0, [WHITE]: 2 });
      });

      it("reverses the lines of an adjustment that are left and marks the deleted one as refused", async () => {
        const options = { ...enabled(), readAvailable: shopify.readAvailable };
        const adjusted = await submitAdjustment(
          db,
          null,
          STAFF,
          {
            submissionId: randomUUID(),
            locationId: SOURCE,
            reason: "damaged",
            mode: "ADJUST",
            note: null,
            linesText: "RED-75, -3\nWHT-75, -5",
          },
          options,
        );
        if (!adjusted.ok || !adjusted.operationId) {
          throw new Error("the adjustment was refused");
        }
        expect(stock()).toMatchObject({ redSource: 7, whiteSource: 15 });
        await deleteInShopify(2, confirmed);

        await reverseAdjustment(
          db,
          null,
          STAFF,
          { operationId: adjusted.operationId, note: null },
          options,
        );

        expect(stock()).toMatchObject({ redSource: 10 });
        expect(
          await prisma.inventoryOperation.findFirst({
            where: { reversesOperationId: adjusted.operationId },
            select: {
              status: true,
              appliedLineCount: true,
              failedLineCount: true,
            },
          }),
        ).toEqual({
          status: "PARTIALLY_APPLIED",
          appliedLineCount: 1,
          failedLineCount: 1,
        });
      });
    });
  });

  describe("a location that is no longer in use (issue 489, item 3)", () => {
    for (const [what, data] of [
      ["switched off", { isActive: false }],
      [
        "deleted",
        {
          existenceState: "ABSENT",
          existenceKind: "ABSENT_CONFIRMED_QUERY",
          deletedAt: new Date("2026-12-01T00:00:00Z"),
          deletionSource: "CONFIRMED_QUERY",
        },
      ],
    ] as const) {
      it(`names a destination that was ${what}, not its Shopify id`, async () => {
        const id = await draftTransfer([[RED, 4]]);
        await shipTransfer(db, null, STAFF, id, enabled());
        await prisma.shopifyLocationFact.updateMany({
          where: { shopifyGid: DESTINATION },
          data,
        });

        const result = await receiveTransfer(db, null, STAFF, id, enabled());

        if (result.ok) throw new Error("expected the receipt to be refused");
        expect(result.error).not.toContain("gid://");
        expect(result.error).toContain("Shop floor");
        expect(stock()).toMatchObject({ redDestination: 0 });
      });
    }
  });

  describe("a count (issue 489, item 4)", () => {
    it("still names the deleted product in the export", async () => {
      const { id } = await countedCellar();
      await deleteInShopify(2);
      const white = (await listStocktakeLinesForExport(db, id)).find(
        (line) => line.shopifyVariantId === WHITE,
      );
      expect(white).toMatchObject({
        title: expect.stringContaining("White wine"),
        sku: "WHT-75",
      });
    });

    it("says which product is gone and what to do, instead of asking for a catalog sync", async () => {
      const { complete } = await countedCellar();
      await deleteInShopify(2);
      const result = await complete();
      if (result.ok) throw new Error("expected the count to stay open");
      expect(result.error).toContain("White wine");
      expect(result.error).not.toContain("gid://");
      expect(result.error).not.toContain("Sync catalog");
    });
  });
});
