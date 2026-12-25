/**
 * Purchase-order receiving against PostgreSQL through the tenant database
 * wrapper, with the in-memory Shopify double from the inventory ledger suite:
 * what is counted as received, when, and what happens when Shopify refuses,
 * goes quiet or is switched off.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Prisma, type PrismaClient } from "@prisma/client";
import { RECEIVING_OFF_MESSAGE } from "../../../lib/po-display";
import { findScannedLine } from "../../../lib/purchasing/receiving-scan";
import { saveCostSyncSetting } from "../../../lib/replenishment/settings.server";
import { STAFF_REQUIRED_MESSAGE } from "../../../services/inventory-writes/actor.server";
import type { ExecuteInventoryOperationOptions } from "../../../services/inventory-writes/execute.server";
import type { ReadAvailableQuantities } from "../../../services/inventory-writes/shopify-levels.server";
import type { InventoryActor } from "../../../services/inventory-writes/types";
import type { PurchasingActor } from "../../../services/purchasing/actor.server";
import {
  getAverageCostHistory,
  listAverageCosts,
} from "../../../services/purchasing/average-cost.server";
import {
  costSyncBacklog,
  pushAverageCosts,
  readCostSyncState,
} from "../../../services/purchasing/average-cost-sync.server";
import { PurchasingError } from "../../../services/purchasing/errors";
import { listPurchasingEvents } from "../../../services/purchasing/events.server";
import { getIncomingQuantities } from "../../../services/purchasing/planning.server";
import {
  loadPurchaseOrder,
  RECEIPT_IN_FLIGHT_MESSAGE,
} from "../../../services/purchasing/purchase-order-records.server";
import {
  createPurchaseOrderDraft,
  setLineCancelledQuantity,
  transitionPurchaseOrder,
  updatePurchaseOrderLine,
} from "../../../services/purchasing/purchase-orders.server";
import {
  getReceivingWorksheet,
  listPurchaseOrderReceipts,
  MAX_RECEIPT_LINES,
  postPurchaseOrderReceipt,
  resumePurchaseOrderReceipt,
  reversePurchaseOrderReceipt,
  type ReceiptLineInput,
  type ReceivingOptions,
  type ReceivingResult,
} from "../../../services/purchasing/receiving.server";
import { createSupplier } from "../../../services/purchasing/suppliers.server";
import { asksForReview } from "../../../services/review-prompt.server";
import { FakeShopify, item } from "../../../../scripts/tenant-enforcement/tests/fake-shopify-inventory";
import {
  completeInventoryItemData,
  completeInventoryLevelData,
  completeLocationData,
  completeProductData,
  completeVariantData,
} from "../../../../scripts/tenant-enforcement/tests/pr5-f3-test-helpers";
import { issueTenantAuthority } from "../../authority.server";
import { createTenantDb, type TenantDb } from "../../tenant-db.server";
import {
  DELETED_IN_SHOPIFY,
  LIVE_IN_SHOPIFY,
  requireRuntimeUrl,
  resetAndEnforce,
  seedTwoShops,
  SHOP_A_DOMAIN,
  SHOP_B_DOMAIN,
} from "./helpers";

const BUYER: PurchasingActor = { type: "STAFF", id: "42" };
const RECEIVER: InventoryActor = {
  shopifyUserId: "42",
  displayName: null,
  channel: "ADMIN",
};
const TODAY = "2026-11-10";

const BLUE = "gid://shopify/ProductVariant/201";
const RED = "gid://shopify/ProductVariant/202";
const UNTRACKED = "gid://shopify/ProductVariant/203";
const BLUE_ITEM = 301;
const RED_ITEM = 302;
const WAREHOUSE = "gid://shopify/Location/401";
const WAREHOUSE_NUMBER = 401;
const SHOP_B_LOCATION = "gid://shopify/Location/411";
const SHOP_B_VARIANT = "gid://shopify/ProductVariant/901";

const supplierProfile = (name: string) => ({
  name,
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

async function purchasingError(promise: Promise<unknown>): Promise<PurchasingError> {
  const error = await promise.then(
    () => null,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(PurchasingError);
  return error as PurchasingError;
}

describe("purchase-order receiving", () => {
  let prisma: PrismaClient;
  let dbA: TenantDb;
  let dbB: TenantDb;
  let shopify: FakeShopify;
  let submissions = 0;

  const enabled = (): ExecuteInventoryOperationOptions => ({
    sendBatch: shopify.send,
    isCapabilityEnabled: () => true,
  });
  const switchedOff = (): ExecuteInventoryOperationOptions => ({
    sendBatch: shopify.send,
    isCapabilityEnabled: () => false,
  });
  const nextKey = () => `receiving-test-${++submissions}`;
  const stock = (itemNumber: number) => shopify.level(itemNumber, WAREHOUSE_NUMBER);

  beforeAll(async () => {
    const ctx = await resetAndEnforce();
    prisma = ctx.migrationPrisma;
    await ctx.runtimePrisma.$disconnect();
    const { shopA, shopB } = await seedTwoShops(prisma);

    await prisma.shopifyProductFact.createMany({
      data: [
        completeProductData({ id: "101", shopId: shopA.id, title: "Widget" }),
        completeProductData({ id: "109", shopId: shopB.id, title: "Shop B widget" }),
      ],
    });
    await prisma.shopifyVariantFact.createMany({
      data: [
        { ...completeVariantData({ id: "201", shopId: shopA.id, productId: "101" }), title: "Blue" },
        { ...completeVariantData({ id: "202", shopId: shopA.id, productId: "101" }), title: "Red" },
        { ...completeVariantData({ id: "203", shopId: shopA.id, productId: "101" }), title: "Green" },
        completeVariantData({ id: "901", shopId: shopB.id, productId: "109" }),
      ],
    });
    await prisma.shopifyInventoryItemFact.createMany({
      data: [
        completeInventoryItemData({ id: "301", shopId: shopA.id, variantId: "201" }),
        completeInventoryItemData({ id: "302", shopId: shopA.id, variantId: "202" }),
        completeInventoryItemData({ id: "391", shopId: shopB.id, variantId: "901" }),
      ],
    });
    await prisma.shopifyLocationFact.createMany({
      data: [
        { ...completeLocationData({ id: "401", shopId: shopA.id }), name: "Warehouse" },
        { ...completeLocationData({ id: "411", shopId: shopB.id, requestGen: 13n }), name: "Shop B" },
      ],
    });

    requireRuntimeUrl();
    dbA = createTenantDb(
      issueTenantAuthority({
        shopId: shopA.id,
        myshopifyDomain: SHOP_A_DOMAIN,
        source: "verified_admin_request",
      }),
    );
    dbB = createTenantDb(
      issueTenantAuthority({
        shopId: shopB.id,
        myshopifyDomain: SHOP_B_DOMAIN,
        source: "verified_admin_request",
      }),
    );
  }, 180_000);

  beforeEach(async () => {
    await prisma.$executeRawUnsafe(
      `TRUNCATE TABLE "InventoryOperationLine", "InventoryOperation",
         "PurchaseOrderReceiptLine", "PurchaseOrderReceipt", "LeadTimeSnapshot",
         "PurchasingEvent", "PurchaseOrderCharge", "POLineItem", "PurchaseOrder",
         "Supplier", "AverageCostEvent", "VariantAverageCost" CASCADE`,
    );
    await prisma.shopifyLocationFact.updateMany({
      where: { shopifyGid: WAREHOUSE },
      data: { isActive: true },
    });
    shopify = new FakeShopify();
    shopify.setLevel(BLUE_ITEM, 4, WAREHOUSE_NUMBER);
    shopify.setLevel(RED_ITEM, 0, WAREHOUSE_NUMBER);
  });

  afterAll(async () => {
    await prisma?.$disconnect();
  });

  /** An ordered purchase order for 10 Blue and 6 Red, with its line ids. */
  async function orderedPo(
    lines: Array<{ variantGid: string; quantity: number }> = [
      { variantGid: BLUE, quantity: 10 },
      { variantGid: RED, quantity: 6 },
    ],
  ) {
    const supplier = await createSupplier(dbA, BUYER, supplierProfile("Acme Supply"));
    const created = await createPurchaseOrderDraft(
      dbA,
      BUYER,
      {
        supplierId: supplier.id,
        locationGid: WAREHOUSE,
        lines: lines.map((line) => ({ ...line, unitCost: new Prisma.Decimal("2.50") })),
      },
      { today: TODAY },
    );
    await transitionPurchaseOrder(dbA, BUYER, created.id, 1, "markOrdered", { today: TODAY });
    const po = await loadPurchaseOrder(dbA, created.id);
    const lineId = (variantGid: string) =>
      po.lineItems.find((line) => line.shopifyVariantId === variantGid)!.id;
    return { id: po.id, supplierId: supplier.id, lineId };
  }

  function receive(
    purchaseOrderId: string,
    lines: ReceiptLineInput[],
    extra: { key?: string; allowOverReceipt?: boolean; actor?: InventoryActor } = {},
    options: ReceivingOptions = enabled(),
  ): Promise<ReceivingResult> {
    return postPurchaseOrderReceipt(
      dbA,
      null,
      extra.actor ?? RECEIVER,
      {
        purchaseOrderId,
        idempotencyKey: extra.key ?? nextKey(),
        lines,
        allowOverReceipt: extra.allowOverReceipt,
      },
      options,
    );
  }

  async function received(purchaseOrderId: string) {
    const po = await loadPurchaseOrder(dbA, purchaseOrderId);
    return {
      status: po.status,
      fullyReceivedAt: po.fullyReceivedAt,
      byVariant: Object.fromEntries(
        po.lineItems.map((line) => [line.shopifyVariantId, line.receivedQty]),
      ),
    };
  }

  const receiptRows = () => prisma.purchaseOrderReceipt.count();
  const ledgerRows = () => prisma.inventoryOperation.count();

  /** Shopify refuses the change at `index` of the next request and applies nothing. */
  function refuseNextChangeAt(index: number) {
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

  describe("receiving a delivery", () => {
    it("adds the accepted units to Shopify and counts them on the order", async () => {
      const po = await orderedPo();

      const result = await receive(po.id, [{ lineItemId: po.lineId(BLUE), acceptedQty: 4 }]);

      expect(result.complete).toBe(true);
      expect(result.message).toBe("Receipt 1: 4 units received.");
      expect(result.receipt).toMatchObject({
        receiptNumber: 1,
        status: "POSTED",
        locationGid: WAREHOUSE,
        actorChannel: "ADMIN",
        actorUserId: "42",
      });
      expect(result.receipt!.lines).toMatchObject([{ acceptedQty: 4, postedQty: 4 }]);
      expect(stock(BLUE_ITEM)).toBe(8);
      expect(await received(po.id)).toMatchObject({
        status: "PARTIAL",
        fullyReceivedAt: null,
        byVariant: { [BLUE]: 4, [RED]: 0 },
      });

      const [operation] = await prisma.inventoryOperation.findMany({ include: { lines: true } });
      expect(operation).toMatchObject({
        kind: "RECEIPT",
        status: "APPLIED",
        idempotencyKey: `po-receipt:${result.receipt!.id}`,
        sourceType: "PurchaseOrderReceipt",
        sourceId: result.receipt!.id,
        reason: "received",
        quantityName: "available",
        actorShopifyUserId: "42",
      });
      expect(operation.lines).toMatchObject([
        {
          inventoryItemGid: "gid://shopify/InventoryItem/301",
          locationGid: WAREHOUSE,
          delta: 4,
          changeFromQuantity: null,
        },
      ]);

      const [event] = await listPurchasingEvents(dbA, {
        subjectType: "PURCHASE_ORDER",
        subjectId: po.id,
      });
      expect(event).toMatchObject({
        action: "purchase_order.received",
        actorType: "STAFF",
        actorId: "42",
        details: {
          receiptNumber: 1,
          postedUnits: 4,
          fromStatus: "ORDERED",
          toStatus: "PARTIAL",
        },
      });
    });

    it("measures the lead time from when the order was first sent, not from when it was marked as ordered", async () => {
      const po = await orderedPo();
      await prisma.purchaseOrder.update({
        where: { id: po.id },
        data: {
          sentAt: new Date(Date.now() - 5 * 86_400_000),
          orderedAt: new Date(Date.now() - 3 * 86_400_000),
        },
      });

      await receive(po.id, [
        { lineItemId: po.lineId(BLUE), acceptedQty: 10 },
        { lineItemId: po.lineId(RED), acceptedQty: 6 },
      ]);

      expect((await received(po.id)).status).toBe("RECEIVED");
      const snapshot = await prisma.leadTimeSnapshot.findFirstOrThrow({
        where: { purchaseOrderId: po.id },
      });
      expect(snapshot.leadTimeDays).toBeCloseTo(5, 1);
    });

    it("marks the order received once the last delivery is in, and measures the lead time", async () => {
      const po = await orderedPo();
      await prisma.purchaseOrder.update({
        where: { id: po.id },
        data: { orderedAt: new Date(Date.now() - 3 * 86_400_000) },
      });

      await receive(po.id, [
        { lineItemId: po.lineId(BLUE), acceptedQty: 10 },
        { lineItemId: po.lineId(RED), acceptedQty: 2 },
      ]);
      expect((await received(po.id)).status).toBe("PARTIAL");
      expect((await getIncomingQuantities(dbA)).get(RED)).toBe(4);

      const second = await receive(po.id, [{ lineItemId: po.lineId(RED), acceptedQty: 4 }]);

      expect(second.receipt).toMatchObject({ receiptNumber: 2, status: "POSTED" });
      const after = await received(po.id);
      expect(after.status).toBe("RECEIVED");
      expect(after.fullyReceivedAt).toBeInstanceOf(Date);
      expect(stock(BLUE_ITEM)).toBe(14);
      expect(stock(RED_ITEM)).toBe(6);
      expect((await getIncomingQuantities(dbA)).size).toBe(0);

      const snapshot = await prisma.leadTimeSnapshot.findFirstOrThrow({
        where: { purchaseOrderId: po.id },
      });
      expect(snapshot.leadTimeDays).toBeCloseTo(3, 1);
      const supplier = await prisma.supplier.findUniqueOrThrow({ where: { id: po.supplierId } });
      expect(supplier.leadTimeDays).toBeCloseTo(3, 1);

      const denied = await purchasingError(
        receive(po.id, [{ lineItemId: po.lineId(RED), acceptedQty: 1 }]),
      );
      expect(denied.message).toBe("A received purchase order cannot be received.");
    });

    it("records rejected units without stocking them or reducing what is still expected", async () => {
      const po = await orderedPo();

      const result = await receive(po.id, [
        { lineItemId: po.lineId(BLUE), acceptedQty: 3, rejectedQty: 2, rejectReason: " Crushed carton " },
      ]);

      expect(result.message).toBe("Receipt 1: 3 units received and 2 units rejected.");
      expect(result.receipt!.lines).toMatchObject([
        { acceptedQty: 3, rejectedQty: 2, rejectReason: "Crushed carton", postedQty: 3 },
      ]);
      expect(stock(BLUE_ITEM)).toBe(7);
      const worksheet = await getReceivingWorksheet(dbA, po.id);
      expect(worksheet.denial).toBeNull();
      expect(worksheet.lines.find((line) => line.shopifyVariantId === BLUE)).toMatchObject({
        name: "Widget - Blue",
        orderedQty: 10,
        receivedQty: 3,
        rejectedQty: 2,
        pendingQty: 0,
        openQty: 7,
      });
    });

    it("records a delivery that was rejected in full without touching Shopify", async () => {
      const po = await orderedPo();

      const result = await receive(po.id, [{ lineItemId: po.lineId(RED), acceptedQty: 0, rejectedQty: 6 }]);

      expect(result.complete).toBe(true);
      expect(result.message).toBe("Receipt 1: 6 units rejected. No stock changed.");
      expect(shopify.requests).toHaveLength(0);
      expect(await ledgerRows()).toBe(0);
      expect(await received(po.id)).toMatchObject({ status: "ORDERED", byVariant: { [RED]: 0 } });
    });

    it("sends one stock change for two lines of the same product", async () => {
      const po = await orderedPo([{ variantGid: BLUE, quantity: 10 }]);
      const first = await prisma.pOLineItem.findFirstOrThrow({ where: { purchaseOrderId: po.id } });
      const second = await prisma.pOLineItem.create({
        data: {
          shopId: first.shopId,
          purchaseOrderId: po.id,
          shopifyVariantId: BLUE,
          inventoryItemGid: first.inventoryItemGid,
          orderedQty: 5,
          unitCost: "2.0000",
          position: 1,
        },
      });

      const result = await receive(po.id, [
        { lineItemId: first.id, acceptedQty: 10 },
        { lineItemId: second.id, acceptedQty: 5 },
      ]);

      expect(result.complete).toBe(true);
      expect(shopify.requests).toHaveLength(1);
      expect(shopify.requests[0].changes).toMatchObject([{ delta: 15 }]);
      expect(stock(BLUE_ITEM)).toBe(19);
      const lines = await prisma.pOLineItem.findMany({
        where: { purchaseOrderId: po.id },
        orderBy: { position: "asc" },
      });
      expect(lines.map((line) => line.receivedQty)).toEqual([10, 5]);
      expect((await received(po.id)).status).toBe("RECEIVED");
    });
  });

  describe("the App Store review moment", () => {
    // What the receive action passes for a delivery Shopify confirmed in full.
    const stocked = { warning: null, received: [{ units: 1 }] };

    it("is the shop's first receipt that put stock in, and only this shop's", async () => {
      const po = await orderedPo();
      expect(await asksForReview(dbA, stocked)).toBe(false);

      await receive(po.id, [{ lineItemId: po.lineId(RED), acceptedQty: 0, rejectedQty: 6 }]);
      expect(await asksForReview(dbA, { warning: null, received: [] })).toBe(false);
      expect(await asksForReview(dbA, stocked)).toBe(false);

      refuseNextChangeAt(0);
      const refused = await receive(po.id, [{ lineItemId: po.lineId(BLUE), acceptedQty: 1 }]);
      expect(refused.complete).toBe(false);
      expect(await asksForReview(dbA, stocked)).toBe(false);

      await receive(po.id, [{ lineItemId: po.lineId(BLUE), acceptedQty: 2 }]);
      expect(await asksForReview(dbA, stocked)).toBe(true);
      expect(await asksForReview(dbB, stocked)).toBe(false);

      await receive(po.id, [{ lineItemId: po.lineId(RED), acceptedQty: 1 }]);
      expect(await asksForReview(dbA, stocked)).toBe(false);
    });
  });

  describe("retries and concurrent submissions", () => {
    it("returns the same receipt when the same submission is sent again", async () => {
      const po = await orderedPo();
      const lines = [{ lineItemId: po.lineId(BLUE), acceptedQty: 4 }];

      const first = await receive(po.id, lines, { key: "receiving-retry-0001" });
      const again = await receive(po.id, lines, { key: "receiving-retry-0001" });

      expect(again.receipt!.id).toBe(first.receipt!.id);
      expect(again.complete).toBe(true);
      expect(await receiptRows()).toBe(1);
      expect(shopify.requests).toHaveLength(1);
      expect(stock(BLUE_ITEM)).toBe(8);
      expect((await received(po.id)).byVariant[BLUE]).toBe(4);
    });

    it("refuses a reused key that carries different quantities", async () => {
      const po = await orderedPo();
      await receive(po.id, [{ lineItemId: po.lineId(BLUE), acceptedQty: 4 }], {
        key: "receiving-reuse-0001",
      });

      const error = await purchasingError(
        receive(po.id, [{ lineItemId: po.lineId(BLUE), acceptedQty: 5 }], {
          key: "receiving-reuse-0001",
        }),
      );

      expect(error.code).toBe("conflict");
      expect(stock(BLUE_ITEM)).toBe(8);
      expect((await received(po.id)).byVariant[BLUE]).toBe(4);
    });

    it("receives once when the same submission arrives twice at the same moment", async () => {
      const po = await orderedPo();
      const lines = [{ lineItemId: po.lineId(BLUE), acceptedQty: 10 }];

      const results = await Promise.all([
        receive(po.id, lines, { key: "receiving-double-0001" }),
        receive(po.id, lines, { key: "receiving-double-0001" }),
      ]);

      expect(new Set(results.map((result) => result.receipt!.id)).size).toBe(1);
      expect(await receiptRows()).toBe(1);
      expect(stock(BLUE_ITEM)).toBe(14);
      // Whichever request settled, the other may still report the receipt as
      // unfinished; asking again shows it posted and counted once.
      const settled = await resumePurchaseOrderReceipt(dbA, null, results[0].receipt!.id, enabled());
      expect(settled.receipt!.status).toBe("POSTED");
      expect((await received(po.id)).byVariant[BLUE]).toBe(10);
    });

    /** Runs `request` ten times at once and returns the answers; none may fail. */
    async function tenAtOnce(
      request: () => Promise<ReceivingResult>,
    ): Promise<ReceivingResult[]> {
      const outcomes = await Promise.allSettled(Array.from({ length: 10 }, request));
      expect(
        outcomes.flatMap((outcome) =>
          outcome.status === "rejected" ? [String(outcome.reason)] : [],
        ),
      ).toEqual([]);
      return outcomes.map(
        (outcome) => (outcome as PromiseFulfilledResult<ReceivingResult>).value,
      );
    }

    // Which request loses a race depends on timing, so each burst runs three
    // times: before the fix, one round in six got through by chance.
    it("answers every one of ten identical submissions that arrive at once, and receives once", async () => {
      const po = await orderedPo();
      for (let round = 1; round <= 3; round++) {
        const lines = [{ lineItemId: po.lineId(BLUE), acceptedQty: 3 }];

        const results = await tenAtOnce(() =>
          receive(po.id, lines, { key: `receiving-burst-000${round}` }),
        );

        expect(new Set(results.map((result) => result.receipt!.id)).size).toBe(1);
        expect(await receiptRows()).toBe(round);
        expect(shopify.requests).toHaveLength(round);
        expect(stock(BLUE_ITEM)).toBe(4 + 3 * round);
        // A request that lost the race may still say "not confirmed yet";
        // asking again shows the receipt posted and counted once.
        const settled = await resumePurchaseOrderReceipt(dbA, null, results[0].receipt!.id, enabled());
        expect(settled.receipt!.status).toBe("POSTED");
        expect(shopify.requests).toHaveLength(round);
        expect((await received(po.id)).byVariant[BLUE]).toBe(3 * round);
      }
    });

    it("answers every one of ten retries of a pending delivery while receiving is switched off", async () => {
      const po = await orderedPo();
      for (let round = 1; round <= 3; round++) {
        shopify.loseNextResponse();
        const pending = await receive(po.id, [{ lineItemId: po.lineId(RED), acceptedQty: 2 }]);

        const results = await tenAtOnce(() =>
          resumePurchaseOrderReceipt(dbA, null, pending.receipt!.id, switchedOff()),
        );

        for (const result of results) {
          expect(result.complete).toBe(false);
          expect(result.receipt!.status).toBe("PENDING");
          expect(result.message).toMatch(/receiving is turned off for this store/);
        }
        expect(shopify.requests).toHaveLength(round);
        expect((await received(po.id)).byVariant[RED]).toBe(0);
      }
    });

    it("answers every one of ten identical reversals that arrive at once, and takes the stock back once", async () => {
      const po = await orderedPo();
      for (let round = 1; round <= 3; round++) {
        const receipt = await receive(po.id, [{ lineItemId: po.lineId(BLUE), acceptedQty: 3 }]);
        expect(stock(BLUE_ITEM)).toBe(7);

        await tenAtOnce(() =>
          reversePurchaseOrderReceipt(dbA, null, RECEIVER, { receiptId: receipt.receipt!.id }, enabled()),
        );

        expect(shopify.requests).toHaveLength(2 * round);
        expect(stock(BLUE_ITEM)).toBe(4);
        const settled = await resumePurchaseOrderReceipt(dbA, null, receipt.receipt!.id, enabled());
        expect(settled.receipt!.status).toBe("REVERSED");
        expect(shopify.requests).toHaveLength(2 * round);
        expect(await received(po.id)).toMatchObject({ status: "ORDERED", byVariant: { [BLUE]: 0 } });
      }
    });

    it("lets only one of two different deliveries claim the same open units", async () => {
      const po = await orderedPo();
      const lines = [{ lineItemId: po.lineId(BLUE), acceptedQty: 10 }];

      const outcomes = await Promise.allSettled([receive(po.id, lines), receive(po.id, lines)]);

      const accepted = outcomes.filter((outcome) => outcome.status === "fulfilled");
      const refused = outcomes.filter((outcome) => outcome.status === "rejected");
      expect(accepted).toHaveLength(1);
      expect(refused).toHaveLength(1);
      expect((refused[0] as PromiseRejectedResult).reason).toBeInstanceOf(PurchasingError);
      expect(await receiptRows()).toBe(1);
      expect(stock(BLUE_ITEM)).toBe(14);
      expect((await received(po.id)).byVariant[BLUE]).toBe(10);
    });
  });

  describe("input and state rules", () => {
    it("refuses more than the line still expects unless the extra units are confirmed", async () => {
      const po = await orderedPo();
      const line = po.lineId(RED);

      const error = await purchasingError(receive(po.id, [{ lineItemId: line, acceptedQty: 7 }]));
      expect(error.code).toBe("invalid_input");
      expect(error.fieldErrors[`line:${line}`]).toMatch(/^Only 6 units more expected\./);
      expect(await receiptRows()).toBe(0);
      expect(shopify.requests).toHaveLength(0);

      const confirmed = await receive(
        po.id,
        [
          { lineItemId: line, acceptedQty: 7 },
          { lineItemId: po.lineId(BLUE), acceptedQty: 10 },
        ],
        { allowOverReceipt: true },
      );
      expect(confirmed.complete).toBe(true);
      expect(stock(RED_ITEM)).toBe(7);
      expect(await received(po.id)).toMatchObject({ status: "RECEIVED", byVariant: { [RED]: 7 } });
    });

    it("rejects quantities that are not whole numbers in range", async () => {
      const po = await orderedPo();
      const line = po.lineId(BLUE);

      for (const acceptedQty of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 1_000_001]) {
        const error = await purchasingError(receive(po.id, [{ lineItemId: line, acceptedQty }]));
        expect(error.code).toBe("invalid_input");
        expect(error.fieldErrors[`line:${line}`]).toMatch(/whole numbers/);
      }
      const rejected = await purchasingError(
        receive(po.id, [{ lineItemId: line, acceptedQty: 1, rejectedQty: -2 }]),
      );
      expect(rejected.fieldErrors[`line:${line}`]).toMatch(/whole numbers/);
      const asText = await purchasingError(
        receive(po.id, [{ lineItemId: line, acceptedQty: "3" as unknown as number }]),
      );
      expect(asText.code).toBe("invalid_input");

      expect(await receiptRows()).toBe(0);
      expect(shopify.requests).toHaveLength(0);
    });

    it("rejects an empty receipt, a repeated line, an unknown line and a malformed key", async () => {
      const po = await orderedPo();
      const line = po.lineId(BLUE);

      expect((await purchasingError(receive(po.id, []))).message).toBe(
        "Enter a quantity for at least one line.",
      );
      expect(
        (await purchasingError(receive(po.id, [{ lineItemId: line, acceptedQty: 0 }]))).message,
      ).toBe("Enter a quantity for at least one line.");
      expect(
        (
          await purchasingError(
            receive(po.id, [
              { lineItemId: line, acceptedQty: 1 },
              { lineItemId: line, acceptedQty: 1 },
            ]),
          )
        ).fieldErrors[`line:${line}`],
      ).toBe("This line appears twice on the receipt.");
      expect(
        (await purchasingError(receive(po.id, [{ lineItemId: "not-a-line", acceptedQty: 1 }]))).code,
      ).toBe("invalid_input");
      for (const key of ["", "short", "has spaces in it", "x".repeat(129)]) {
        const error = await purchasingError(
          receive(po.id, [{ lineItemId: line, acceptedQty: 1 }], { key }),
        );
        expect(error.code).toBe("invalid_input");
      }

      expect(await receiptRows()).toBe(0);
    });

    it("receives only against sent, ordered and partially received orders", async () => {
      const supplier = await createSupplier(dbA, BUYER, supplierProfile("Draft Supply"));
      const draft = await createPurchaseOrderDraft(
        dbA,
        BUYER,
        {
          supplierId: supplier.id,
          locationGid: WAREHOUSE,
          lines: [{ variantGid: BLUE, quantity: 5, unitCost: new Prisma.Decimal("1") }],
        },
        { today: TODAY },
      );
      const draftLine = (await loadPurchaseOrder(dbA, draft.id)).lineItems[0].id;
      const lines = [{ lineItemId: draftLine, acceptedQty: 1 }];

      expect((await purchasingError(receive(draft.id, lines))).message).toBe(
        "Send this purchase order or mark it as ordered before receiving it.",
      );

      await transitionPurchaseOrder(dbA, BUYER, draft.id, 1, "markSent", { today: TODAY });
      expect((await receive(draft.id, lines)).complete).toBe(true);

      const version = (await loadPurchaseOrder(dbA, draft.id)).version;
      await transitionPurchaseOrder(dbA, BUYER, draft.id, version, "close");
      expect((await purchasingError(receive(draft.id, lines))).message).toBe(
        "A closed purchase order cannot be received.",
      );
      await transitionPurchaseOrder(dbA, BUYER, draft.id, version, "archive");
      expect((await purchasingError(receive(draft.id, lines))).message).toBe(
        "Archived purchase orders are read-only. Unarchive it first.",
      );

      const cancelled = await orderedPo();
      await transitionPurchaseOrder(dbA, BUYER, cancelled.id, 1, "cancel");
      const denied = await purchasingError(
        receive(cancelled.id, [{ lineItemId: cancelled.lineId(BLUE), acceptedQty: 1 }]),
      );
      expect(denied.code).toBe("invalid_state");
      expect(denied.message).toBe("A cancelled purchase order cannot be received.");
      expect(stock(BLUE_ITEM)).toBe(5);
    });

    it("needs a signed-in staff member", async () => {
      const po = await orderedPo();

      const error = await purchasingError(
        receive(po.id, [{ lineItemId: po.lineId(BLUE), acceptedQty: 1 }], {
          actor: { shopifyUserId: null, displayName: null, channel: "POS" },
        }),
      );

      expect(error.message).toBe(STAFF_REQUIRED_MESSAGE);
      expect(await receiptRows()).toBe(0);
    });

    it("refuses a product Shopify has no inventory item for", async () => {
      const po = await orderedPo([
        { variantGid: BLUE, quantity: 2 },
        { variantGid: UNTRACKED, quantity: 2 },
      ]);
      const line = po.lineId(UNTRACKED);

      const error = await purchasingError(
        receive(po.id, [
          { lineItemId: po.lineId(BLUE), acceptedQty: 2 },
          { lineItemId: line, acceptedQty: 2 },
        ]),
      );

      expect(error.fieldErrors[`line:${line}`]).toMatch(/does not track stock .* or clear its count if the product was deleted/);
      expect(await receiptRows()).toBe(0);
      expect(stock(BLUE_ITEM)).toBe(4);
    });

    it("refuses to put stock away at a location Shopify has deactivated", async () => {
      const po = await orderedPo();
      await prisma.shopifyLocationFact.updateMany({
        where: { shopifyGid: WAREHOUSE },
        data: { isActive: false },
      });

      const error = await purchasingError(
        receive(po.id, [{ lineItemId: po.lineId(BLUE), acceptedQty: 1 }]),
      );

      expect(error.code).toBe("invalid_state");
      expect(error.message).toMatch(/^Warehouse is deactivated in Shopify/);
      expect(await receiptRows()).toBe(0);
    });
  });

  describe("after something changed in Shopify since the order was placed", () => {
    const setCodes = (shopifyGid: string, sku: string | null, barcode: string | null) =>
      prisma.shopifyVariantFact.updateMany({ where: { shopifyGid }, data: { sku, barcode } });
    const scan = async (purchaseOrderId: string, code: string) =>
      findScannedLine((await getReceivingWorksheet(dbA, purchaseOrderId)).lines, code)
        ?.lineItemId ?? null;

    afterEach(async () => {
      await setCodes(BLUE, null, null);
      await setCodes(RED, null, null);
      await prisma.shopifyVariantFact.updateMany({ where: { shopifyGid: RED }, data: LIVE_IN_SHOPIFY });
      await prisma.shopifyLocationFact.updateMany({
        where: { shopifyGid: WAREHOUSE },
        data: LIVE_IN_SHOPIFY,
      });
    });

    it("counts a delivery by a barcode that was added after the order was placed", async () => {
      const po = await orderedPo();

      await setCodes(BLUE, "BLUE-1", "5010001");

      expect(await scan(po.id, "5010001")).toBe(po.lineId(BLUE));
      expect(await scan(po.id, "blue-1")).toBe(po.lineId(BLUE));
    });

    it("counts the right product after two swapped barcodes were corrected", async () => {
      await setCodes(BLUE, null, "5010001");
      await setCodes(RED, null, "5010002");
      const po = await orderedPo();
      expect(await scan(po.id, "5010001")).toBe(po.lineId(BLUE));

      await setCodes(BLUE, null, "5010002");
      await setCodes(RED, null, "5010001");

      expect(await scan(po.id, "5010001")).toBe(po.lineId(RED));
      expect(await scan(po.id, "5010002")).toBe(po.lineId(BLUE));
    });

    it("keeps the SKU and barcode a deleted product was ordered with", async () => {
      await setCodes(RED, "RED-1", "5010002");
      const po = await orderedPo();

      await prisma.shopifyVariantFact.updateMany({ where: { shopifyGid: RED }, data: DELETED_IN_SHOPIFY });

      const { lines } = await getReceivingWorksheet(dbA, po.id);
      expect(lines.find((line) => line.lineItemId === po.lineId(RED))).toMatchObject({
        sku: "RED-1",
        barcode: "5010002",
      });
    });

    it.each([
      [
        "switched off",
        { isActive: false },
        "Warehouse is deactivated in Shopify, so stock cannot be received there. Reactivate the location in Shopify, or",
      ],
      [
        "deleted",
        DELETED_IN_SHOPIFY,
        "The destination of this purchase order is not among the locations ProPo has from Shopify, so nothing was received. If the location is new, sync the catalog and try again. If it was deleted,",
      ],
    ])("names a way out when the location was %s", async (_, change, reason) => {
      const po = await orderedPo();
      const deliver = () => receive(po.id, [{ lineItemId: po.lineId(BLUE), acceptedQty: 1 }]);
      const setLocation = (data: Record<string, unknown>) =>
        prisma.shopifyLocationFact.updateMany({ where: { shopifyGid: WAREHOUSE }, data });

      await setLocation(change);
      expect((await purchasingError(deliver())).message).toBe(
        `${reason} change where this order is delivered.`,
      );

      await setLocation({ ...LIVE_IN_SHOPIFY, isActive: true });
      await deliver();
      await setLocation(change);
      expect((await purchasingError(deliver())).message).toBe(
        `${reason} close this order and order what is still expected to another location.`,
      );
      const { version } = await loadPurchaseOrder(dbA, po.id);
      await transitionPurchaseOrder(dbA, BUYER, po.id, version, "close");
      expect((await received(po.id)).status).toBe("CLOSED");
    });
  });

  describe("when Shopify does not confirm", () => {
    it("records nothing while receiving is switched off", async () => {
      const po = await orderedPo();

      const result = await receive(
        po.id,
        [{ lineItemId: po.lineId(BLUE), acceptedQty: 4 }],
        {},
        switchedOff(),
      );

      expect(result).toEqual({ complete: false, message: RECEIVING_OFF_MESSAGE, receipt: null });
      expect(await receiptRows()).toBe(0);
      expect(await ledgerRows()).toBe(0);
      expect(shopify.requests).toHaveLength(0);
      expect(await received(po.id)).toMatchObject({ status: "ORDERED", byVariant: { [BLUE]: 0 } });
    });

    it("keeps a delivery pending when the answer is lost, then counts it exactly once", async () => {
      const po = await orderedPo();
      const line = po.lineId(BLUE);
      shopify.loseNextResponse();

      const result = await receive(po.id, [{ lineItemId: line, acceptedQty: 10 }]);

      expect(result.complete).toBe(false);
      expect(result.receipt!.status).toBe("PENDING");
      expect(result.message).toMatch(/Shopify has not confirmed the stock change yet/);
      expect(await received(po.id)).toMatchObject({ status: "ORDERED", byVariant: { [BLUE]: 0 } });
      expect((await getReceivingWorksheet(dbA, po.id)).lines[0]).toMatchObject({
        pendingQty: 10,
        openQty: 0,
      });

      // The unconfirmed units are held: they cannot be received again, and the
      // order cannot be cancelled, closed or shrunk underneath them.
      const again = await purchasingError(receive(po.id, [{ lineItemId: line, acceptedQty: 1 }]));
      expect(again.fieldErrors[`line:${line}`]).toMatch(/^Nothing more is expected/);
      expect(
        (await purchasingError(transitionPurchaseOrder(dbA, BUYER, po.id, 1, "cancel"))).message,
      ).toBe(RECEIPT_IN_FLIGHT_MESSAGE);
      expect(
        (await purchasingError(setLineCancelledQuantity(dbA, BUYER, po.id, 1, line, 3))).message,
      ).toBe(RECEIPT_IN_FLIGHT_MESSAGE);
      expect(
        (
          await purchasingError(
            updatePurchaseOrderLine(dbA, BUYER, po.id, 1, line, {
              quantity: 5,
              unitCost: null,
              discountPercent: null,
              taxRatePercent: null,
              note: null,
            }),
          )
        ).message,
      ).toBe(RECEIPT_IN_FLIGHT_MESSAGE);

      const resumed = await resumePurchaseOrderReceipt(dbA, null, result.receipt!.id, enabled());

      expect(resumed.complete).toBe(true);
      expect(resumed.receipt!.status).toBe("POSTED");
      expect(shopify.keys()).toHaveLength(2);
      expect(new Set(shopify.keys()).size).toBe(1);
      expect(stock(BLUE_ITEM)).toBe(14);
      expect(await received(po.id)).toMatchObject({ status: "PARTIAL", byVariant: { [BLUE]: 10 } });

      const onceMore = await resumePurchaseOrderReceipt(dbA, null, result.receipt!.id, enabled());
      expect(onceMore.complete).toBe(true);
      expect(shopify.requests).toHaveLength(2);
      expect((await received(po.id)).byVariant[BLUE]).toBe(10);
    });

    it("holds a pending delivery while receiving is switched off and posts it once it is back on", async () => {
      const po = await orderedPo();
      await receive(po.id, [{ lineItemId: po.lineId(BLUE), acceptedQty: 1 }]);
      shopify.loseNextResponse();
      const pending = await receive(po.id, [{ lineItemId: po.lineId(RED), acceptedQty: 6 }]);

      const held = await resumePurchaseOrderReceipt(dbA, null, pending.receipt!.id, switchedOff());

      expect(held.complete).toBe(false);
      expect(held.receipt!.status).toBe("PENDING");
      expect(held.message).toMatch(/receiving is turned off for this store/);
      expect(shopify.requests).toHaveLength(2);
      expect((await received(po.id)).byVariant[RED]).toBe(0);
      expect(
        (await purchasingError(transitionPurchaseOrder(dbA, BUYER, po.id, 1, "close"))).message,
      ).toBe(RECEIPT_IN_FLIGHT_MESSAGE);

      const posted = await resumePurchaseOrderReceipt(dbA, null, pending.receipt!.id, enabled());
      expect(posted.complete).toBe(true);
      expect(stock(RED_ITEM)).toBe(6);
      expect((await received(po.id)).byVariant[RED]).toBe(6);
    });

    it("counts only the lines Shopify accepted and leaves the rest to be received again", async () => {
      const po = await orderedPo();
      refuseNextChangeAt(1);

      const result = await receive(po.id, [
        { lineItemId: po.lineId(BLUE), acceptedQty: 10 },
        { lineItemId: po.lineId(RED), acceptedQty: 6 },
      ]);

      expect(result.complete).toBe(false);
      expect(result.receipt!.status).toBe("PARTIALLY_POSTED");
      expect(result.message).toBe(
        "Receipt 1: 10 units received. Shopify refused the other lines, so they are not counted as received. The item is not stocked at the location.",
      );
      expect(result.receipt!.lines).toMatchObject([
        { shopifyVariantId: BLUE, postedQty: 10, errorMessage: null },
        {
          shopifyVariantId: RED,
          postedQty: 0,
          errorMessage: "The item is not stocked at the location.",
        },
      ]);
      expect(stock(BLUE_ITEM)).toBe(14);
      expect(stock(RED_ITEM)).toBe(0);
      expect(await received(po.id)).toMatchObject({
        status: "PARTIAL",
        byVariant: { [BLUE]: 10, [RED]: 0 },
      });

      const retry = await receive(po.id, [{ lineItemId: po.lineId(RED), acceptedQty: 6 }]);
      expect(retry.receipt).toMatchObject({ receiptNumber: 2, status: "POSTED" });
      expect((await received(po.id)).status).toBe("RECEIVED");
    });

    it("counts nothing when Shopify refuses the whole delivery", async () => {
      const po = await orderedPo();
      shopify.next(() => ({
        kind: "rejected",
        errors: [
          {
            code: "INVALID_LOCATION",
            message: "The location could not be found.",
            changeIndex: null,
          },
        ],
      }));

      const result = await receive(po.id, [{ lineItemId: po.lineId(BLUE), acceptedQty: 10 }]);

      expect(result.complete).toBe(false);
      expect(result.receipt!.status).toBe("FAILED");
      expect(result.message).toBe(
        "Receipt 1: nothing was received and no stock changed. The location could not be found.",
      );
      expect(stock(BLUE_ITEM)).toBe(4);
      expect(await received(po.id)).toMatchObject({ status: "ORDERED", byVariant: { [BLUE]: 0 } });
      const [event] = await listPurchasingEvents(dbA, {
        subjectType: "PURCHASE_ORDER",
        subjectId: po.id,
      });
      expect(event.action).toBe("purchase_order.receipt_failed");

      // A failed receipt holds nothing back.
      expect((await getReceivingWorksheet(dbA, po.id)).lines[0].openQty).toBe(10);
      await transitionPurchaseOrder(dbA, BUYER, po.id, 1, "cancel");
    });
  });

  describe("reversing a receipt", () => {
    it("takes the stock back out and reopens the order", async () => {
      const po = await orderedPo();
      const first = await receive(po.id, [
        { lineItemId: po.lineId(BLUE), acceptedQty: 10 },
        { lineItemId: po.lineId(RED), acceptedQty: 6 },
      ]);
      expect((await received(po.id)).status).toBe("RECEIVED");
      expect(await prisma.leadTimeSnapshot.count()).toBe(1);

      const reversed = await reversePurchaseOrderReceipt(
        dbA,
        null,
        RECEIVER,
        { receiptId: first.receipt!.id, note: "Wrong pallet" },
        enabled(),
      );

      expect(reversed.complete).toBe(true);
      expect(reversed.message).toBe("Receipt 1 was reversed and 16 units taken back out of stock.");
      expect(reversed.receipt!.status).toBe("REVERSED");
      expect(reversed.receipt!.lines.map((line) => line.reversedQty)).toEqual([10, 6]);
      expect(stock(BLUE_ITEM)).toBe(4);
      expect(stock(RED_ITEM)).toBe(0);
      expect(await received(po.id)).toMatchObject({
        status: "ORDERED",
        fullyReceivedAt: null,
        byVariant: { [BLUE]: 0, [RED]: 0 },
      });
      expect(await prisma.leadTimeSnapshot.count()).toBe(0);
      expect((await getIncomingQuantities(dbA)).get(BLUE)).toBe(10);

      const operations = await prisma.inventoryOperation.findMany({ orderBy: { createdAt: "asc" } });
      expect(operations.map((operation) => operation.kind)).toEqual(["RECEIPT", "REVERSAL"]);
      expect(operations[1].reversesOperationId).toBe(operations[0].id);

      const [event] = await listPurchasingEvents(dbA, {
        subjectType: "PURCHASE_ORDER",
        subjectId: po.id,
      });
      expect(event).toMatchObject({
        action: "purchase_order.receipt_reversed",
        details: { reversedUnits: 16, fromStatus: "RECEIVED", toStatus: "ORDERED" },
      });

      const again = await reversePurchaseOrderReceipt(
        dbA,
        null,
        RECEIVER,
        { receiptId: first.receipt!.id },
        enabled(),
      );
      expect(again.complete).toBe(true);
      expect(shopify.requests).toHaveLength(2);
      expect(stock(BLUE_ITEM)).toBe(4);

      // The units are expected again and can be received on a new receipt.
      const redo = await receive(po.id, [{ lineItemId: po.lineId(BLUE), acceptedQty: 10 }]);
      expect(redo.receipt).toMatchObject({ receiptNumber: 2, status: "POSTED" });
    });

    it("keeps the other deliveries when one of several is reversed", async () => {
      const po = await orderedPo();
      const first = await receive(po.id, [{ lineItemId: po.lineId(BLUE), acceptedQty: 4 }]);
      await receive(po.id, [
        { lineItemId: po.lineId(BLUE), acceptedQty: 6 },
        { lineItemId: po.lineId(RED), acceptedQty: 6 },
      ]);

      await reversePurchaseOrderReceipt(dbA, null, RECEIVER, { receiptId: first.receipt!.id }, enabled());

      expect(await received(po.id)).toMatchObject({
        status: "PARTIAL",
        byVariant: { [BLUE]: 6, [RED]: 6 },
      });
      expect(stock(BLUE_ITEM)).toBe(10);
    });

    it("stays unfinished when the answer is lost, then reverses exactly once", async () => {
      const po = await orderedPo();
      const first = await receive(po.id, [{ lineItemId: po.lineId(BLUE), acceptedQty: 10 }]);
      shopify.loseNextResponse();

      const unfinished = await reversePurchaseOrderReceipt(
        dbA,
        null,
        RECEIVER,
        { receiptId: first.receipt!.id },
        enabled(),
      );

      expect(unfinished.complete).toBe(false);
      expect(unfinished.receipt!.status).toBe("REVERSING");
      expect((await received(po.id)).byVariant[BLUE]).toBe(10);

      const finished = await resumePurchaseOrderReceipt(dbA, null, first.receipt!.id, enabled());
      expect(finished.complete).toBe(true);
      expect(finished.receipt!.status).toBe("REVERSED");
      expect(stock(BLUE_ITEM)).toBe(4);
      expect((await received(po.id)).byVariant[BLUE]).toBe(0);
    });

    it("keeps counting the lines Shopify would not take back", async () => {
      const po = await orderedPo();
      const first = await receive(po.id, [
        { lineItemId: po.lineId(BLUE), acceptedQty: 10 },
        { lineItemId: po.lineId(RED), acceptedQty: 6 },
      ]);
      refuseNextChangeAt(0);

      const result = await reversePurchaseOrderReceipt(
        dbA,
        null,
        RECEIVER,
        { receiptId: first.receipt!.id },
        enabled(),
      );

      expect(result.complete).toBe(false);
      expect(result.receipt!.status).toBe("PARTIALLY_REVERSED");
      expect(await received(po.id)).toMatchObject({
        status: "PARTIAL",
        byVariant: { [BLUE]: 10, [RED]: 0 },
      });
      expect(stock(BLUE_ITEM)).toBe(14);
      expect(stock(RED_ITEM)).toBe(0);
    });

    it("refuses while switched off, on a closed order, and for receipts with nothing to reverse", async () => {
      const po = await orderedPo();
      const posted = await receive(po.id, [{ lineItemId: po.lineId(BLUE), acceptedQty: 4 }]);

      const off = await reversePurchaseOrderReceipt(
        dbA,
        null,
        RECEIVER,
        { receiptId: posted.receipt!.id },
        switchedOff(),
      );
      expect(off.complete).toBe(false);
      expect(off.receipt!.status).toBe("POSTED");
      expect(off.message).toMatch(/was not reversed and no stock changed/);

      shopify.loseNextResponse();
      const pending = await receive(po.id, [{ lineItemId: po.lineId(RED), acceptedQty: 1 }]);
      expect(
        (
          await purchasingError(
            reversePurchaseOrderReceipt(dbA, null, RECEIVER, { receiptId: pending.receipt!.id }, enabled()),
          )
        ).message,
      ).toMatch(/still waiting for Shopify/);
      await resumePurchaseOrderReceipt(dbA, null, pending.receipt!.id, enabled());

      await transitionPurchaseOrder(dbA, BUYER, po.id, 1, "close");
      const closed = await purchasingError(
        reversePurchaseOrderReceipt(dbA, null, RECEIVER, { receiptId: posted.receipt!.id }, enabled()),
      );
      expect(closed.message).toBe("Receipts on a closed purchase order cannot be reversed.");
      expect(stock(BLUE_ITEM)).toBe(8);
      expect((await received(po.id)).byVariant[BLUE]).toBe(4);
    });
  });

  describe("an item Shopify does not stock at the destination", () => {
    /** Inventory items Shopify does not stock at the warehouse. */
    let notStocked: Set<number>;
    let liveReads: Array<{ locationId: string; items: string[] }>;

    const checked = (extra: Partial<ReceivingOptions> = {}): ReceivingOptions => ({
      ...enabled(),
      readAvailable: async (locationId, inventoryItemIds) => {
        liveReads.push({ locationId, items: [...inventoryItemIds].sort() });
        return new Map(
          inventoryItemIds.map((id) => {
            const itemNumber = Number(id.split("/").pop());
            return [id, notStocked.has(itemNumber) ? null : stock(itemNumber)];
          }),
        );
      },
      ...extra,
    });

    beforeEach(() => {
      notStocked = new Set();
      liveReads = [];
    });

    it("receives as before when Shopify stocks every item there", async () => {
      const po = await orderedPo();

      const result = await receive(
        po.id,
        [
          { lineItemId: po.lineId(BLUE), acceptedQty: 10 },
          { lineItemId: po.lineId(RED), acceptedQty: 6 },
        ],
        {},
        checked(),
      );

      expect(result.complete).toBe(true);
      expect(stock(BLUE_ITEM)).toBe(14);
      expect(stock(RED_ITEM)).toBe(6);
      expect(liveReads).toEqual([
        { locationId: WAREHOUSE, items: [item(BLUE_ITEM), item(RED_ITEM)] },
      ]);
    });

    it("refuses the whole delivery before anything is recorded or sent, and takes the same form once the item is stocked", async () => {
      const po = await orderedPo();
      const lines = [
        { lineItemId: po.lineId(BLUE), acceptedQty: 10 },
        { lineItemId: po.lineId(RED), acceptedQty: 6 },
      ];
      notStocked.add(RED_ITEM);

      const error = await purchasingError(
        receive(po.id, lines, { key: "receiving-unstocked-0001" }, checked()),
      );

      expect(error.code).toBe("invalid_input");
      expect(error.message).toBe(
        "Some items are not stocked at Warehouse in Shopify. Nothing was received. Stock them at that location in Shopify, or clear their counts to receive the rest.",
      );
      expect(error.fieldErrors).toEqual({
        [`line:${po.lineId(RED)}`]:
          "Shopify does not stock this item at Warehouse, so the units would not become available there. Stock it at that location in Shopify, or clear its count if the product was deleted.",
      });
      expect(await receiptRows()).toBe(0);
      expect(await ledgerRows()).toBe(0);
      expect(shopify.requests).toHaveLength(0);
      expect(stock(BLUE_ITEM)).toBe(4);
      expect(await received(po.id)).toMatchObject({
        status: "ORDERED",
        byVariant: { [BLUE]: 0, [RED]: 0 },
      });

      notStocked.clear();
      const result = await receive(po.id, lines, { key: "receiving-unstocked-0001" }, checked());

      expect(result.complete).toBe(true);
      expect(stock(BLUE_ITEM)).toBe(14);
      expect(stock(RED_ITEM)).toBe(6);
      expect((await received(po.id)).status).toBe("RECEIVED");
    });

    it("lets a delivery through when the item that is not stocked was only rejected", async () => {
      const po = await orderedPo();
      notStocked.add(RED_ITEM);

      const result = await receive(
        po.id,
        [
          { lineItemId: po.lineId(BLUE), acceptedQty: 10 },
          { lineItemId: po.lineId(RED), acceptedQty: 0, rejectedQty: 6 },
        ],
        {},
        checked(),
      );

      expect(result.complete).toBe(true);
      expect(stock(BLUE_ITEM)).toBe(14);
      expect(liveReads).toEqual([{ locationId: WAREHOUSE, items: [item(BLUE_ITEM)] }]);
      expect((await received(po.id)).byVariant).toEqual({ [BLUE]: 10, [RED]: 0 });
    });

    it("receives nothing when Shopify's stock cannot be read", async () => {
      const po = await orderedPo();

      const error = await purchasingError(
        receive(
          po.id,
          [{ lineItemId: po.lineId(BLUE), acceptedQty: 10 }],
          {},
          checked({
            readAvailable: async () => {
              throw new Error("socket hang up");
            },
          }),
        ),
      );

      expect(error.code).toBe("invalid_state");
      expect(error.message).toBe(
        "Shopify's stock at Warehouse could not be read, so nothing was received. Try again in a moment.",
      );
      expect(await receiptRows()).toBe(0);
      expect(await ledgerRows()).toBe(0);
      expect(shopify.requests).toHaveLength(0);
    });

    it("answers a delivery that is already recorded from the record, without reading Shopify again", async () => {
      const po = await orderedPo();
      const lines = [{ lineItemId: po.lineId(BLUE), acceptedQty: 4 }];
      const first = await receive(po.id, lines, { key: "receiving-unstocked-0002" }, checked());
      expect(liveReads).toHaveLength(1);
      notStocked.add(BLUE_ITEM);

      const again = await receive(po.id, lines, { key: "receiving-unstocked-0002" }, checked());

      expect(again.receipt!.id).toBe(first.receipt!.id);
      expect(again.complete).toBe(true);
      expect(liveReads).toHaveLength(1);
      expect(await receiptRows()).toBe(1);
      expect(stock(BLUE_ITEM)).toBe(8);
    });

    it("leaves an order or a location that cannot be received to its own message, and reads nothing while receiving is switched off", async () => {
      notStocked.add(BLUE_ITEM);
      const po = await orderedPo();
      const lines = [{ lineItemId: po.lineId(BLUE), acceptedQty: 1 }];

      const off = await receive(po.id, lines, {}, { ...checked(), isCapabilityEnabled: () => false });
      expect(off.complete).toBe(false);
      expect(off.receipt).toBeNull();

      await prisma.shopifyLocationFact.updateMany({
        where: { shopifyGid: WAREHOUSE },
        data: { isActive: false },
      });
      const closed = await purchasingError(receive(po.id, lines, {}, checked()));
      expect(closed.message).toMatch(/^Warehouse is deactivated in Shopify/);
      await prisma.shopifyLocationFact.updateMany({
        where: { shopifyGid: WAREHOUSE },
        data: { isActive: true },
      });

      await transitionPurchaseOrder(dbA, BUYER, po.id, 1, "cancel");
      const denied = await purchasingError(receive(po.id, lines, {}, checked()));
      expect(denied.message).toBe("A cancelled purchase order cannot be received.");

      expect(liveReads).toEqual([]);
      expect(await receiptRows()).toBe(0);
    });

    it("still reverses a receipt after Shopify stopped stocking the item there", async () => {
      const po = await orderedPo();
      const posted = await receive(
        po.id,
        [{ lineItemId: po.lineId(BLUE), acceptedQty: 10 }],
        {},
        checked(),
      );
      notStocked.add(BLUE_ITEM);

      const reversed = await reversePurchaseOrderReceipt(
        dbA,
        null,
        RECEIVER,
        { receiptId: posted.receipt!.id },
        checked(),
      );

      expect(reversed.complete).toBe(true);
      expect(stock(BLUE_ITEM)).toBe(4);
      expect(liveReads).toHaveLength(1);
    });
  });

  describe("tenant isolation and constraints", () => {
    it("hides one shop's purchase orders and receipts from another", async () => {
      const po = await orderedPo();
      const line = po.lineId(BLUE);
      const posted = await receive(po.id, [{ lineItemId: line, acceptedQty: 4 }]);
      const lines = [{ lineItemId: line, acceptedQty: 1 }];
      const asShopB = (purchaseOrderId: string) =>
        postPurchaseOrderReceipt(
          dbB,
          null,
          RECEIVER,
          { purchaseOrderId, idempotencyKey: nextKey(), lines },
          enabled(),
        );

      expect((await purchasingError(asShopB(po.id))).code).toBe("not_found");
      // One at a time: a rejection created before it is awaited is unhandled.
      for (const attempt of [
        () => resumePurchaseOrderReceipt(dbB, null, posted.receipt!.id, enabled()),
        () =>
          reversePurchaseOrderReceipt(dbB, null, RECEIVER, { receiptId: posted.receipt!.id }, enabled()),
        () => getReceivingWorksheet(dbB, po.id),
      ]) {
        expect((await purchasingError(attempt())).code).toBe("not_found");
      }
      expect(await listPurchaseOrderReceipts(dbB, po.id)).toEqual([]);
      expect(await dbB.purchaseOrderReceipt.count({})).toBe(0);
      expect(await dbB.purchaseOrderReceiptLine.count({})).toBe(0);

      // Shop B's own order cannot be received with shop A's line.
      const supplierB = await createSupplier(dbB, BUYER, supplierProfile("Shop B Supply"));
      const poB = await createPurchaseOrderDraft(
        dbB,
        BUYER,
        {
          supplierId: supplierB.id,
          locationGid: SHOP_B_LOCATION,
          lines: [{ variantGid: SHOP_B_VARIANT, quantity: 3, unitCost: new Prisma.Decimal("1") }],
        },
        { today: TODAY },
      );
      await transitionPurchaseOrder(dbB, BUYER, poB.id, 1, "markOrdered", { today: TODAY });
      expect((await purchasingError(asShopB(poB.id))).code).toBe("invalid_input");
      expect(await dbB.purchaseOrderReceipt.count({})).toBe(0);

      expect(stock(BLUE_ITEM)).toBe(8);
      expect((await received(po.id)).byVariant[BLUE]).toBe(4);
      expect((await listPurchaseOrderReceipts(dbA, po.id)).map((receipt) => receipt.status)).toEqual([
        "POSTED",
      ]);
    });

    it("cannot store a receipt line that posts more than it accepted", async () => {
      const po = await orderedPo();
      const posted = await receive(po.id, [{ lineItemId: po.lineId(BLUE), acceptedQty: 4 }]);
      const lineId = posted.receipt!.lines[0].id;

      await expect(
        prisma.purchaseOrderReceiptLine.update({ where: { id: lineId }, data: { postedQty: 5 } }),
      ).rejects.toThrow(/PurchaseOrderReceiptLine_postedQty_check/);
      await expect(
        prisma.purchaseOrderReceiptLine.update({ where: { id: lineId }, data: { reversedQty: 5 } }),
      ).rejects.toThrow(/PurchaseOrderReceiptLine_reversedQty_check/);
      await expect(
        prisma.purchaseOrder.delete({ where: { id: po.id } }),
      ).rejects.toThrow();
    });
  });

  describe("average cost, Stocky's way", () => {
    let shopAId: string;

    beforeAll(async () => {
      shopAId = dbA.authority.shopId;
    });

    beforeEach(async () => {
      await prisma.shop.update({ where: { id: shopAId }, data: { currencyCode: "USD" } });
      await prisma.shopifyInventoryLevelFact.deleteMany({ where: { shopId: shopAId } });
      await prisma.shopifyInventoryItemFact.updateMany({
        where: { shopId: shopAId },
        data: { unitCostAccess: "NULL", unitCostAmount: null, unitCostCurrencyCode: null },
      });
    });

    afterAll(async () => {
      await prisma.shop.update({ where: { id: shopAId }, data: { currencyCode: null } });
      await prisma.shopifyInventoryLevelFact.deleteMany({ where: { shopId: shopAId } });
      await prisma.shopifyLocationFact.deleteMany({
        where: { shopId: shopAId, shopifyGid: "gid://shopify/Location/402" },
      });
    });

    /** Blue's Shopify cost per item, the starting average before any receipt. */
    const setShopifyCost = (amount: string) =>
      prisma.shopifyInventoryItemFact.updateMany({
        where: { shopId: shopAId, shopifyGid: `gid://shopify/InventoryItem/${BLUE_ITEM}` },
        data: { unitCostAccess: "PRESENT", unitCostAmount: amount, unitCostCurrencyCode: "USD" },
      });

    /** Blue units another location holds, as the stored facts know them. */
    async function stockElsewhere(available: number) {
      await prisma.shopifyLocationFact.createMany({
        data: [{ ...completeLocationData({ id: "402", shopId: shopAId }), name: "Back room" }],
        skipDuplicates: true,
      });
      await prisma.shopifyInventoryLevelFact.create({
        data: completeInventoryLevelData({
          id: "blue-elsewhere",
          shopId: shopAId,
          itemId: String(BLUE_ITEM),
          locationId: "402",
          available,
        }),
      });
    }

    async function orderedAt(unitCost: string, quantity = 15, supplierName = "Cost Supply") {
      const supplier = await createSupplier(dbA, BUYER, supplierProfile(supplierName));
      const created = await createPurchaseOrderDraft(
        dbA,
        BUYER,
        {
          supplierId: supplier.id,
          locationGid: WAREHOUSE,
          lines: [{ variantGid: BLUE, quantity, unitCost: new Prisma.Decimal(unitCost) }],
        },
        { today: TODAY },
      );
      await transitionPurchaseOrder(dbA, BUYER, created.id, 1, "markOrdered", { today: TODAY });
      const po = await loadPurchaseOrder(dbA, created.id);
      return { id: po.id, lineId: po.lineItems[0].id };
    }

    const events = () =>
      prisma.averageCostEvent.findMany({ orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
    const average = async () =>
      (await prisma.variantAverageCost.findFirst({ where: { variantGid: BLUE } }))
        ?.averageCost?.toString() ?? null;

    it("weighs a delivery with the stock across all locations (30 at 10, receive 15 at 8)", async () => {
      await setShopifyCost("10");
      await stockElsewhere(26); // 26 elsewhere + 4 in the warehouse = 30
      const po = await orderedAt("8");

      const result = await receive(po.id, [{ lineItemId: po.lineId, acceptedQty: 15 }]);

      expect(result.complete).toBe(true);
      const [opening, receipt] = await events();
      expect(opening).toMatchObject({
        kind: "OPENING",
        rule: "OPENING",
        quantity: 0,
        source: "shopify_cost",
        stockBefore: null,
      });
      expect(opening.averageAfter!.toString()).toBe("10");
      expect(receipt).toMatchObject({
        kind: "RECEIPT",
        rule: "WEIGHTED",
        variantGid: BLUE,
        quantity: 15,
        stockBefore: 30,
        currencyCode: "USD",
        purchaseOrderId: po.id,
        receiptId: result.receipt!.id,
        receiptLineId: result.receipt!.lines[0].id,
        actorType: "STAFF",
        actorId: "42",
      });
      expect(receipt.unitCost.toString()).toBe("8");
      expect(receipt.averageBefore!.toString()).toBe("10");
      expect(receipt.averageAfter!.toString()).toBe("9.333333");
      expect(await average()).toBe("9.333333");

      const [event] = await listPurchasingEvents(dbA, {
        subjectType: "PURCHASE_ORDER",
        subjectId: po.id,
      });
      expect(event.details).toMatchObject({ averageCostLines: 1, averageCostSkippedLines: 0 });

      const list = await listAverageCosts(dbA, 1);
      expect(list).toMatchObject({ page: 1, pages: 1, total: 1 });
      expect(list.rows).toMatchObject([
        { variantGid: BLUE, name: "Widget - Blue", averageCost: "9.333333", currencyCode: "USD" },
      ]);
      const history = await getAverageCostHistory(dbA, BLUE, 1);
      expect(history!.rows.map((row) => [row.kind, row.averageAfter])).toEqual([
        ["RECEIPT", "9.333333"],
        ["OPENING", "10"],
      ]);
      expect(await getAverageCostHistory(dbB, BLUE, 1)).toBeNull();
      expect((await listAverageCosts(dbB, 1)).rows).toEqual([]);
    });

    describe("when Shopify answers without the quantity after the change", () => {
      /** Shopify applies the next change but leaves quantityAfterChange out, as it does for relative changes. */
      function answerWithoutQuantityAfter() {
        shopify.next((request) => {
          const outcome = shopify.apply(request);
          return outcome.kind === "applied"
            ? {
                ...outcome,
                changes: outcome.changes.map((change) => ({ ...change, quantityAfterChange: null })),
              }
            : outcome;
        });
      }
      const gidNumber = (gid: string) => Number(gid.split("/").pop());
      const liveRead: ReadAvailableQuantities = async (locationGid, itemGids) =>
        new Map(itemGids.map((gid) => [gid, shopify.level(gidNumber(gid), gidNumber(locationGid))]));

      /** The warehouse's stored fact, last synced before either delivery: 4 Blue. */
      async function staleWarehouseFact() {
        await prisma.shopifyInventoryLevelFact.create({
          data: completeInventoryLevelData({
            id: "blue-warehouse",
            shopId: shopAId,
            itemId: String(BLUE_ITEM),
            locationId: String(WAREHOUSE_NUMBER),
            available: 4,
          }),
        });
      }

      it("weighs a second receipt in a row with the stock the first one left, read live", async () => {
        await setShopifyCost("10");
        await stockElsewhere(26);
        await staleWarehouseFact();
        const po = await orderedAt("8", 30);
        const options = { ...enabled(), readAvailable: liveRead };

        answerWithoutQuantityAfter();
        await receive(po.id, [{ lineItemId: po.lineId, acceptedQty: 15 }], {}, options);
        answerWithoutQuantityAfter();
        await receive(po.id, [{ lineItemId: po.lineId, acceptedQty: 15 }], {}, options);

        const receipts = (await events()).filter((event) => event.kind === "RECEIPT");
        expect(receipts.map((event) => [event.stockBefore, event.averageAfter!.toString()])).toEqual([
          [30, "9.333333"],
          [45, "9"],
        ]);
        expect(stock(BLUE_ITEM)).toBe(34);
      });

      it("takes a reversal back out of the stock read live", async () => {
        await setShopifyCost("10");
        await stockElsewhere(26);
        await staleWarehouseFact();
        const po = await orderedAt("8");
        const options = { ...enabled(), readAvailable: liveRead };
        answerWithoutQuantityAfter();
        const posted = await receive(po.id, [{ lineItemId: po.lineId, acceptedQty: 15 }], {}, options);

        answerWithoutQuantityAfter();
        await reversePurchaseOrderReceipt(dbA, null, RECEIVER, { receiptId: posted.receipt!.id }, options);

        expect((await events()).at(-1)).toMatchObject({ kind: "RECEIPT_REVERSAL", stockBefore: 45 });
        expect(await average()).toBe("10");
      });

      it("still settles the receipt from the stored facts when the live read fails", async () => {
        await setShopifyCost("10");
        await stockElsewhere(26);
        await staleWarehouseFact();
        const po = await orderedAt("8");
        // The first read is the stocked check before the delivery, which must
        // answer. The read after the delivery is the one that fails.
        let reads = 0;
        const failing: ReadAvailableQuantities = async (locationGid, itemGids) => {
          if (reads++ === 0) return liveRead(locationGid, itemGids);
          throw new Error("Throttled");
        };
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

        answerWithoutQuantityAfter();
        const result = await receive(
          po.id,
          [{ lineItemId: po.lineId, acceptedQty: 15 }],
          {},
          { ...enabled(), readAvailable: failing },
        );

        warn.mockRestore();
        expect(result.complete).toBe(true);
        expect((await events()).at(-1)).toMatchObject({ kind: "RECEIPT", stockBefore: 30 });
      });
    });

    it("takes a reversed delivery back out at the cost it arrived at", async () => {
      await setShopifyCost("10");
      await stockElsewhere(26);
      const po = await orderedAt("8");
      const posted = await receive(po.id, [{ lineItemId: po.lineId, acceptedQty: 15 }]);
      // A charge added afterwards does not change what the reversed units cost.
      await prisma.purchaseOrderCharge.create({
        data: { shopId: shopAId, purchaseOrderId: po.id, kind: "SHIPPING", amount: "30" },
      });

      const reversed = await reversePurchaseOrderReceipt(
        dbA,
        null,
        RECEIVER,
        { receiptId: posted.receipt!.id },
        enabled(),
      );

      expect(reversed.complete).toBe(true);
      const reversal = (await events()).at(-1)!;
      // Nothing moved the average since, so the one from before it is put back.
      expect(reversal).toMatchObject({
        kind: "RECEIPT_REVERSAL",
        rule: "RESTORED",
        quantity: -15,
        stockBefore: 45,
        receiptLineId: posted.receipt!.lines[0].id,
      });
      expect(reversal.unitCost.toString()).toBe("8");
      expect(await average()).toBe("10");
    });

    it("undoes a delivery received by mistake, even one that set the first average (R255-3)", async () => {
      // Stock 4, no average and no Shopify cost; 5 typed in at 80 instead of 8.
      const wrong = await orderedAt("80", 5);
      const posted = await receive(wrong.id, [{ lineItemId: wrong.lineId, acceptedQty: 5 }]);
      expect((await events()).at(-1)).toMatchObject({ rule: "FIRST_COST" });
      expect(await average()).toBe("80");

      await reversePurchaseOrderReceipt(dbA, null, RECEIVER, { receiptId: posted.receipt!.id }, enabled());

      const reversal = (await events()).at(-1)!;
      expect(reversal).toMatchObject({ kind: "RECEIPT_REVERSAL", rule: "RESTORED", averageAfter: null });
      expect(reversal.averageBefore!.toString()).toBe("80");
      expect(await average()).toBeNull();
      expect(
        await prisma.variantAverageCost.findFirst({ where: { variantGid: BLUE } }),
      ).toMatchObject({ currencyCode: null, lastEventId: null, shopifyCostPending: false });

      const right = await orderedAt("8", 5, "Right Supply");
      await receive(right.id, [{ lineItemId: right.lineId, acceptedQty: 5 }]);
      expect((await events()).at(-1)).toMatchObject({ rule: "FIRST_COST" });
      expect(await average()).toBe("8");
    });

    it("recomputes a reversal when another delivery moved the average after it", async () => {
      const first = await orderedAt("10", 5);
      const posted = await receive(first.id, [{ lineItemId: first.lineId, acceptedQty: 5 }]);
      const second = await orderedAt("4", 5, "Second Supply");
      await receive(second.id, [{ lineItemId: second.lineId, acceptedQty: 5 }]);
      expect(await average()).toBe("7.857143"); // (10 × 9 + 4 × 5) / 14

      await reversePurchaseOrderReceipt(dbA, null, RECEIVER, { receiptId: posted.receipt!.id }, enabled());

      expect((await events()).at(-1)).toMatchObject({ rule: "WEIGHTED", stockBefore: 14 });
      expect(await average()).toBe("6.666667"); // (7.857143 × 14 − 10 × 5) / 9
    });

    it("settles a delivery whose discount is larger than a line's cost, leaving that line out (R255-1)", async () => {
      const po = await orderedAt("0.10", 15);
      await prisma.purchaseOrderCharge.create({
        data: { shopId: shopAId, purchaseOrderId: po.id, kind: "DISCOUNT", amount: "50" },
      });

      const result = await receive(po.id, [{ lineItemId: po.lineId, acceptedQty: 15 }]);

      expect(result.complete).toBe(true);
      expect(result.receipt!.status).toBe("POSTED");
      expect((await received(po.id)).byVariant[BLUE]).toBe(15);
      expect(await events()).toEqual([]);
      expect(await average()).toBeNull();
      const [event] = await listPurchasingEvents(dbA, {
        subjectType: "PURCHASE_ORDER",
        subjectId: po.id,
      });
      expect(event.details).toMatchObject({ averageCostLines: 0, averageCostSkippedLines: 1 });
    });

    it("settles a delivery of the most lines a receipt may carry, each with a starting cost (R255-2)", async () => {
      const COUNT = MAX_RECEIPT_LINES;
      const ids = Array.from({ length: COUNT }, (_, i) => 5000 + i);
      await prisma.shopifyVariantFact.createMany({
        data: ids.map((id) => completeVariantData({ id: String(id), shopId: shopAId, productId: "101" })),
      });
      await prisma.shopifyInventoryItemFact.createMany({
        data: ids.map((id) => ({
          ...completeInventoryItemData({ id: String(id + 10000), shopId: shopAId, variantId: String(id) }),
          unitCostAccess: "PRESENT" as const,
          unitCostAmount: "3",
          unitCostCurrencyCode: "USD",
        })),
      });
      for (const id of ids) shopify.setLevel(id + 10000, 2, WAREHOUSE_NUMBER);
      try {
        const supplier = await createSupplier(dbA, BUYER, supplierProfile("Bulk Supply"));
        const created = await createPurchaseOrderDraft(
          dbA,
          BUYER,
          {
            supplierId: supplier.id,
            locationGid: WAREHOUSE,
            lines: ids.map((id) => ({
              variantGid: `gid://shopify/ProductVariant/${id}`,
              quantity: 2,
              unitCost: new Prisma.Decimal("6"),
            })),
          },
          { today: TODAY },
        );
        await transitionPurchaseOrder(dbA, BUYER, created.id, 1, "markOrdered", { today: TODAY });
        const po = await loadPurchaseOrder(dbA, created.id);

        const result = await receive(
          po.id,
          po.lineItems.map((line) => ({ lineItemId: line.id, acceptedQty: 2 })),
        );

        expect(result.receipt!.status).toBe("POSTED");
        const recorded = await prisma.averageCostEvent.groupBy({
          by: ["kind", "rule"],
          _count: true,
          orderBy: { kind: "asc" },
        });
        expect(recorded).toEqual([
          { kind: "OPENING", rule: "OPENING", _count: COUNT },
          { kind: "RECEIPT", rule: "WEIGHTED", _count: COUNT },
        ]);
        const rows = await prisma.variantAverageCost.findMany({
          where: { variantGid: { in: ids.map((id) => `gid://shopify/ProductVariant/${id}`) } },
        });
        expect(new Set(rows.map((row) => row.averageCost!.toString()))).toEqual(new Set(["4.5"]));
      } finally {
        await prisma.shopifyInventoryItemFact.deleteMany({
          where: { shopId: shopAId, shopifyGid: { in: ids.map((id) => `gid://shopify/InventoryItem/${id + 10000}`) } },
        });
        await prisma.shopifyVariantFact.deleteMany({
          where: { shopId: shopAId, shopifyGid: { in: ids.map((id) => `gid://shopify/ProductVariant/${id}`) } },
        });
      }
    }, 120_000);

    it("sets the average to the delivery's cost when stock was below zero", async () => {
      await setShopifyCost("10");
      shopify.setLevel(BLUE_ITEM, -10, WAREHOUSE_NUMBER);
      const po = await orderedAt("8", 5);

      await receive(po.id, [{ lineItemId: po.lineId, acceptedQty: 5 }]);

      const receipt = (await events()).at(-1)!;
      expect(receipt).toMatchObject({ rule: "NEGATIVE_STOCK_RESET", stockBefore: -10 });
      expect(await average()).toBe("8");
    });

    it("keeps the average when a reversal would leave stock below zero", async () => {
      const po = await orderedAt("8", 5);
      const posted = await receive(po.id, [{ lineItemId: po.lineId, acceptedQty: 5 }]);
      expect((await events()).at(-1)).toMatchObject({ rule: "FIRST_COST", stockBefore: 4 });
      shopify.setLevel(BLUE_ITEM, 2, WAREHOUSE_NUMBER); // 7 were sold meanwhile

      await reversePurchaseOrderReceipt(dbA, null, RECEIVER, { receiptId: posted.receipt!.id }, enabled());

      expect((await events()).at(-1)).toMatchObject({
        kind: "RECEIPT_REVERSAL",
        rule: "KEPT_STOCK_WOULD_BE_NEGATIVE",
        stockBefore: 2,
      });
      expect(await average()).toBe("8");
    });

    it("records nothing while the shop's currency is unknown, and says so on the receipt", async () => {
      await prisma.shop.update({ where: { id: shopAId }, data: { currencyCode: null } });
      const po = await orderedAt("8", 5);

      await receive(po.id, [{ lineItemId: po.lineId, acceptedQty: 5 }]);

      expect(await events()).toEqual([]);
      const [event] = await listPurchasingEvents(dbA, {
        subjectType: "PURCHASE_ORDER",
        subjectId: po.id,
      });
      expect(event.details).toMatchObject({ averageCostLines: 0, averageCostSkippedLines: 1 });
    });

    describe("sending averages to Shopify's cost per item", () => {
      type Call = { id: string; cost: string };
      let calls: Call[];
      let refuse: string | null;
      let failWith: string | null = null;
      const admin = {
        graphql: async (_query: string, options?: { variables?: Record<string, unknown> }) => {
          const variables = options!.variables as { id: string; input: { cost: string } };
          calls.push({ id: variables.id, cost: variables.input.cost });
          return {
            json: async () =>
              failWith
                ? { errors: [{ message: failWith }] }
                : {
                    data: {
                      inventoryItemUpdate: refuse
                        ? { inventoryItem: null, userErrors: [{ field: ["cost"], message: refuse }] }
                        : { inventoryItem: { id: variables.id }, userErrors: [] },
                    },
                  },
          };
        },
      };
      const receiveWithAdmin = (purchaseOrderId: string, lineItemId: string, acceptedQty: number) =>
        postPurchaseOrderReceipt(
          dbA,
          admin,
          RECEIVER,
          { purchaseOrderId, idempotencyKey: nextKey(), lines: [{ lineItemId, acceptedQty }] },
          // This Admin double answers only the cost update, so the stocked
          // check before the delivery reads from the Shopify double.
          { ...enabled(), readAvailable: shopify.readAvailable },
        );
      const row = () => prisma.variantAverageCost.findFirst({ where: { variantGid: BLUE } });

      beforeEach(() => {
        calls = [];
        refuse = null;
        failWith = null;
      });

      afterEach(async () => {
        delete process.env.FEATURE_COST_SYNC;
        await saveCostSyncSetting(dbA, false);
      });

      it("sends nothing while FEATURE_COST_SYNC is off, even with the shop's switch on", async () => {
        await saveCostSyncSetting(dbA, true);
        const po = await orderedAt("8", 5);

        await receiveWithAdmin(po.id, po.lineId, 5);

        expect(calls).toEqual([]);
        expect(await readCostSyncState(dbA)).toEqual({ available: false, enabled: false });
        expect((await row())!.shopifyCostPending).toBe(true);
      });

      it("sends nothing while the shop has not switched it on", async () => {
        process.env.FEATURE_COST_SYNC = "true";
        const po = await orderedAt("8", 5);

        await receiveWithAdmin(po.id, po.lineId, 5);

        expect(calls).toEqual([]);
        expect(await readCostSyncState(dbA)).toEqual({ available: true, enabled: false });
      });

      it("sends the new average, rounded to the cent, when a receipt moves it", async () => {
        process.env.FEATURE_COST_SYNC = "true";
        await saveCostSyncSetting(dbA, true);
        await setShopifyCost("10");
        await stockElsewhere(26);
        const po = await orderedAt("8");

        await receiveWithAdmin(po.id, po.lineId, 15);

        expect(calls).toEqual([{ id: `gid://shopify/InventoryItem/${BLUE_ITEM}`, cost: "9.33" }]);
        const sent = (await row())!;
        expect(sent.shopifyCostPending).toBe(false);
        expect(sent.shopifyCost!.toString()).toBe("9.33");
        expect(sent.shopifyCostSentAt).not.toBeNull();
        expect(sent.shopifyCostError).toBeNull();
      });

      it("keeps a refused send waiting with its reason, and sends it on retry", async () => {
        process.env.FEATURE_COST_SYNC = "true";
        await saveCostSyncSetting(dbA, true);
        const po = await orderedAt("8", 5);
        refuse = "Cost must be positive";

        const result = await receiveWithAdmin(po.id, po.lineId, 5);

        expect(result.complete).toBe(true);
        expect(await row()).toMatchObject({
          shopifyCostPending: true,
          shopifyCostError: expect.stringContaining("Cost must be positive"),
        });
        expect(await costSyncBacklog(dbA)).toEqual({ pending: 1, failing: 1 });

        refuse = null;
        expect(await pushAverageCosts(dbA, admin)).toEqual({ sent: 1, failed: 0, left: 0 });
        expect(await row()).toMatchObject({ shopifyCostPending: false, shopifyCostError: null });
        expect(await costSyncBacklog(dbA)).toEqual({ pending: 0, failing: 0 });
      });

      it("keeps Shopify's own reason when the whole request is refused, and does not claim it was not sent", async () => {
        process.env.FEATURE_COST_SYNC = "true";
        await saveCostSyncSetting(dbA, true);
        const po = await orderedAt("8", 5);
        failWith = "Access denied for inventoryItemUpdate field. Required access: write_inventory";

        const result = await receiveWithAdmin(po.id, po.lineId, 5);

        expect(result.complete).toBe(true);
        const stored = await row();
        expect(stored).toMatchObject({ shopifyCostPending: true });
        expect(stored?.shopifyCostError).toContain("Required access: write_inventory");
        expect(stored?.shopifyCostError).not.toMatch(/could not be reached|not sent/);

        failWith = null;
        expect(await pushAverageCosts(dbA, admin)).toEqual({ sent: 1, failed: 0, left: 0 });
      });

      it("sends again when a receipt moved the average while an older figure was on its way (R255-5)", async () => {
        process.env.FEATURE_COST_SYNC = "true";
        const po = await orderedAt("8", 5);
        await receive(po.id, [{ lineItemId: po.lineId, acceptedQty: 5 }]);
        await saveCostSyncSetting(dbA, true);
        const sending = admin.graphql;
        // While the 8.00 is on its way, another receipt moves the average to 9.
        const racing = {
          graphql: async (query: string, options?: { variables?: Record<string, unknown> }) => {
            await prisma.variantAverageCost.updateMany({
              where: { variantGid: BLUE },
              data: { averageCost: "9", shopifyCostPending: true },
            });
            return sending(query, options);
          },
        };

        expect(await pushAverageCosts(dbA, racing)).toMatchObject({ sent: 1, left: 1 });
        expect(await row()).toMatchObject({ shopifyCostPending: true });
        expect((await row())!.shopifyCost!.toString()).toBe("8");

        expect(await pushAverageCosts(dbA, admin)).toEqual({ sent: 1, failed: 0, left: 0 });
        expect(calls.map((call) => call.cost)).toEqual(["8.00", "9.00"]);
      });

      it("sends whole amounts for a shop whose currency has no cents (R255-9)", async () => {
        process.env.FEATURE_COST_SYNC = "true";
        const po = await orderedAt("8", 5);
        await receive(po.id, [{ lineItemId: po.lineId, acceptedQty: 5 }]);
        await saveCostSyncSetting(dbA, true);
        await prisma.shop.update({ where: { id: shopAId }, data: { currencyCode: "JPY" } });
        await prisma.variantAverageCost.updateMany({
          where: { variantGid: BLUE },
          data: { averageCost: "1250.5", currencyCode: "JPY" },
        });

        expect(await pushAverageCosts(dbA, admin)).toEqual({ sent: 1, failed: 0, left: 0 });
        expect(calls.map((call) => call.cost)).toEqual(["1251"]);
        expect((await row())!.shopifyCost!.toString()).toBe("1251");
      });

      it("does not send another shop's averages", async () => {
        process.env.FEATURE_COST_SYNC = "true";
        await saveCostSyncSetting(dbA, true);
        const po = await orderedAt("8", 5);
        await receive(po.id, [{ lineItemId: po.lineId, acceptedQty: 5 }]);
        await saveCostSyncSetting(dbB, true);

        expect(await pushAverageCosts(dbB, admin)).toEqual({ sent: 0, failed: 0, left: 0 });
        expect(calls).toEqual([]);
        await saveCostSyncSetting(dbB, false);
      });
    });

    it("keeps events unchangeable and out of another shop's reach", async () => {
      const po = await orderedAt("8", 5);
      await receive(po.id, [{ lineItemId: po.lineId, acceptedQty: 5 }]);
      const [event] = await events();

      await expect(
        prisma.averageCostEvent.update({ where: { id: event.id }, data: { quantity: 6 } }),
      ).rejects.toThrow(/average_cost_event_immutable/);
      expect(await dbB.averageCostEvent.count({})).toBe(0);
      expect(await dbB.variantAverageCost.count({})).toBe(0);
      expect(await dbA.averageCostEvent.count({})).toBe(1);
    });
  });
});
