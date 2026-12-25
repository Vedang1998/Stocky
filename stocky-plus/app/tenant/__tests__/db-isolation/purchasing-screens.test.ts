/**
 * The purchase-order pages against PostgreSQL through the tenant database
 * wrapper: what their forms accept and refuse, what another shop can reach,
 * and what the pages show from real loader data.
 */
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { Prisma, type PrismaClient } from "@prisma/client";
import * as reactPdf from "@react-pdf/renderer";
import { createElement, isValidElement } from "react";
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import {
  OrderLines,
  type LineSalesState,
} from "../../../components/purchasing/OrderLines";
import { OrderNotices } from "../../../components/purchasing/OrderPanels";
import { ReceiptsSection } from "../../../components/purchasing/ReceiptsSection";
import { RECEIVING_OFF_MESSAGE } from "../../../lib/po-display";
import {
  formatCalendarDate,
  todayInTimeZone,
} from "../../../lib/purchasing/form-input";
import { STAFF_REQUIRED_MESSAGE } from "../../../services/inventory-writes/actor.server";
import { resolveEntitlements } from "../../../billing/entitlements";
import * as entitlements from "../../../billing/entitlements.server";
import {
  getReceivingWorksheet,
  type ReceivingOptions,
} from "../../../services/purchasing/receiving.server";
import type { InventoryActor } from "../../../services/inventory-writes/types";
import {
  STALE_PAGE_MESSAGE,
  type PurchasingActionResult,
} from "../../../services/purchasing/action-result.server";
import { loadLineSales } from "../../../services/purchasing/line-insights.server";
import type { PurchasingActor } from "../../../services/purchasing/actor.server";
import {
  getApprovalPolicy,
  NEEDS_APPROVAL_MESSAGE,
  RECEIVING_NEEDS_APPROVAL_MESSAGE,
  saveApprovalPolicy,
} from "../../../services/purchasing/approvals.server";
import {
  receiveDelivery,
  runPurchaseOrderIntent,
} from "../../../services/purchasing/purchase-order-actions.server";
import {
  internalHeaderToken,
  loadPurchaseOrder,
  STALE_VERSION_MESSAGE,
} from "../../../services/purchasing/purchase-order-records.server";
import {
  purchaseOrderDocument,
  receivingSheetDocument,
  supplierEmailHref,
} from "../../../services/purchasing/documents.server";
import { invalidInput } from "../../../services/purchasing/errors";
import { importPurchaseOrders } from "../../../services/purchasing/purchase-order-import.server";
import { exportPurchaseOrders } from "../../../services/purchasing/purchase-order-list.server";
import { getPurchaseOrderView } from "../../../services/purchasing/purchase-order-view.server";
import { getPurchasingProgress } from "../../../services/purchasing/progress.server";
import { loadSetupGuide } from "../../../services/setup-guide.server";
import {
  createPurchaseOrderDraft,
  transitionPurchaseOrder,
  updatePurchaseOrderHeader,
  type HeaderInput,
} from "../../../services/purchasing/purchase-orders.server";
import { CHANGED_SINCE_SHOWN_MESSAGE, shownValues } from "../../../lib/shown-values";
import { saveCostSyncSetting } from "../../../lib/replenishment/settings.server";
import { readCostSyncState } from "../../../services/purchasing/average-cost-sync.server";
import { createSupplier } from "../../../services/purchasing/suppliers.server";
import { searchVariants } from "../../../services/purchasing/variants.server";
import { renderRoute, unsafeWirePaths } from "../../../test-utils/render-route";
import { FakeShopify } from "../../../../scripts/tenant-enforcement/tests/fake-shopify-inventory";
import {
  completeInventoryItemData,
  completeInventoryLevelData,
  completeLocationData,
  completeProductData,
  completeVariantData,
} from "../../../../scripts/tenant-enforcement/tests/pr5-f3-test-helpers";
import { issueTenantAuthority } from "../../authority.server";
import { RequestBodyTooLargeError } from "../../errors";
import { createTenantDb, type TenantDb } from "../../tenant-db.server";
import {
  PLAN_REQUIRED_HEADING,
  requireRuntimeUrl,
  resetAndEnforce,
  seedActivePlans,
  seedTwoShops,
  SHOP_A_DOMAIN,
  SHOP_B_DOMAIN,
  withoutPlan,
} from "./helpers";

const { requireAdminTenant, requirePurchasingContext } = vi.hoisted(() => ({
  requireAdminTenant: vi.fn(),
  requirePurchasingContext: vi.fn(),
}));

vi.mock("../../require-admin-tenant.server", () => ({ requireAdminTenant }));
// The allowance for printed documents is counted in Redis and has its own
// tests (app/lib/pdf/paper-rate-limit.test.ts); here every request is allowed.
vi.mock("../../../lib/pdf/paper-rate-limit.server", () => ({
  refusePaperOverLimit: vi.fn(async () => null),
}));
vi.mock("../../../services/purchasing/actor.server", async (original) => ({
  ...(await original<
    typeof import("../../../services/purchasing/actor.server")
  >()),
  requirePurchasingContext,
}));

const BUYER: PurchasingActor = { type: "STAFF", id: "42" };
const RECEIVER: InventoryActor = {
  shopifyUserId: "42",
  displayName: null,
  channel: "ADMIN",
};
const TODAY = "2026-11-10";

const BLUE = "gid://shopify/ProductVariant/201";
const RED = "gid://shopify/ProductVariant/202";
const BLUE_ITEM = 301;
const WAREHOUSE = "gid://shopify/Location/401";
const WAREHOUSE_NUMBER = 401;
const SHOP_B_VARIANT = "gid://shopify/ProductVariant/901";

const supplierProfile = (name: string) => ({
  name,
  accountNumber: null,
  contactName: null,
  contactEmail: "orders@acme.example",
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

/** Shopify answering the shop-profile query the pages ask for dates and currency. */
const admin = {
  graphql: async () =>
    new Response(
      JSON.stringify({
        data: {
          shop: {
            name: "Cellar & Co",
            currencyCode: "USD",
            ianaTimezone: "America/New_York",
          },
        },
      }),
    ),
} as never;

/** Every piece of text a PDF document tree would print, in order. */
function documentText(node: unknown): string[] {
  if (typeof node === "string" || typeof node === "number") return [String(node)];
  if (Array.isArray(node)) return node.flatMap(documentText);
  if (isValidElement(node)) {
    return documentText((node.props as { children?: unknown }).children);
  }
  return [];
}

function formData(fields: Record<string, string>): FormData {
  const form = new FormData();
  for (const [name, value] of Object.entries(fields)) form.set(name, value);
  return form;
}

function failed(result: PurchasingActionResult | Response) {
  if (result instanceof Response || result.ok) {
    throw new Error("Expected the action to be refused");
  }
  return result;
}

function succeeded(result: PurchasingActionResult | Response) {
  if (result instanceof Response || !result.ok) {
    throw new Error(
      `Expected the action to succeed: ${result instanceof Response ? result.status : result.error}`,
    );
  }
  return result;
}

describe("purchase-order pages", () => {
  let prisma: PrismaClient;
  let dbA: TenantDb;
  let dbB: TenantDb;
  let shopAId: string;
  let shopify: FakeShopify;

  const shopA = (actor: PurchasingActor = BUYER) => ({
    admin,
    db: dbA,
    actor,
    inventoryActor: RECEIVER,
  });
  const shopB = () => ({
    admin,
    db: dbB,
    actor: BUYER,
    inventoryActor: RECEIVER,
  });
  const stockOn = (): ReceivingOptions => ({
    sendBatch: shopify.send,
    isCapabilityEnabled: () => true,
    readAvailable: shopify.readAvailable,
  });

  beforeAll(async () => {
    const ctx = await resetAndEnforce();
    prisma = ctx.migrationPrisma;
    await ctx.runtimePrisma.$disconnect();
    const shops = await seedTwoShops(prisma);
    await seedActivePlans(prisma, [shops.shopA, shops.shopB]);
    shopAId = shops.shopA.id;

    await prisma.shopifyProductFact.createMany({
      data: [
        completeProductData({
          id: "101",
          shopId: shops.shopA.id,
          title: "Widget",
        }),
        completeProductData({
          id: "109",
          shopId: shops.shopB.id,
          title: "Widget of shop B",
        }),
      ],
    });
    await prisma.shopifyVariantFact.createMany({
      data: [
        {
          ...completeVariantData({
            id: "201",
            shopId: shops.shopA.id,
            productId: "101",
          }),
          title: "Blue",
          sku: "W-BLUE",
          barcode: "0123456789012",
          priceAmount: "9.990000",
        },
        {
          ...completeVariantData({
            id: "202",
            shopId: shops.shopA.id,
            productId: "101",
          }),
          title: "Red",
          sku: "W-RED",
        },
        {
          ...completeVariantData({
            id: "901",
            shopId: shops.shopB.id,
            productId: "109",
          }),
          sku: "W-BLUE",
        },
      ],
    });
    await prisma.shopifyInventoryItemFact.createMany({
      data: [
        completeInventoryItemData({
          id: "301",
          shopId: shops.shopA.id,
          variantId: "201",
        }),
        completeInventoryItemData({
          id: "302",
          shopId: shops.shopA.id,
          variantId: "202",
        }),
        completeInventoryItemData({
          id: "391",
          shopId: shops.shopB.id,
          variantId: "901",
        }),
      ],
    });
    await prisma.shopifyLocationFact.createMany({
      data: [
        {
          ...completeLocationData({ id: "401", shopId: shops.shopA.id }),
          name: "Warehouse",
        },
        {
          ...completeLocationData({
            id: "411",
            shopId: shops.shopB.id,
            requestGen: 13n,
          }),
          name: "Shop B",
        },
      ],
    });

    requireRuntimeUrl();
    dbA = createTenantDb(
      issueTenantAuthority({
        shopId: shops.shopA.id,
        myshopifyDomain: SHOP_A_DOMAIN,
        source: "verified_admin_request",
      }),
    );
    dbB = createTenantDb(
      issueTenantAuthority({
        shopId: shops.shopB.id,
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
         "Supplier", "ReplenishmentSettings" CASCADE`,
    );
    shopify = new FakeShopify();
    shopify.setLevel(BLUE_ITEM, 4, WAREHOUSE_NUMBER);
    vi.clearAllMocks();
    requireAdminTenant.mockResolvedValue({ admin, db: dbA });
    requirePurchasingContext.mockResolvedValue(shopA());
  });

  afterAll(async () => {
    await prisma?.$disconnect();
  });

  /** A draft for 10 Blue at 2.50, optionally marked as ordered. */
  async function purchaseOrder(options: { ordered?: boolean; supplier?: string } = {}) {
    // Active supplier names are unique in a shop: a second order needs another.
    const supplier = await createSupplier(
      dbA,
      BUYER,
      supplierProfile(options.supplier ?? "Acme Supply"),
    );
    const draft = await createPurchaseOrderDraft(
      dbA,
      BUYER,
      {
        supplierId: supplier.id,
        locationGid: WAREHOUSE,
        lines: [
          {
            variantGid: BLUE,
            quantity: 10,
            unitCost: new Prisma.Decimal("2.50"),
          },
        ],
      },
      { today: TODAY },
    );
    if (options.ordered) {
      await transitionPurchaseOrder(dbA, BUYER, draft.id, 1, "markOrdered", {
        today: TODAY,
      });
    }
    return current(draft.id);
  }

  async function current(id: string) {
    const po = await loadPurchaseOrder(dbA, id);
    return {
      id: po.id,
      version: String(po.version),
      status: po.status,
      lines: po.lineItems,
      blueLineId: po.lineItems.find((l) => l.shopifyVariantId === BLUE)!.id,
    };
  }

  const submit = (
    id: string,
    fields: Record<string, string>,
    context = shopA(),
  ) => runPurchaseOrderIntent(context, id, formData(fields), stockOn());

  const receive = (
    id: string,
    fields: Record<string, string>,
    stock: ReceivingOptions = stockOn(),
    context:
      | ReturnType<typeof shopA>
      | (Omit<ReturnType<typeof shopA>, "inventoryActor"> & {
          inventoryActor: null;
        }) = shopA(),
  ) => receiveDelivery(context, id, formData(fields), stock);

  describe("order page forms", () => {
    it.each([
      ["a negative quantity", { quantity: "-5" }],
      ["zero", { quantity: "0" }],
      ["a fraction", { quantity: "1.5" }],
      ["exponent notation", { quantity: "1e3" }],
      ["text", { quantity: "NaN" }],
      ["a negative cost", { quantity: "1", unitCost: "-1" }],
      ["a cost that is not a number", { quantity: "1", unitCost: "Infinity" }],
      ["a cost with five decimals", { quantity: "1", unitCost: "1.00001" }],
    ])("does not add a product with %s", async (_name, fields) => {
      const po = await purchaseOrder();

      const result = failed(
        await submit(po.id, {
          intent: "addLine",
          version: po.version,
          variantGid: RED,
          ...fields,
        }),
      );

      expect(result.error).toMatch(/^(Quantity|Unit cost) /);
      expect((await current(po.id)).lines).toHaveLength(1);
    });

    it.each([
      ["a negative quantity", { quantity: "-1", unitCost: "2.50" }, "quantity"],
      ["a quantity that is not a number", { quantity: "abc" }, "quantity"],
      ["a negative cost", { quantity: "10", unitCost: "-0.01" }, "unitCost"],
      [
        "a discount above 100%",
        { quantity: "10", discountPercent: "100.5" },
        "discountPercent",
      ],
      [
        "a negative tax rate",
        { quantity: "10", taxRatePercent: "-5" },
        "taxRatePercent",
      ],
    ])("does not save a line with %s", async (_name, fields, field) => {
      const po = await purchaseOrder();

      const result = failed(
        await submit(po.id, {
          intent: "saveLine",
          version: po.version,
          lineId: po.blueLineId,
          ...fields,
        }),
      );

      expect(Object.keys(result.fieldErrors)).toEqual([field]);
      const [line] = (await current(po.id)).lines;
      expect(line).toMatchObject({ orderedQty: 10 });
      expect(line!.unitCost.toFixed(2)).toBe("2.50");
    });

    it("shows no margin for a line with no cost on file, and a margin once it has one", async () => {
      const po = await purchaseOrder();
      // A product with no supplier or Shopify cost is priced at zero.
      await prisma.pOLineItem.update({
        where: { id: po.blueLineId },
        data: {
          unitCost: new Prisma.Decimal("0"),
          manualCostOverride: false,
          retailPrice: new Prisma.Decimal("20.00"),
        },
      });
      expect((await getPurchaseOrderView(dbA, po.id)).lines[0]).toMatchObject({
        missingCost: true,
        marginPercent: null,
      });
      await prisma.pOLineItem.update({
        where: { id: po.blueLineId },
        data: { unitCost: new Prisma.Decimal("5.00"), manualCostOverride: true },
      });
      expect((await getPurchaseOrderView(dbA, po.id)).lines[0]).toMatchObject({
        missingCost: false,
        marginPercent: "75.0",
      });
    });

    it("does not save charges with a negative or malformed amount", async () => {
      const po = await purchaseOrder();
      const charge = (amount: string) => ({
        intent: "saveCharges",
        version: po.version,
        chargeCount: "1",
        landedCostMethod: "COST",
        "charge-kind-0": "SHIPPING",
        "charge-amount-0": amount,
        "charge-allocate-0": "on",
      });

      for (const amount of ["-10", "1e2", "12.345", ""]) {
        const result = failed(await submit(po.id, charge(amount)));
        expect(Object.keys(result.fieldErrors)).toEqual(["charge-amount-0"]);
      }
      expect(await prisma.purchaseOrderCharge.count()).toBe(0);

      succeeded(await submit(po.id, charge("12.50")));
      const view = await getPurchaseOrderView(dbA, po.id);
      expect(view.totals).toMatchObject({
        merchandiseAmount: "25.00",
        chargesAmount: "12.50",
        totalAmount: "37.50",
      });
      expect(view.lines[0]).toMatchObject({ landedUnitCost: "3.7500" });
    });

    it("refuses lifecycle steps the order's status does not allow", async () => {
      const po = await purchaseOrder();
      succeeded(await submit(po.id, { intent: "cancel", version: po.version }));
      const cancelled = await current(po.id);
      expect(cancelled.status).toBe("CANCELLED");

      for (const intent of ["markOrdered", "markSent", "close", "delete"]) {
        const result = failed(
          await submit(po.id, { intent, version: cancelled.version }),
        );
        expect(result.error).toMatch(/cancelled purchase order|Only /i);
      }
      const line = failed(
        await submit(po.id, {
          intent: "addLine",
          version: cancelled.version,
          variantGid: RED,
          quantity: "1",
        }),
      );
      expect(line.error).toMatch(/can no longer be/);
      expect(await current(po.id)).toMatchObject({
        status: "CANCELLED",
        version: cancelled.version,
      });
    });

    it("does not cancel an order that has received stock", async () => {
      const po = await purchaseOrder({ ordered: true });
      const receipt = await receive(po.id, {
        idempotencyKey: "screens-received-1",
        [`accepted-${po.blueLineId}`]: "10",
      });
      expect(receipt).toMatchObject({ ok: true, warning: null });
      const received = await current(po.id);
      expect(received.status).toBe("RECEIVED");

      const result = failed(
        await submit(po.id, { intent: "cancel", version: received.version }),
      );

      expect(result.error).toBe(
        "Stock has already been received on this purchase order. Close it instead of cancelling.",
      );
      expect((await current(po.id)).status).toBe("RECEIVED");
    });

    it("refuses a form from an older version of the page, or with no version", async () => {
      const po = await purchaseOrder();
      succeeded(
        await submit(po.id, {
          intent: "addLine",
          version: po.version,
          variantGid: RED,
          quantity: "2",
        }),
      );

      const stale = failed(
        await submit(po.id, { intent: "markOrdered", version: po.version }),
      );
      const missing = failed(await submit(po.id, { intent: "markOrdered" }));
      const malformed = failed(
        await submit(po.id, { intent: "markOrdered", version: "1 OR 1=1" }),
      );

      expect(stale.error).toBe(STALE_VERSION_MESSAGE);
      expect(missing.error).toBe(STALE_PAGE_MESSAGE);
      expect(malformed.error).toBe(STALE_PAGE_MESSAGE);
      expect((await current(po.id)).status).toBe("DRAFT");
    });

    describe("two people editing the same order (issue 417)", () => {
      /** The details form as the page renders it now, with these fields typed over. */
      const detailsForm = async (id: string) => {
        const view = await getPurchaseOrderView(dbA, id);
        const shown = {
          intent: "saveDetails",
          version: String(view.version),
          shownInternal: view.shownInternal,
          currency: view.currency,
          exchangeRate: view.exchangeRateInput,
          ...Object.fromEntries(Object.entries(view.header).map(([name, value]) => [name, value ?? ""])),
        };
        return (typed: Record<string, string>) => submit(id, { ...shown, ...typed });
      };
      const internalDetails = async (id: string) => {
        const { header, exchangeRateInput } = await getPurchaseOrderView(dbA, id);
        return { ...header, exchangeRate: exchangeRateInput };
      };

      it.each([
        ["supplierOrderNumber", "SO-1"],
        ["invoiceNumber", "INV-1"],
        ["invoiceOn", "2026-11-12"],
        ["paymentDueOn", "2026-12-12"],
        ["exchangeRate", "1.25"],
        ["notes", "Call before delivery"],
      ])("refuses details from an older copy instead of wiping %s", async (field, value) => {
        const { id } = await purchaseOrder();
        const first = await detailsForm(id);
        const second = await detailsForm(id);
        const other: Record<string, string> = field === "notes" ? { invoiceNumber: "INV-2" } : { notes: "Second editor" };
        succeeded(await first({ [field]: value }));

        expect(failed(await second(other)).error).toBe(STALE_VERSION_MESSAGE);
        // A detail that is printed on the order is no way around it.
        expect(failed(await second({ paymentTerms: "Net 45" })).error).toBe(STALE_VERSION_MESSAGE);
        expect(await internalDetails(id)).toMatchObject({ [field]: value, paymentTerms: null });

        succeeded(await (await detailsForm(id))(other));
        expect(await internalDetails(id)).toMatchObject({ [field]: value, ...other });
      });

      it("refuses two different values for the same detail, and clearing one from an older copy", async () => {
        const { id } = await purchaseOrder();
        succeeded(await (await detailsForm(id))({ invoiceNumber: "INV-1" }));
        const first = await detailsForm(id);
        const second = await detailsForm(id);
        succeeded(await first({ invoiceNumber: "INV-2" }));

        expect(failed(await second({ invoiceNumber: "INV-3" })).error).toBe(STALE_VERSION_MESSAGE);
        expect(failed(await second({ invoiceNumber: "" })).error).toBe(STALE_VERSION_MESSAGE);
        expect(await internalDetails(id)).toMatchObject({ invoiceNumber: "INV-2" });
      });

      it("refuses a page opened before the form posted what it showed, once there is something to lose", async () => {
        const { id, version } = await purchaseOrder();
        const oldPage = (typed: Record<string, string>) => submit(id, { intent: "saveDetails", version, ...typed });
        succeeded(await oldPage({ invoiceNumber: "INV-1" }));

        expect(failed(await oldPage({ notes: "Late" })).error).toBe(STALE_VERSION_MESSAGE);
        expect(await internalDetails(id)).toMatchObject({ invoiceNumber: "INV-1", notes: null });
      });

      it("takes the same save twice, as from a double click", async () => {
        const { id } = await purchaseOrder();
        const save = await detailsForm(id);
        succeeded(await save({ invoiceNumber: "INV-1" }));
        succeeded(await save({ invoiceNumber: "INV-1" }));
      });

      it("refuses a line from an older copy instead of wiping its note", async () => {
        const { id } = await purchaseOrder();
        const lineForm = async () => {
          const view = await getPurchaseOrderView(dbA, id);
          const line = view.lines[0]!;
          const shown = {
            intent: "saveLine",
            version: String(view.version),
            lineId: line.id,
            shownNote: line.shownNote,
            quantity: String(line.orderedQty),
            unitCost: line.unitCostInput,
            note: line.note ?? "",
          };
          return (typed: Record<string, string>) => submit(id, { ...shown, ...typed });
        };
        const first = await lineForm();
        const second = await lineForm();
        succeeded(await first({ note: "Blue ones only" }));

        expect(failed(await second({ quantity: "9" })).error).toBe(STALE_VERSION_MESSAGE);
        succeeded(await (await lineForm())({ quantity: "9" }));
        expect((await getPurchaseOrderView(dbA, id)).lines[0]).toMatchObject({
          note: "Blue ones only",
          orderedQty: 9,
        });
      });
    });

    it("refuses an intent the page does not have", async () => {
      const po = await purchaseOrder();

      const result = failed(
        await submit(po.id, { intent: "receive", version: po.version }),
      );

      expect(result.error).toBe("That action is not available.");
    });

    it("answers with a message when the order stays locked by a longer change (R301-1)", async () => {
      const po = await purchaseOrder();
      let locked!: () => void;
      const isLocked = new Promise<void>((resolve) => (locked = resolve));
      let release!: () => void;
      const released = new Promise<void>((resolve) => (release = resolve));
      const longChange = prisma.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT 1 FROM "PurchaseOrder" WHERE "id" = ${po.id} FOR UPDATE`;
          locked();
          await released;
        },
        { timeout: 20_000 },
      );
      await isLocked;
      setTimeout(release, 6_000);

      const result = failed(
        await submit(po.id, { intent: "markOrdered", version: po.version }),
      );

      expect(result.error).toBe(
        "This took too long, probably because the same record is being changed elsewhere. Reload the page to see whether it was saved, then try again if it was not.",
      );
      await longChange;
      expect((await current(po.id)).status).toBe("DRAFT");
    }, 30_000);

    it("takes an order from draft to received and back through the page's forms", async () => {
      const po = await purchaseOrder();
      const added = succeeded(
        await submit(po.id, {
          intent: "addLine",
          version: po.version,
          variantGid: RED,
          quantity: "3",
        }),
      );
      expect(added.notice).toBe(
        "Product added. No cost is on file for it; enter the unit cost on the line.",
      );
      let now = await current(po.id);
      const redLineId = now.lines.find((l) => l.shopifyVariantId === RED)!.id;
      succeeded(
        await submit(po.id, {
          intent: "saveLine",
          version: now.version,
          lineId: redLineId,
          quantity: "3",
          unitCost: "4.00",
        }),
      );
      now = await current(po.id);
      succeeded(
        await submit(po.id, {
          intent: "saveDetails",
          version: now.version,
          expectedOn: "2026-11-20",
          supplierNotes: "Deliver before noon",
        }),
      );
      now = await current(po.id);
      succeeded(
        await submit(po.id, { intent: "markOrdered", version: now.version }),
      );

      const receipt = await receive(po.id, {
        idempotencyKey: "screens-roundtrip-1",
        [`accepted-${po.blueLineId}`]: "6",
        [`rejected-${po.blueLineId}`]: "1",
        [`reason-${po.blueLineId}`]: "Crushed box",
        supplierReference: "PS-881",
      });
      expect(receipt).toEqual({
        ok: true,
        notice: "Receipt 1: 6 units received and 1 unit rejected.",
        warning: null,
        received: [{ variantGid: BLUE, units: 6 }],
      });
      expect(shopify.level(BLUE_ITEM, WAREHOUSE_NUMBER)).toBe(10);
      expect((await current(po.id)).status).toBe("PARTIAL");

      const [recorded] = await prisma.purchaseOrderReceipt.findMany();
      const reversed = succeeded(
        await submit(po.id, {
          intent: "reverseReceipt",
          receiptId: recorded!.id,
          note: "Counted the wrong pallet",
        }),
      );
      expect(reversed.notice).toBe(
        "Receipt 1 was reversed and 6 units taken back out of stock.",
      );
      expect(shopify.level(BLUE_ITEM, WAREHOUSE_NUMBER)).toBe(4);
      expect((await current(po.id)).status).toBe("ORDERED");
    });

    it("deletes a draft and duplicates an order by redirecting", async () => {
      const po = await purchaseOrder();

      const copy = await submit(po.id, { intent: "duplicate" });
      expect(copy).toBeInstanceOf(Response);
      const copyLocation = (copy as Response).headers.get("Location")!;
      expect(copyLocation).toMatch(/^\/app\/purchase-orders\/[a-z0-9]+$/);
      expect(copyLocation).not.toContain(po.id);

      const deleted = await submit(po.id, {
        intent: "delete",
        version: po.version,
      });
      expect(deleted).toBeInstanceOf(Response);
      expect((deleted as Response).headers.get("Location")).toBe(
        "/app/purchase-orders?view=draft",
      );
      expect(await prisma.purchaseOrder.count({ where: { id: po.id } })).toBe(
        0,
      );
      expect(await prisma.purchaseOrder.count()).toBe(1);
    });
  });

  describe("approvals", () => {
    const MANAGER: PurchasingActor = { type: "STAFF", id: "77" };
    const asManager = () => shopA(MANAGER);
    const requireApproval = (minimum: string | null = null) =>
      saveApprovalPolicy(dbA, BUYER, {
        required: true,
        minimum: minimum === null ? null : new Prisma.Decimal(minimum),
        currency: minimum === null ? null : "USD",
      });

    it("orders without approval while approvals are off", async () => {
      const po = await purchaseOrder();
      succeeded(await submit(po.id, { intent: "markOrdered", version: po.version }));
      expect(
        failed(await submit(po.id, { intent: "approve", version: po.version })).error,
      ).toBe("This purchase order does not need approval.");
    });

    it("needs another staff member's approval before the order is sent or ordered", async () => {
      await requireApproval();
      const po = await purchaseOrder();

      for (const intent of ["markSent", "markOrdered"]) {
        expect(failed(await submit(po.id, { intent, version: po.version })).error).toBe(
          NEEDS_APPROVAL_MESSAGE,
        );
      }
      expect(
        failed(await submit(po.id, { intent: "approve", version: po.version })).error,
      ).toBe("You created this purchase order, so another staff member has to approve it.");
      expect(
        failed(
          await submit(po.id, { intent: "approve", version: po.version }, {
            ...shopA(),
            actor: { type: "STAFF", id: null },
          }),
        ).error,
      ).toMatch(/^Approving needs a signed-in staff member/);

      succeeded(await submit(po.id, { intent: "approve", version: po.version }, asManager()));
      expect(
        failed(await submit(po.id, { intent: "approve", version: po.version }, asManager())).error,
      ).toBe("This purchase order is already approved.");
      const approved = await prisma.purchaseOrder.findUniqueOrThrow({ where: { id: po.id } });
      expect(approved).toMatchObject({ approvedVersion: 1, approvedByUserId: "77", version: 1 });
      expect(
        await prisma.purchasingEvent.findFirst({
          where: { subjectId: po.id, action: "purchase_order.approved" },
          select: { actorId: true, details: true },
        }),
      ).toEqual({ actorId: "77", details: { version: 1 } });

      succeeded(await submit(po.id, { intent: "markSent", version: po.version }));
      expect((await current(po.id)).status).toBe("SENT");
    });

    it("needs approving again after the order is changed", async () => {
      await requireApproval();
      const po = await purchaseOrder();
      succeeded(await submit(po.id, { intent: "approve", version: po.version }, asManager()));

      succeeded(
        await submit(po.id, {
          intent: "saveLine",
          version: po.version,
          lineId: po.blueLineId,
          quantity: "20",
          unitCost: "2.50",
        }),
      );
      const changed = await current(po.id);
      expect(changed.version).toBe("2");
      expect(
        failed(await submit(po.id, { intent: "markOrdered", version: changed.version })).error,
      ).toBe(NEEDS_APPROVAL_MESSAGE);

      succeeded(await submit(po.id, { intent: "approve", version: changed.version }, asManager()));
      succeeded(await submit(po.id, { intent: "markOrdered", version: changed.version }));
    });

    const saveLine = (po: Awaited<ReturnType<typeof current>>, quantity: string, context = shopA()) =>
      submit(
        po.id,
        { intent: "saveLine", version: po.version, lineId: po.blueLineId, quantity, unitCost: "2.50" },
        context,
      );
    const approve = async (id: string, context = asManager()) =>
      submit(id, { intent: "approve", version: (await current(id)).version }, context);
    const deliver = (po: { id: string; blueLineId: string }, key: string) =>
      receive(po.id, { idempotencyKey: key, [`accepted-${po.blueLineId}`]: "1" });
    const editHeader = async (id: string, changes: Partial<HeaderInput>, actor: PurchasingActor = BUYER) => {
      const po = await loadPurchaseOrder(dbA, id);
      const header: HeaderInput = {
        supplierOrderNumber: po.supplierOrderNumber,
        invoiceNumber: po.invoiceNumber,
        issuedOn: po.issuedOn,
        expectedOn: po.expectedOn,
        shipOn: po.shipOn,
        cancelOn: po.cancelOn,
        invoiceOn: po.invoiceOn,
        paymentDueOn: po.paymentDueOn,
        paymentTerms: po.paymentTerms,
        shippingTerms: po.shippingTerms,
        shipToAddress: po.shipToAddress,
        billToAddress: po.billToAddress,
        buyerName: po.buyerName,
        notes: po.notes,
        supplierNotes: po.supplierNotes,
        shownInternal: internalHeaderToken(po),
      };
      await updatePurchaseOrderHeader(dbA, actor, id, po.version, { ...header, ...changes });
    };
    const setRate = (id: string, exchangeRate: string | null) =>
      editHeader(id, { exchangeRate: exchangeRate === null ? null : new Prisma.Decimal(exchangeRate) });

    it.each(["markSent", "markOrdered"])(
      "holds back receiving when the order is raised after %s, until it is approved again (R266-1)",
      async (placed) => {
        await requireApproval();
        const po = await purchaseOrder();
        succeeded(await approve(po.id));
        succeeded(await submit(po.id, { intent: placed, version: po.version }));

        succeeded(await saveLine(po, "5000"));
        const raised = await current(po.id);
        expect(await deliver(po, "raised-1")).toMatchObject({
          ok: false,
          error: RECEIVING_NEEDS_APPROVAL_MESSAGE,
        });
        expect((await getReceivingWorksheet(dbA, po.id)).denial).toBe(RECEIVING_NEEDS_APPROVAL_MESSAGE);
        expect(await prisma.purchaseOrderReceipt.count()).toBe(0);
        expect(
          failed(await submit(po.id, { intent: "markSent", version: raised.version })).error,
        ).toBe(NEEDS_APPROVAL_MESSAGE);
        expect(failed(await approve(po.id, shopA())).error).toMatch(/^You created or raised/);

        succeeded(await approve(po.id));
        expect(await deliver(po, "raised-2")).toMatchObject({ ok: true });
      },
    );

    it("holds back an order placed under the minimum and raised over it (R266-1)", async () => {
      await requireApproval("25.00");
      const po = await purchaseOrder();
      succeeded(await saveLine(po, "1"));
      succeeded(await submit(po.id, { intent: "markOrdered", version: "2" }));

      succeeded(await saveLine(await current(po.id), "2"));
      expect(await deliver(po, "minimum-1")).toMatchObject({ ok: true });
      succeeded(await saveLine(await current(po.id), "5000"));
      expect(await deliver(po, "minimum-2")).toMatchObject({
        ok: false,
        error: RECEIVING_NEEDS_APPROVAL_MESSAGE,
      });
      succeeded(await saveLine(await current(po.id), "3"));
      expect(await deliver(po, "minimum-3")).toMatchObject({ ok: false });
    });

    it("keeps the approval when units are cancelled or a date moves, but not when units come back", async () => {
      await requireApproval();
      const po = await purchaseOrder();
      succeeded(await approve(po.id));
      succeeded(await submit(po.id, { intent: "markOrdered", version: po.version }));
      const cancelUnits = async (cancelledQty: string) =>
        succeeded(
          await submit(po.id, {
            intent: "cancelUnits",
            version: (await current(po.id)).version,
            lineId: po.blueLineId,
            cancelledQty,
          }),
        );

      await cancelUnits("4");
      await editHeader(po.id, { expectedOn: new Date("2026-12-01") });
      expect(await prisma.purchaseOrder.findUniqueOrThrow({ where: { id: po.id } })).toMatchObject({
        version: 3,
        approvedVersion: 3,
        approvedByUserId: "77",
        approvalRequired: false,
      });
      expect(await deliver(po, "cancelled-1")).toMatchObject({ ok: true });

      await cancelUnits("0");
      expect(await deliver(po, "cancelled-2")).toMatchObject({
        ok: false,
        error: RECEIVING_NEEDS_APPROVAL_MESSAGE,
      });
    });

    it("leaves an order placed before approvals were turned on alone until it is raised", async () => {
      const po = await purchaseOrder({ ordered: true });
      await requireApproval();
      expect(await deliver(po, "earlier-1")).toMatchObject({ ok: true });
      succeeded(await saveLine(po, "11"));
      expect(await deliver(po, "earlier-2")).toMatchObject({ ok: false });
      // Turning approvals off always frees the order.
      await saveApprovalPolicy(dbA, BUYER, { required: false, minimum: null, currency: null });
      expect(await deliver(po, "earlier-3")).toMatchObject({ ok: true });
    });

    const eur = (rate: string) => ({ currency: "EUR", exchangeRate: new Prisma.Decimal(rate) });
    const orderIsRefused = async (id: string) =>
      expect(
        failed(await submit(id, { intent: "markOrdered", version: (await current(id)).version })).error,
      ).toBe(NEEDS_APPROVAL_MESSAGE);

    it("asks whatever currency and exchange rate the creator types (R266-2)", async () => {
      await requireApproval("25.00");
      const po = await purchaseOrder();
      await orderIsRefused(po.id);
      // A first rate, a lower one, none, and one again.
      await editHeader(po.id, eur("0.01"));
      await orderIsRefused(po.id);
      for (const rate of ["0.001", null, "0.01"]) {
        await setRate(po.id, rate);
        await orderIsRefused(po.id);
      }
      const copy = (await submit(po.id, { intent: "duplicate" })) as Response;
      await orderIsRefused(copy.headers.get("Location")!.split("/").at(-1)!);
    });

    it("holds back a placed order whose rate is lowered before it is raised (R266-2)", async () => {
      await requireApproval("25.00");
      const po = await purchaseOrder();
      succeeded(await saveLine(po, "1"));
      await editHeader(po.id, eur("1.10"));
      succeeded(await approve(po.id));
      succeeded(await submit(po.id, { intent: "markOrdered", version: (await current(po.id)).version }));

      await setRate(po.id, "0.001");
      expect((await getReceivingWorksheet(dbA, po.id)).denial).toBeNull();
      succeeded(await saveLine(await current(po.id), "5000"));
      expect(await deliver(po, "low-rate-1")).toMatchObject({
        ok: false,
        error: RECEIVING_NEEDS_APPROVAL_MESSAGE,
      });
    });

    it("asks again when the exchange rate of an approved or placed order goes up (R266-2)", async () => {
      await requireApproval("25.00");
      const po = await purchaseOrder();
      await editHeader(po.id, {
        currency: "EUR",
        exchangeRate: new Prisma.Decimal("1.10"),
      });
      succeeded(await approve(po.id));
      await setRate(po.id, "1.20");
      expect(failed(await submit(po.id, { intent: "markOrdered", version: "2" })).error).toBe(
        NEEDS_APPROVAL_MESSAGE,
      );
      succeeded(await approve(po.id));
      succeeded(await submit(po.id, { intent: "markOrdered", version: "2" }));
      await setRate(po.id, "1.15");
      expect((await getReceivingWorksheet(dbA, po.id)).denial).toBeNull();
      await setRate(po.id, "1.30");
      expect((await getReceivingWorksheet(dbA, po.id)).denial).toBe(RECEIVING_NEEDS_APPROVAL_MESSAGE);
    });

    it("refuses an approver who changed the order, and lets the creator check a later change (R266-3)", async () => {
      await requireApproval();
      const po = await purchaseOrder();
      succeeded(await saveLine(po, "5000", asManager()));
      expect(failed(await approve(po.id)).error).toMatch(/^You changed this purchase order/);
      expect(failed(await approve(po.id, shopA())).error).toMatch(/^You created/);

      const THIRD: PurchasingActor = { type: "STAFF", id: "88" };
      succeeded(await approve(po.id, shopA(THIRD)));
      // Approved once, so only the people behind the next change are ruled out.
      succeeded(await saveLine(await current(po.id), "5001", asManager()));
      expect(failed(await approve(po.id)).error).toMatch(/^You changed/);
      succeeded(await approve(po.id, shopA()));
    });

    const moveDate = (id: string, day: string, actor: PurchasingActor) =>
      editHeader(id, { expectedOn: new Date(day) }, actor);

    it("lets a colleague who moved the date approve a later raise, before or after it (R266-9)", async () => {
      await requireApproval();
      const po = await purchaseOrder();
      succeeded(await approve(po.id));
      succeeded(await submit(po.id, { intent: "markOrdered", version: po.version }));
      await moveDate(po.id, "2026-12-01", MANAGER);

      succeeded(await saveLine(await current(po.id), "40"));
      await moveDate(po.id, "2026-12-02", MANAGER);
      expect(await deliver(po, "two-people-1")).toMatchObject({ ok: false });
      expect(failed(await approve(po.id, shopA())).error).toMatch(/^You created or raised/);
      succeeded(await approve(po.id));
      expect(await deliver(po, "two-people-2")).toMatchObject({ ok: true });
    });

    it("lets the creator approve a colleague's raise of an order that never needed approval (R266-9)", async () => {
      await requireApproval("30.00");
      const po = await purchaseOrder({ ordered: true });
      succeeded(await saveLine(po, "11"));
      succeeded(await saveLine(await current(po.id), "40", asManager()));
      expect(failed(await approve(po.id)).error).toMatch(/^You created or raised/);
      succeeded(await approve(po.id, shopA()));
      expect(await prisma.purchaseOrder.findUniqueOrThrow({ where: { id: po.id } })).toMatchObject({
        approvedByUserId: "42",
        approvalRequired: false,
      });
    });

    it("still refuses the creator after a colleague raises an order that was already waiting (R266-14)", async () => {
      const po = await purchaseOrder();
      succeeded(await submit(po.id, { intent: "markSent", version: po.version }));
      await requireApproval();
      expect(failed(await approve(po.id, shopA())).error).toMatch(/^You created/);

      succeeded(await saveLine(await current(po.id), "40", asManager()));
      for (const context of [shopA(), asManager()]) {
        expect(failed(await approve(po.id, context)).error).toMatch(/^You created or raised/);
      }
      succeeded(await approve(po.id, shopA({ type: "STAFF", id: "88" })));

      // Approved, so only a later raise is up for approval now.
      succeeded(await saveLine(await current(po.id), "41", asManager()));
      succeeded(await approve(po.id, shopA()));
    });

    it("does not ask again for a raise under the minimum once the order was approved (R266-11)", async () => {
      await requireApproval("100.00");
      const po = await purchaseOrder({ ordered: true });
      succeeded(await saveLine(po, "40"));
      succeeded(await approve(po.id));
      succeeded(await saveLine(await current(po.id), "2"));
      succeeded(await saveLine(await current(po.id), "3"));
      expect(await deliver(po, "small-raise-1")).toMatchObject({ ok: true });
    });

    it("lets someone who only wrote an internal note approve", async () => {
      await requireApproval();
      const po = await purchaseOrder();
      await editHeader(po.id, { notes: "Checked with the shop floor" }, MANAGER);
      succeeded(await approve(po.id));
    });

    it("asks for a copy when a draft has no recorded creator (R266-6)", async () => {
      await requireApproval();
      const po = await purchaseOrder();
      await prisma.purchaseOrder.update({ where: { id: po.id }, data: { createdByUserId: null } });
      expect(failed(await approve(po.id)).error).toMatch(/^ProPo has no record of who made/);
    });

    describe("settings page", () => {
      const settings = () => import("../../../routes/app.purchase-orders_.settings");
      const args = (fields?: Record<string, string>) =>
        ({
          request: new Request("https://app.example.test/app/purchase-orders/settings", {
            ...(fields ? { method: "POST", body: formData(fields) } : {}),
          }),
          params: {},
          context: {},
        }) as unknown as LoaderFunctionArgs & ActionFunctionArgs;
      const save = async (fields: Record<string, string>) => (await settings()).action(args(fields));
      const onPlan = (planHandle: string) =>
        vi.spyOn(entitlements, "getShopEntitlements").mockResolvedValue(
          resolveEntitlements([
            {
              id: "gid://shopify/AppSubscription/1",
              name: planHandle,
              status: "ACTIVE",
              planHandle,
              createdAt: null,
              trialEndsAt: null,
              currentPeriodEnd: null,
              endsAtPeriodEnd: false,
              billingInterval: null,
              price: null,
            },
          ]),
        );
      afterEach(() => vi.restoreAllMocks());
      const events = () =>
        prisma.purchasingEvent.findMany({
          where: { subjectType: "SETTINGS" },
          orderBy: { createdAt: "asc" },
          select: { shopId: true, actorId: true, action: true, details: true },
        });

      it("records who changed the setting and from what, and shows the last change (R266-4)", async () => {
        onPlan("growth");
        await save({ approvalRequired: "on", approvalMinimum: "500" });
        await save({ approvalRequired: "on", approvalMinimum: "500.00" });
        requirePurchasingContext.mockResolvedValue(asManager());
        await save({});

        const off = { required: false, minimum: null, currency: null };
        const on = { required: true, minimum: "500.00", currency: "USD" };
        expect(await events()).toEqual([
          { shopId: shopAId, actorId: "42", action: "approvals.changed", details: { from: off, to: on } },
          { shopId: shopAId, actorId: "77", action: "approvals.changed", details: { from: on, to: off } },
        ]);

        requirePurchasingContext.mockResolvedValue(shopA());
        const route = await settings();
        const html = (await renderRoute(route.default, await route.loader(args()))).replaceAll("<!-- -->", "");
        expect(html).toContain("by staff member 77.");
        expect(html).toContain("Changed from on for orders of 500.00 USD or more to off.");
      });

      it("does not turn approvals off again from a page opened before they were turned on", async () => {
        onPlan("growth");
        const route = await settings();
        const opened = await route.loader(args());
        const shown = shownValues(opened.form);
        const turnOn = { approvalRequired: "on", approvalMinimum: "100", shown };
        await save(turnOn);

        const stale = await save({ approvalMinimum: "250", shown });

        expect(stale).toEqual({ ok: false, errors: { form: CHANGED_SINCE_SHOWN_MESSAGE } });
        expect(await getApprovalPolicy(dbA)).toMatchObject({ required: true });
        expect(await renderRoute(route.default, opened)).toContain('name="shown"');
        // The second half of a double press of Save is no one else's change.
        expect(await save(turnOn)).toEqual({ ok: true });
        const fresh = shownValues((await route.loader(args())).form);
        expect(await save({ ...turnOn, approvalMinimum: "250", shown: fresh })).toEqual({ ok: true });
        expect((await getApprovalPolicy(dbA)).minimum?.toFixed(2)).toBe("250.00");
      });

      it("needs the plan to turn approvals on, not to change or turn them off (R266-7)", async () => {
        onPlan("essentials");
        await expect(save({ approvalRequired: "on" })).rejects.toBeDefined();
        expect((await getApprovalPolicy(dbA)).required).toBe(false);

        await requireApproval();
        expect(await save({ approvalRequired: "on", approvalMinimum: "100" })).toEqual({ ok: true });
        expect((await getApprovalPolicy(dbA)).minimum?.toFixed(2)).toBe("100.00");
        expect(await save({})).toEqual({ ok: true });
        expect((await getApprovalPolicy(dbA)).required).toBe(false);
      });
    });

    it("refuses an approval of a version the approver did not see", async () => {
      await requireApproval();
      const po = await purchaseOrder();
      succeeded(
        await submit(po.id, {
          intent: "saveLine",
          version: po.version,
          lineId: po.blueLineId,
          quantity: "30",
          unitCost: "2.50",
        }),
      );

      expect(
        failed(await submit(po.id, { intent: "approve", version: po.version }, asManager())).error,
      ).toBe(STALE_VERSION_MESSAGE);
    });

    it("asks only for orders of the set total or more", async () => {
      await requireApproval("25.00");
      const atMinimum = await purchaseOrder();
      expect(
        failed(await submit(atMinimum.id, { intent: "markOrdered", version: atMinimum.version })).error,
      ).toBe(NEEDS_APPROVAL_MESSAGE);

      await requireApproval("25.01");
      succeeded(await submit(atMinimum.id, { intent: "markOrdered", version: atMinimum.version }));
    });

    it("keeps one shop's approval setting to that shop", async () => {
      await requireApproval();
      expect((await getApprovalPolicy(dbB)).required).toBe(false);
      expect((await getApprovalPolicy(dbA)).required).toBe(true);
    });

    it("shows the creator that the order waits for approval, and offers another staff member the button", async () => {
      await requireApproval();
      const po = await purchaseOrder();
      const route = await import("../../../routes/app.purchase-orders_.$id");
      const args = {
        request: new Request(`https://app.example.test/app/purchase-orders/${po.id}`),
        params: { id: po.id },
        context: {},
      } as unknown as LoaderFunctionArgs;

      const creatorHtml = await renderRoute(route.default, await route.loader(args));
      requirePurchasingContext.mockResolvedValue(asManager());
      const managerHtml = await renderRoute(route.default, await route.loader(args));

      expect(creatorHtml).toContain('<s-badge tone="warning">Needs approval</s-badge>');
      expect(creatorHtml).toContain(
        "You created this purchase order, so another staff member has to approve it.",
      );
      expect(creatorHtml).not.toContain("Mark as ordered");
      expect(creatorHtml).not.toContain('value="approve"');
      // The PDF stays for whoever checks the order; the offer to email it does not (R266-5).
      expect(creatorHtml).not.toContain("mailto:");
      expect(creatorHtml).toContain("can be emailed to the supplier once it is approved");
      expect(creatorHtml).toContain(`/app/purchase-orders/${po.id}/pdf`);
      expect(managerHtml).toContain('value="approve"');
      expect(managerHtml).toContain("Approve version 1");

      succeeded(await approve(po.id));
      const approvedHtml = await renderRoute(route.default, await route.loader(args));
      expect(approvedHtml).toContain('<s-badge tone="success">Approved</s-badge>');
      expect(approvedHtml).not.toContain("Needs approval");
      expect(approvedHtml).toContain("Mark as ordered");
      expect(approvedHtml).toContain("mailto:");
    });
  });

  describe("receiving page form", () => {
    it.each([
      ["a negative quantity", "-1"],
      ["a fraction", "2.5"],
      ["text", "ten"],
      ["exponent notation", "1e1"],
    ])("records nothing for %s", async (_name, quantity) => {
      const po = await purchaseOrder({ ordered: true });

      const result = await receive(po.id, {
        idempotencyKey: "screens-invalid-1",
        [`accepted-${po.blueLineId}`]: quantity,
      });

      expect(result).toMatchObject({
        ok: false,
        idempotencyKey: "screens-invalid-1",
        fieldErrors: { [`accepted-${po.blueLineId}`]: expect.any(String) },
      });
      expect(await prisma.purchaseOrderReceipt.count()).toBe(0);
      expect(shopify.requests).toHaveLength(0);
    });

    it("points an over-receipt at the line's field and accepts it once allowed", async () => {
      const po = await purchaseOrder({ ordered: true });
      const fields = {
        idempotencyKey: "screens-over-1",
        [`accepted-${po.blueLineId}`]: "11",
      };

      const refused = await receive(po.id, fields);
      expect(refused).toMatchObject({
        ok: false,
        fieldErrors: { [`accepted-${po.blueLineId}`]: expect.any(String) },
      });
      expect(await prisma.purchaseOrderReceipt.count()).toBe(0);

      const allowed = await receive(po.id, {
        ...fields,
        allowOverReceipt: "on",
      });
      expect(allowed).toMatchObject({
        ok: true,
        received: [{ variantGid: BLUE, units: 11 }],
      });
    });

    it("records one receipt when the same form is submitted twice", async () => {
      const po = await purchaseOrder({ ordered: true });
      const fields = {
        idempotencyKey: "screens-double-1",
        [`accepted-${po.blueLineId}`]: "4",
      };

      const first = await receive(po.id, fields);
      const second = await receive(po.id, fields);

      expect(first).toEqual({
        ok: true,
        notice: "Receipt 1: 4 units received.",
        warning: null,
        received: [{ variantGid: BLUE, units: 4 }],
      });
      expect(second).toEqual(first);
      expect(await prisma.purchaseOrderReceipt.count()).toBe(1);
      expect(shopify.level(BLUE_ITEM, WAREHOUSE_NUMBER)).toBe(8);
    });

    it("moves stock once when two submissions of one form race", async () => {
      const po = await purchaseOrder({ ordered: true });
      const fields = {
        idempotencyKey: "screens-double-2",
        [`accepted-${po.blueLineId}`]: "4",
      };

      const results = await Promise.all([
        receive(po.id, fields),
        receive(po.id, fields),
      ]);

      // The request that lost the race may report the receipt as unconfirmed.
      expect(results.every((result) => result.ok)).toBe(true);
      expect(await prisma.purchaseOrderReceipt.count()).toBe(1);
      expect(shopify.level(BLUE_ITEM, WAREHOUSE_NUMBER)).toBe(8);
      expect(await receive(po.id, fields)).toMatchObject({
        ok: true,
        warning: null,
        received: [{ variantGid: BLUE, units: 4 }],
      });
    });

    it("needs a form key and at least one quantity", async () => {
      const po = await purchaseOrder({ ordered: true });

      const noKey = await receive(po.id, {
        [`accepted-${po.blueLineId}`]: "1",
      });
      const nothing = await receive(po.id, {
        idempotencyKey: "screens-empty-1",
      });

      expect(noKey).toMatchObject({ ok: false, error: STALE_PAGE_MESSAGE });
      expect(nothing).toMatchObject({
        ok: false,
        error: "Enter a quantity for at least one line.",
      });
      expect(await prisma.purchaseOrderReceipt.count()).toBe(0);
    });

    it("records nothing while receiving is switched off, or without a staff member", async () => {
      const po = await purchaseOrder({ ordered: true });
      const fields = (key: string) => ({
        idempotencyKey: key,
        [`accepted-${po.blueLineId}`]: "4",
      });

      const off = await receive(po.id, fields("screens-off-1"), {
        sendBatch: shopify.send,
        isCapabilityEnabled: () => false,
      });
      const anonymous = await receive(
        po.id,
        fields("screens-anon-1"),
        stockOn(),
        { ...shopA(), inventoryActor: null },
      );

      expect(off).toMatchObject({ ok: false, error: RECEIVING_OFF_MESSAGE });
      expect(anonymous).toMatchObject({
        ok: false,
        error: STAFF_REQUIRED_MESSAGE,
      });
      expect(await prisma.purchaseOrderReceipt.count()).toBe(0);
      expect(shopify.requests).toHaveLength(0);
    });
  });

  describe("line import", () => {
    const importLines = (
      id: string,
      version: string,
      csv: string | null,
      context = shopA(),
    ) => {
      const form = formData({ intent: "importLines", version });
      if (csv !== null) {
        form.set("linesFile", new File([csv], "lines.csv", { type: "text/csv" }));
      }
      return runPurchaseOrderIntent(context, id, form, stockOn());
    };

    const linesOf = async (id: string) =>
      (await loadPurchaseOrder(dbA, id)).lineItems
        .map((line) => ({
          variant: line.shopifyVariantId,
          qty: line.orderedQty,
          cost: line.unitCost.toFixed(4),
          manual: line.manualCostOverride,
        }))
        .sort((a, b) => a.variant.localeCompare(b.variant));

    it("adds rows found by barcode, SKU or variant ID and raises lines already on the order", async () => {
      const po = await purchaseOrder();
      const result = succeeded(
        await importLines(
          po.id,
          po.version,
          [
            "﻿Barcode,SKU,Variant ID,Qty,Unit cost",
            "0123456789012,,,5,",
            ',"W-RED",,3,1.2500',
            ",,202,2,1.25",
            "",
          ].join("\r\n"),
        ),
      );

      expect(result.notice).toBe(
        "3 rows imported: 1 product added and 1 already on the order increased.",
      );
      expect(await linesOf(po.id)).toEqual([
        { variant: BLUE, qty: 15, cost: "2.5000", manual: true },
        { variant: RED, qty: 5, cost: "1.2500", manual: true },
      ]);
      expect((await current(po.id)).version).toBe(String(Number(po.version) + 1));
    });

    it("imports a semicolon file with decimal commas at the right cost (R335-5)", async () => {
      const po = await purchaseOrder();
      succeeded(
        await importLines(po.id, po.version, "SKU;Quantity;Unit cost;Size (1,5 kg)\nW-RED;2;12,50;x\n"),
      );
      expect(await linesOf(po.id)).toContainEqual({ variant: RED, qty: 2, cost: "12.5000", manual: true });

      for (const cost of ["1,234", "1.234"]) {
        const result = failed(
          await importLines(po.id, (await current(po.id)).version, `SKU;Quantity;Unit cost\nW-RED;1;${cost}\n`),
        );
        expect(result.error).toContain(`the cost ${cost} can be read as 1.234 or as 1234.`);
      }
    });

    it("imports a lines file exported from another purchase order", async () => {
      const source = await purchaseOrder();
      succeeded(
        await submit(source.id, {
          intent: "addLine",
          version: source.version,
          variantGid: RED,
          quantity: "4",
          unitCost: "0.7500",
        }),
      );
      const route = await import("../../../routes/app.purchase-orders_.$id_.csv");
      const exported = await (
        await route.loader({
          request: new Request(`https://app.example.test/app/purchase-orders/${source.id}/csv`),
          params: { id: source.id },
          context: {},
        } as unknown as LoaderFunctionArgs)
      ).text();
      const { supplierId } = await loadPurchaseOrder(dbA, source.id);
      const target = await createPurchaseOrderDraft(
        dbA,
        BUYER,
        { supplierId, locationGid: WAREHOUSE },
        { today: TODAY },
      );

      succeeded(await importLines(target.id, "1", exported));

      expect(await linesOf(target.id)).toEqual(await linesOf(source.id));
    });

    it("says which filled columns of a lines file were not read", async () => {
      const po = await purchaseOrder();
      const file = (values: string) => `SKU,Quantity,Unit cost,Discount %,Tax %,Tax amount,Note\nW-RED,1,2,${values}\n`;
      const all = succeeded(await importLines(po.id, po.version, file('2.5,8.875,0.18,"fragile, top"')));
      expect(all.notice).toBe(
        "1 row imported: 1 product added. Discount %, Tax % and Note were in the file but not read. Enter them on the lines.",
      );
      const again = async (values: string) =>
        succeeded(await importLines(po.id, (await current(po.id)).version, file(values))).notice;
      expect(await again("0,0.00,0,")).not.toContain("not read");
      expect(await again("0,0,0,fragile")).toContain("Note was in the file but not read. Enter it on the lines.");
    });

    it("adds nothing when any row has a problem, and says which rows", async () => {
      const po = await purchaseOrder();
      const before = await linesOf(po.id);

      const result = failed(
        await importLines(
          po.id,
          po.version,
          [
            "SKU,Barcode,Variant ID,Quantity,Unit cost",
            "W-RED,,,2,",
            "W-RED,,,-1,",
            "W-RED,,,1.5,",
            "W-RED,,,1e3,",
            "W-RED,,,2,12.34567",
            "W-RED,,,2,-1",
            "NOPE,,,1,",
            ",,abc,1,",
            ",,901,1,",
            ",,,1,",
          ].join("\n"),
        ),
      );

      expect(result.error).toBe(
        [
          "Nothing was imported.",
          "Row 3: the quantity must be a whole number from 1 to 1,000,000.",
          "Row 4: the quantity must be a whole number from 1 to 1,000,000.",
          "Row 5: the quantity must be a whole number from 1 to 1,000,000.",
          "Row 6: the unit cost must be a number such as 12.50, with at most 4 decimals.",
          "Row 7: the unit cost must be a number such as 12.50, with at most 4 decimals.",
          'Row 9: "abc" is not a Shopify variant ID.',
          "Row 11: give a SKU, barcode or variant ID.",
        ].join(" "),
      );

      const lookups = failed(
        await importLines(
          po.id,
          po.version,
          ["SKU,Variant ID,Quantity", "NOPE,,1", ",901,1", "W-RED,,1"].join("\n"),
        ),
      );
      expect(lookups.error).toBe(
        "Nothing was imported. Row 2: no product has SKU NOPE. Row 3: no product in this store has variant ID 901.",
      );
      expect(await linesOf(po.id)).toEqual(before);
      expect((await current(po.id)).version).toBe(po.version);
    });

    it.each([
      [
        "a cost cut in two by its decimal comma",
        "SKU,Quantity,Unit cost\nW-RED,2,3,50\n",
        "Row 2: there are more values than headings.",
      ],
      [
        "costs in another currency than the order",
        "SKU,Quantity,Currency,Unit cost\nW-RED,2,EUR,12.50\n",
        "Row 2: the cost is in EUR, but USD is used here.",
      ],
      [
        "a cost per case beside a cost per unit",
        "SKU,Quantity,Cost,Unit cost\nW-RED,2,48.00,4.00\n",
        'Row 2: "Cost" says 48.00 and "Unit cost" says 4.00.',
      ],
      [
        "SKUs sorted apart from their barcodes",
        "SKU,Barcode,Quantity\nW-RED,0123456789012,2\n",
        "Row 2: barcode 0123456789012 and SKU W-RED are different products.",
      ],
      [
        "SKUs sorted apart from their variant IDs",
        "SKU,Variant ID,Quantity\nW-RED,201,2\n",
        "Row 2: variant ID 201 and SKU W-RED are different products.",
      ],
      [
        "a stray quote mark that runs rows together",
        'SKU,Product,Quantity\nW-BLUE,"Mug,5\nW-RED,"Cup,4\n',
        'Row 2: a stray quote mark (") runs this row into the next ones.',
      ],
    ])("refuses %s", async (_, csv, problem) => {
      const po = await purchaseOrder();
      const before = await linesOf(po.id);
      const result = await importLines(po.id, po.version, csv);
      expect([result, await linesOf(po.id)]).toMatchObject([
        { ok: false, error: expect.stringContaining(problem) },
        before,
      ]);
    });

    it("says that a price column under another name was not read", async () => {
      const po = await purchaseOrder();
      const result = await importLines(po.id, po.version, "SKU,Quantity,Wholesale price\nW-RED,2,9.99\n");
      expect(succeeded(result).notice).toContain(
        'No Cost column was found, so "Wholesale price" was not read. Enter the unit costs on the lines.',
      );
    });

    it("asks for the variant ID when a SKU belongs to several products", async () => {
      const po = await purchaseOrder();
      const shopId = (await prisma.shop.findFirstOrThrow({ where: { myshopifyDomain: SHOP_A_DOMAIN } })).id;
      await prisma.shopifyVariantFact.create({
        data: {
          ...completeVariantData({ id: "203", shopId, productId: "101" }),
          title: "Green",
          sku: "W-RED",
        },
      });
      try {
        const result = failed(
          await importLines(po.id, po.version, "SKU,Quantity\nW-RED,1\n"),
        );
        expect(result.error).toBe(
          "Nothing was imported. Row 2: 2 products have SKU W-RED; use the variant ID instead.",
        );
      } finally {
        await prisma.shopifyVariantFact.deleteMany({
          where: { shopId, shopifyGid: "gid://shopify/ProductVariant/203" },
        });
      }
    });

    it("refuses a file it cannot read, a missing file and a stale page", async () => {
      const po = await purchaseOrder();
      const cases: Array<[string | null, string]> = [
        [null, "Choose a CSV file to import."],
        ["", "Choose a CSV file to import."],
        ["SKU,Unit cost\nW-RED,1\n", "The file needs a Quantity column."],
        ["Name,Quantity\nWidget,1\n", "The file needs a SKU, Barcode or Variant ID column."],
        ['SKU,Quantity\n"W-RED,1\n', "The file has a quoted value that never ends."],
        ["SKU,Quantity\n", "The file has no rows to import."],
        [
          "SKU,Quantity\nW-RED\u0000,1\n",
          "The file is not plain-text CSV. Save it as CSV UTF-8 and try again.",
        ],
        ["x".repeat(1_000_001), "The file is larger than 1 MB."],
      ];
      for (const [csv, message] of cases) {
        expect(failed(await importLines(po.id, po.version, csv)).error, message).toBe(message);
      }
      const stale = failed(await importLines(po.id, "99", "SKU,Quantity\nW-RED,1\n"));
      expect(stale.error).toBe(STALE_VERSION_MESSAGE);
      expect(await linesOf(po.id)).toHaveLength(1);
    });

    it("refuses an upload larger than the form allows before reading it", async () => {
      const po = await purchaseOrder();
      const route = await import("../../../routes/app.purchase-orders_.$id");
      const request = new Request(
        `https://app.example.test/app/purchase-orders/${po.id}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: "intent=importLines",
        },
      );
      // The tenant guard measures the body (app/services/upload-body-limit.test.ts
      // runs the real one); here it has found the form over the page's limit.
      requirePurchasingContext.mockRejectedValueOnce(
        new RequestBodyTooLargeError(),
      );
      const formData = vi.spyOn(request, "formData");

      const result = await route.action({
        request,
        params: { id: po.id },
        context: {},
      } as unknown as ActionFunctionArgs);

      expect(result).toEqual({
        ok: false,
        intent: "importLines",
        error: "The file is larger than 1 MB.",
        fieldErrors: {},
      });
      expect(formData).not.toHaveBeenCalled();
    });

    it("does not let another shop import into this shop's order or use its products", async () => {
      const po = await purchaseOrder();
      const intoOurs = failed(
        await importLines(po.id, po.version, "SKU,Quantity\nW-BLUE,1\n", shopB()),
      );
      expect(intoOurs.error).toBe("Purchase order was not found.");
      expect(await linesOf(po.id)).toEqual([
        { variant: BLUE, qty: 10, cost: "2.5000", manual: true },
      ]);
    });
  });

  describe("another shop", () => {
    it("cannot change, receive or reverse this shop's purchase order", async () => {
      const po = await purchaseOrder({ ordered: true });
      await receive(po.id, {
        idempotencyKey: "screens-tenant-1",
        [`accepted-${po.blueLineId}`]: "2",
      });
      const before = await current(po.id);
      const [receipt] = await prisma.purchaseOrderReceipt.findMany();

      const results = [
        await submit(
          po.id,
          { intent: "cancel", version: before.version },
          shopB(),
        ),
        await submit(
          po.id,
          {
            intent: "saveLine",
            version: before.version,
            lineId: po.blueLineId,
            quantity: "1",
          },
          shopB(),
        ),
        await submit(po.id, { intent: "duplicate" }, shopB()),
        await submit(
          po.id,
          { intent: "reverseReceipt", receiptId: receipt!.id },
          shopB(),
        ),
      ];
      const received = await receive(
        po.id,
        {
          idempotencyKey: "screens-tenant-2",
          [`accepted-${po.blueLineId}`]: "1",
        },
        stockOn(),
        shopB(),
      );

      for (const result of results) {
        expect(failed(result).error).toMatch(/was not found\.$/);
      }
      expect(received).toMatchObject({
        ok: false,
        error: "Purchase order was not found.",
      });
      expect(await current(po.id)).toEqual(before);
      expect(await prisma.purchaseOrderReceipt.count()).toBe(1);
      expect(await prisma.purchaseOrder.count()).toBe(1);
      expect(shopify.level(BLUE_ITEM, WAREHOUSE_NUMBER)).toBe(6);
    });

    it("cannot reverse a receipt through a different purchase order's page", async () => {
      const first = await purchaseOrder({ ordered: true });
      await receive(first.id, {
        idempotencyKey: "screens-other-po-1",
        [`accepted-${first.blueLineId}`]: "2",
      });
      const [receipt] = await prisma.purchaseOrderReceipt.findMany();
      const second = await createPurchaseOrderDraft(dbA, BUYER, {
        supplierId: (await prisma.supplier.findFirstOrThrow()).id,
        locationGid: WAREHOUSE,
      });

      const result = failed(
        await submit(second.id, {
          intent: "reverseReceipt",
          receiptId: receipt!.id,
        }),
      );

      expect(result.error).toBe("Receipt was not found.");
      expect(shopify.level(BLUE_ITEM, WAREHOUSE_NUMBER)).toBe(6);
    });

    it("is not offered this shop's products when searching", async () => {
      const mine = await searchVariants(dbA, "w-blue");
      const theirs = await searchVariants(dbB, "w-blue");

      expect(mine.variants.map((v) => v.variantGid)).toEqual([BLUE]);
      expect(theirs.variants.map((v) => v.variantGid)).toEqual([
        SHOP_B_VARIANT,
      ]);
    });
  });

  describe("product search", () => {
    it("finds products by name, SKU and barcode, exact codes first", async () => {
      const byName = await searchVariants(dbA, "widget");
      const byBarcode = await searchVariants(dbA, "0123456789012");
      const bySkuPart = await searchVariants(dbA, "W-");
      const limited = await searchVariants(dbA, "widget", 1);

      expect(byName.variants.map((v) => v.variantGid)).toEqual([BLUE, RED]);
      expect(byBarcode.variants.map((v) => v.variantGid)).toEqual([BLUE]);
      expect(bySkuPart.variants.map((v) => v.variantGid)).toEqual([BLUE, RED]);
      expect(limited).toMatchObject({ hasMore: true });
      expect(limited.variants).toHaveLength(1);
      expect(await searchVariants(dbA, "   ")).toEqual({
        variants: [],
        hasMore: false,
      });
      expect((await searchVariants(dbA, "100%")).variants).toEqual([]);
      // Typed text matches literally (SEC-28): no wildcards, no server error.
      expect((await searchVariants(dbA, "%")).variants).toEqual([]);
      expect((await searchVariants(dbA, "w_blue")).variants).toEqual([]);
      expect((await searchVariants(dbA, "widget\\")).variants).toEqual([]);
      // ...and a real "_" or "%" in the data is still found.
      await prisma.shopifyVariantFact.updateMany({
        where: { shopifyGid: RED },
        data: { sku: "W_RED%" },
      });
      try {
        expect((await searchVariants(dbA, "w_red%")).variants.map((v) => v.variantGid)).toEqual([RED]);
        expect((await searchVariants(dbA, "_red")).variants.map((v) => v.variantGid)).toEqual([RED]);
      } finally {
        await prisma.shopifyVariantFact.updateMany({
          where: { shopifyGid: RED },
          data: { sku: "W-RED" },
        });
      }
    });

    it("finds a product's variants when many other product names match too", async () => {
      // 201 products whose ids sort before the Widget's (an old cap of 200
      // matching products dropped it).
      const fillers = Array.from({ length: 201 }, (_, i) =>
        completeProductData({
          id: String(100000 + i),
          shopId: shopAId,
          title: `Widget filler ${i}`,
        }),
      );
      await prisma.shopifyProductFact.createMany({ data: fillers });
      try {
        const found = await searchVariants(dbA, "widget");
        expect(found.variants.map((v) => v.variantGid)).toEqual([BLUE, RED]);
      } finally {
        await prisma.shopifyProductFact.deleteMany({
          where: { id: { in: fillers.map((filler) => filler.id) } },
        });
      }
    });
  });

  describe("pages", () => {
    const loaderArgs = (path: string, params: Record<string, string> = {}) =>
      ({
        request: new Request(`https://app.example.test${path}`),
        params,
        context: {},
      }) as unknown as LoaderFunctionArgs;

    const actionArgs = (
      path: string,
      params: Record<string, string>,
      fields: Record<string, string>,
    ) =>
      ({
        request: new Request(`https://app.example.test${path}`, {
          method: "POST",
          body: new URLSearchParams(fields),
        }),
        params,
        context: {},
      }) as unknown as ActionFunctionArgs;

    it("lists purchase orders with totals, and says so when nothing matches", async () => {
      const po = await purchaseOrder({ ordered: true });
      const route = await import("../../../routes/app.purchase-orders");

      const data = await route.loader(loaderArgs("/app/purchase-orders"));
      const html = await renderRoute(route.default, data);
      const empty = await renderRoute(
        route.default,
        await route.loader(loaderArgs("/app/purchase-orders?q=nothing-here")),
      );

      expect(unsafeWirePaths(data)).toEqual([]);
      expect(html).toContain("PO-1001");
      expect(html).toContain(`href="/app/purchase-orders/${po.id}"`);
      expect(html).toContain("Acme Supply");
      expect(html).toContain("Warehouse");
      expect(html).toContain("$25.00");
      expect(html).toContain("0 of 10");
      expect(html).toContain("Open (1)");
      // Three counts lead the page, each opening its view.
      expect(html).toContain('href="/app/purchase-orders?view=incoming"');
      expect(html).toContain('href="/app/purchase-orders?view=overdue"');
      expect(html).toContain('href="/app/purchase-orders?view=draft"');
      expect(html).toContain("Incoming purchase orders: 1");
      expect(empty).toContain("No open purchase orders match “nothing-here”.");
      expect(html + empty).not.toMatch(/NaN|\[object Object\]|undefined/);
    });

    describe("purchase orders file", () => {
      const importFile = async (csv: string) => {
        const body = new FormData();
        body.set("ordersFile", new Blob([csv], { type: "text/csv" }), "orders.csv");
        const route = await import("../../../routes/app.purchase-orders");
        return route.action({
          request: new Request("https://app.example.test/app/purchase-orders", {
            method: "POST",
            body,
          }),
          params: {},
          context: {},
        } as unknown as ActionFunctionArgs);
      };
      const FILE = [
        "PO number,Supplier,Destination,SKU,Variant ID,Quantity,Unit cost,Expected date,Notes",
        "A-1,acme supply,warehouse,W-BLUE,,10,2.75,2026-12-01,First order",
        "A-1,Acme Supply,,,202,4,,,",
        "A-2,Acme Supply,Warehouse,W-RED,,3,1.10,,",
      ].join("\n");

      it.each([
        ["PO number,Supplier,Destination,SKU,Quantity\n1E+05,Acme Supply,Warehouse,W-RED,1\n", "Row 2: 1E+05 is a number"],
        [
          "PO number,Supplier,Destination,SKU,Quantity,Currency,Cost\nA-1,Acme Supply,Warehouse,W-RED,1,EUR,2\n",
          "Row 2: the cost is in EUR, but USD is used here.",
        ],
      ])("creates nothing from a file with a shortened PO number or costs in another currency", async (csv, problem) => {
        await createSupplier(dbA, BUYER, supplierProfile("Acme Supply"));
        expect(await importFile(csv)).toMatchObject({ ok: false, error: expect.stringContaining(problem) });
        expect(await prisma.purchaseOrder.count()).toBe(0);
      });

      it("keeps a shop with no plan on the list, says why and links to Billing", async () => {
        await createSupplier(dbA, BUYER, supplierProfile("Acme Supply"));
        const route = await import("../../../routes/app.purchase-orders");

        await withoutPlan(prisma, SHOP_A_DOMAIN, async () => {
          const refused = await importFile(FILE);
          const page = await renderRoute(
            route.default,
            await route.loader(loaderArgs("/app/purchase-orders")),
            refused,
          );

          expect(refused).toMatchObject({ ok: false, needsPlan: true });
          expect(page).toContain('heading="Purchase orders not imported"');
          expect(page).toContain('<s-link href="/app/billing">Open Billing</s-link>');
        });
        expect(await prisma.purchaseOrder.count()).toBe(0);
      });

      it("creates one draft per PO number, and none twice from the same file", async () => {
        await createSupplier(dbA, BUYER, supplierProfile("Acme Supply"));

        const first = await importFile(FILE);
        const again = await importFile(FILE);

        expect(first).toMatchObject({
          ok: true,
          notice:
            "2 draft purchase orders created: PO-1001 (A-1), PO-1002 (A-2). 1 line has no cost yet.",
        });
        expect(again).toMatchObject({
          ok: true,
          notice:
            "0 draft purchase orders created; 2 already imported earlier: PO-1001 (A-1), PO-1002 (A-2).",
        });
        const orders = await prisma.purchaseOrder.findMany({
          orderBy: { poNumber: "asc" },
          include: { lineItems: { orderBy: { shopifyVariantId: "asc" } } },
        });
        expect(orders).toHaveLength(2);
        expect(orders[0]).toMatchObject({
          poNumber: "PO-1001",
          status: "DRAFT",
          locationId: WAREHOUSE,
          notes: "First order",
          supplierOrderNumber: "A-1",
        });
        expect(orders[1]).toMatchObject({ supplierOrderNumber: "A-2" });
        expect(orders[0]!.expectedOn?.toISOString()).toBe("2026-12-01T00:00:00.000Z");
        expect(
          orders[0]!.lineItems.map((l) => [l.shopifyVariantId, l.orderedQty, l.unitCost.toString()]),
        ).toEqual([
          [BLUE, 10, "2.75"],
          [RED, 4, "0"],
        ]);
        expect(orders[1]!.lineItems.map((l) => [l.shopifyVariantId, l.orderedQty])).toEqual([
          [RED, 3],
        ]);
        const created = await prisma.purchasingEvent.findFirst({
          where: { subjectId: orders[0]!.id, action: "purchase_order.created" },
        });
        expect(created?.details).toMatchObject({ source: "file_import" });
      });

      it("creates nothing when any row has a problem, and lists the rows", async () => {
        await createSupplier(dbA, BUYER, supplierProfile("Acme Supply"));
        await createSupplier(dbB, BUYER, supplierProfile("Shop B Supply"));

        const result = await importFile(
          [
            "PO number,Supplier,Destination,SKU,Quantity",
            "A-1,Acme Supply,Warehouse,W-BLUE,1",
            "A-1,Other Supply,Warehouse,W-RED,1",
            "A-2,Shop B Supply,,W-BLUE,1",
            "A-3,Acme Supply,Back room,W-BLUE,1",
            "A-4,Acme Supply,,W-BLUE,1",
            "A-4,Acme Supply,,W-BLUE,2",
            "A-5,Acme Supply,,W-BLUE,0",
          ].join("\n"),
        );
        const noOrderColumn = await importFile("Supplier,SKU,Quantity\nAcme Supply,W-BLUE,1");

        expect(result).toMatchObject({
          ok: false,
          error:
            "Nothing was imported. Row 8: the quantity must be a whole number from 1 to 1,000,000.",
        });
        const fixedQuantity = await importFile(
          [
            "PO number,Supplier,Destination,SKU,Quantity",
            "A-1,Acme Supply,Warehouse,W-BLUE,1",
            "A-1,Other Supply,Warehouse,W-RED,1",
            "A-2,Shop B Supply,,W-BLUE,1",
            "A-3,Acme Supply,Back room,W-BLUE,1",
            "A-4,Acme Supply,,W-BLUE,1",
            "A-4,Acme Supply,,W-BLUE,2",
          ].join("\n"),
        );
        expect(fixedQuantity).toMatchObject({
          ok: false,
          error:
            "Nothing was imported. Row 3: PO A-1 has a different supplier from row 2. " +
            'Row 4: no active supplier is named "Shop B Supply". Add it first, or fix the name. ' +
            'Row 5: no active location is named "Back room". ' +
            "Row 7: the same product as row 6 on PO A-4.",
        });
        expect(noOrderColumn).toMatchObject({ ok: false, error: "The file needs a PO number column." });
        expect(await prisma.purchaseOrder.count()).toBe(0);
      });

      it("adds only the new orders from an edited file, matching PO numbers in any case (R273-1)", async () => {
        await createSupplier(dbA, BUYER, supplierProfile("Acme Supply"));
        await importFile(FILE);

        const edited = await importFile(
          [
            FILE,
            "A-3,Acme Supply,Warehouse,W-BLUE,,5,,,",
            "a-3,Acme Supply,,,202,1,,,",
          ].join("\n"),
        );

        expect(edited).toMatchObject({
          ok: true,
          notice:
            "1 draft purchase order created; 2 already imported earlier: " +
            "PO-1001 (A-1), PO-1002 (A-2), PO-1003 (A-3). 2 lines have no cost yet.",
        });
        const orders = await prisma.purchaseOrder.findMany({
          orderBy: { poNumber: "asc" },
          include: { lineItems: { orderBy: { shopifyVariantId: "asc" } } },
        });
        expect(orders.map((order) => [order.poNumber, order.supplierOrderNumber])).toEqual([
          ["PO-1001", "A-1"],
          ["PO-1002", "A-2"],
          ["PO-1003", "A-3"],
        ]);
        expect(orders[2]!.lineItems.map((l) => [l.shopifyVariantId, l.orderedQty])).toEqual([
          [BLUE, 5],
          [RED, 1],
        ]);
      });

      it("refuses rows of one order that disagree on the expected date or notes (R273-3)", async () => {
        await createSupplier(dbA, BUYER, supplierProfile("Acme Supply"));

        const result = await importFile(
          [
            "PO number,Supplier,Destination,SKU,Quantity,Expected date,Notes",
            "B-1,Acme Supply,Warehouse,W-BLUE,1,2026-12-01,Fragile",
            "B-1,Acme Supply,Warehouse,W-RED,1,2027-01-15,Deliver to dock B",
            "B-2,Acme Supply,Warehouse,W-BLUE,1,2026-12-01,Fragile",
            "B-2,Acme Supply,Warehouse,W-RED,1,,",
          ].join("\n"),
        );

        expect(result).toMatchObject({
          ok: false,
          error:
            "Nothing was imported. Row 3: PO B-1 has a different expected date from row 2. " +
            "Row 3: PO B-1 has different notes from row 2.",
        });
        expect(await prisma.purchaseOrder.count()).toBe(0);
      });

      it("says which orders exist when one fails part way, and finishes on the next import (R273-2)", async () => {
        await createSupplier(dbA, BUYER, supplierProfile("Acme Supply"));
        const failSecond = new Proxy(dbA, {
          get(target, property, receiver) {
            const value = Reflect.get(target, property, receiver);
            if (property !== "$transaction") return value;
            return async (...args: unknown[]) => {
              if ((await prisma.purchaseOrder.count()) > 0) {
                throw invalidInput("Several purchase orders were being created at once. Try again.");
              }
              return (value as (...a: unknown[]) => unknown).apply(target, args);
            };
          },
        });

        const failed = importPurchaseOrders(failSecond, BUYER, FILE, { today: TODAY });

        await expect(failed).rejects.toThrow(
          "1 of 2 purchase orders are in ProPo (PO-1001 (A-1)), then this stopped: " +
            "Several purchase orders were being created at once. Try again. " +
            "Fix that and import the file again to add the rest; the orders already in ProPo are not made again.",
        );
        expect(await importFile(FILE)).toMatchObject({
          ok: true,
          notice:
            "1 draft purchase order created; 1 already imported earlier: PO-1001 (A-1), PO-1002 (A-2).",
        });
        expect(await prisma.purchaseOrder.count()).toBe(2);
      });
    });

    it("shows a shop with no purchase orders how to make its first one", async () => {
      const route = await import("../../../routes/app.purchase-orders");

      const noSupplier = await renderRoute(
        route.default,
        await route.loader(loaderArgs("/app/purchase-orders")),
      );
      await createSupplier(dbA, BUYER, supplierProfile("Acme Supply"));
      const withSupplier = await renderRoute(
        route.default,
        await route.loader(loaderArgs("/app/purchase-orders")),
      );
      const searched = await renderRoute(
        route.default,
        await route.loader(loaderArgs("/app/purchase-orders?q=acme")),
      );

      expect(noSupplier).toContain("Make your first purchase order");
      expect(noSupplier).not.toContain("Overdue purchase orders");
      expect(noSupplier).toContain('href="/app/suppliers/new"');
      expect(noSupplier).not.toContain('href="/app/replenishment/live"');
      expect(withSupplier).toContain('href="/app/replenishment/live"');
      expect(withSupplier).not.toContain('href="/app/suppliers/new"');
      expect(searched).not.toContain("Make your first purchase order");
      expect(searched).toContain("No open purchase orders match “acme”.");
    });

    it("keeps the first-order steps away once the shop has any purchase order", async () => {
      await purchaseOrder();
      const route = await import("../../../routes/app.purchase-orders");

      const cancelledView = await renderRoute(
        route.default,
        await route.loader(loaderArgs("/app/purchase-orders?view=cancelled")),
      );

      expect(cancelledView).not.toContain("Make your first purchase order");
      expect(cancelledView).toContain("No cancelled purchase orders.");
    });

    it("shows the result of an import next to the import form, not at the top of the page", async () => {
      await purchaseOrder();
      const route = await import("../../../routes/app.purchase-orders");

      const html = await renderRoute(
        route.default,
        await route.loader(loaderArgs("/app/purchase-orders")),
        { ok: true, notice: "1 draft purchase order created: PO-1001 (A-1)." },
      );

      const notice = html.indexOf("1 draft purchase order created");
      expect(notice).toBeGreaterThan(html.indexOf("Import purchase orders"));
      expect(notice).toBeLessThan(html.indexOf("Purchase orders file"));
    });

    it("warns on a draft when its products are already on another open order", async () => {
      const ordered = await purchaseOrder({ ordered: true });
      const draft = await purchaseOrder({ supplier: "Draft Supply" });
      const route = await import("../../../routes/app.purchase-orders_.$id");

      const view = await getPurchaseOrderView(dbA, draft.id);
      const html = await renderRoute(
        route.default,
        await route.loader(loaderArgs(`/app/purchase-orders/${draft.id}`, { id: draft.id })),
      );
      const orderedView = await getPurchaseOrderView(dbA, ordered.id);

      expect(view.alsoOnOpenOrders).toEqual([
        {
          variantGid: BLUE,
          name: expect.any(String),
          orders: [
            {
              id: ordered.id,
              poNumber: "PO-1001",
              status: "ORDERED",
              supplierName: "Acme Supply",
              remainingQty: 10,
            },
          ],
        },
      ]);
      expect(html).toContain("Already on another open order");
      expect(html).toContain(`href="/app/purchase-orders/${ordered.id}"`);
      expect(html).toContain("10 still to come");
      // Once placed, an order no longer warns about the others.
      expect(orderedView.alsoOnOpenOrders).toEqual([]);
    });

    it("does not warn about orders that are received, cancelled and archived, or another shop's", async () => {
      const received = await purchaseOrder({ ordered: true });
      expect(
        await receive(received.id, {
          idempotencyKey: "duplicate-warning-received",
          [`accepted-${received.blueLineId}`]: "10",
        }),
      ).toMatchObject({ ok: true });
      const cancelled = await purchaseOrder({ ordered: true, supplier: "Cancelled Supply" });
      await transitionPurchaseOrder(dbA, BUYER, cancelled.id, Number(cancelled.version), "cancel", {
        today: TODAY,
      });
      // Only a finished order can be archived; the cancelled one is.
      const afterCancel = await current(cancelled.id);
      await transitionPurchaseOrder(dbA, BUYER, cancelled.id, Number(afterCancel.version), "archive", {
        today: TODAY,
      });
      const supplierB = await createSupplier(dbB, BUYER, supplierProfile("Shop B Supply"));
      await createPurchaseOrderDraft(
        dbB,
        BUYER,
        {
          supplierId: supplierB.id,
          locationGid: "gid://shopify/Location/411",
          lines: [{ variantGid: SHOP_B_VARIANT, quantity: 3, unitCost: new Prisma.Decimal("1") }],
        },
        { today: TODAY },
      );
      const draft = await purchaseOrder({ supplier: "Draft Supply" });

      expect((await getPurchaseOrderView(dbA, draft.id)).alsoOnOpenOrders).toEqual([]);
    });

    it("shows an order with exact money, its history and the actions its status allows", async () => {
      const po = await purchaseOrder();
      succeeded(
        await submit(po.id, {
          intent: "saveCharges",
          version: po.version,
          chargeCount: "1",
          landedCostMethod: "COST",
          "charge-kind-0": "SHIPPING",
          "charge-amount-0": "10.05",
          "charge-allocate-0": "on",
        }),
      );
      const route = await import("../../../routes/app.purchase-orders_.$id");

      const data = await route.loader(
        loaderArgs(`/app/purchase-orders/${po.id}?find=widget`, { id: po.id }),
      );
      const html = await renderRoute(route.default, data);

      expect(unsafeWirePaths(data)).toEqual([]);
      expect(html).toContain("Purchase order PO-1001");
      expect(html).toContain("Widget - Blue");
      expect(html).toContain("$2.50");
      // 2.50 + 10.05 / 10 = 3.505: shown to four places, never as a float.
      expect(html).toContain("$3.505");
      expect(html).toContain("$35.05");
      expect(html).toContain("Draft created with 1 line.");
      expect(html).toContain("Charges changed.");
      expect(html).toContain("Mark as ordered");
      expect(html).toContain(
        `href="/app/purchase-orders/${po.id}?confirm=delete"`,
      );
      expect(html).not.toContain("Receive delivery");
      expect(html).toContain("Widget - Red");
      expect(html).toContain("On this order");
      expect(html).toMatch(
        /<form method="post"[^>]*encType="multipart\/form-data"[^>]*><input type="hidden" name="intent" value="importLines"\/>.*?name="linesFile"/s,
      );
      expect(html).not.toMatch(/NaN|\[object Object\]|undefined/);
    });

    it('shows "No cost" in the margin column for a line with no cost, then the margin once costed', async () => {
      const po = await purchaseOrder();
      const route = await import("../../../routes/app.purchase-orders_.$id");
      const render = async () =>
        renderRoute(
          route.default,
          await route.loader(loaderArgs(`/app/purchase-orders/${po.id}`, { id: po.id })),
        );
      await prisma.pOLineItem.update({
        where: { id: po.blueLineId },
        data: {
          unitCost: new Prisma.Decimal("0"),
          manualCostOverride: false,
          retailPrice: new Prisma.Decimal("20.00"),
        },
      });
      const uncosted = await render();
      expect(uncosted).toContain("No cost on file");
      expect(uncosted).toMatch(/>No cost</);
      expect(uncosted).not.toMatch(/>100%</);

      await prisma.pOLineItem.update({
        where: { id: po.blueLineId },
        data: { unitCost: new Prisma.Decimal("5.00"), manualCostOverride: true },
      });
      const costed = await render();
      expect(costed).toContain("<s-table-cell>75%</s-table-cell>");
      expect(costed).not.toMatch(/>No cost</);
    });

    it("says units were not delivered once an order is closed short", async () => {
      const po = await purchaseOrder({ ordered: true });
      await receive(po.id, {
        idempotencyKey: "screens-short",
        [`accepted-${po.blueLineId}`]: "6",
      });
      const route = await import("../../../routes/app.purchase-orders_.$id");
      const path = `/app/purchase-orders/${po.id}`;
      const load = () => route.loader(loaderArgs(path, { id: po.id }));
      const open = await load();
      const closed = await route.action(
        actionArgs(path, { id: po.id }, { intent: "close", version: String(open.order.version) }),
      );

      const before = await renderRoute(route.default, open);
      const after = await renderRoute(route.default, await load());

      expect(closed).toMatchObject({ ok: true });
      expect(before).toContain("6 of 10 units received, 4 still to come.");
      expect(before).not.toContain("Total ordered");
      expect(after).toContain("6 of 10 units received, 4 not delivered.");
      expect(after).not.toContain("till to come on this order");
      expect(after).toContain("Total ordered");
      expect(after).toContain("The value of everything ordered, including 4 units not delivered.");
    });

    it("asks before cancelling, and shows a refused action in a critical banner", async () => {
      const po = await purchaseOrder();
      const route = await import("../../../routes/app.purchase-orders_.$id");
      const path = `/app/purchase-orders/${po.id}`;

      const confirming = await renderRoute(
        route.default,
        await route.loader(loaderArgs(path, { id: po.id })),
        undefined,
        "?confirm=cancel",
      );
      const refused = await route.action(
        actionArgs(
          path,
          { id: po.id },
          { intent: "close", version: po.version },
        ),
      );
      const withError = await renderRoute(
        route.default,
        await route.loader(loaderArgs(path, { id: po.id })),
        refused,
      );

      expect(confirming).toContain("Cancel this purchase order?");
      expect(confirming).toMatch(
        /<input type="hidden" name="intent" value="cancel"\/>/,
      );
      expect(withError).toMatch(
        /<s-banner tone="critical" heading="Purchase order not updated">.*Only partially or fully received purchase orders can be closed\..*<\/s-banner>/s,
      );
      expect(withError).not.toContain("Cancel this purchase order?");
    });

    it("answers 404 for a purchase order of another shop", async () => {
      const po = await purchaseOrder();
      requireAdminTenant.mockResolvedValue({ admin, db: dbB });
      requirePurchasingContext.mockResolvedValue(shopB());
      const detail = await import("../../../routes/app.purchase-orders_.$id");
      const receiving =
        await import("../../../routes/app.purchase-orders_.$id_.receive");
      const args = loaderArgs(`/app/purchase-orders/${po.id}`, { id: po.id });

      for (const loader of [detail.loader, receiving.loader]) {
        const response = await loader(args).then(
          () => null,
          (thrown: unknown) => thrown,
        );
        expect(response).toBeInstanceOf(Response);
        expect((response as Response).status).toBe(404);
      }
    });

    it("receiving page lists what is still expected and refuses while receiving is off", async () => {
      const po = await purchaseOrder({ ordered: true });
      const route =
        await import("../../../routes/app.purchase-orders_.$id_.receive");
      const path = `/app/purchase-orders/${po.id}/receive`;

      const data = await route.loader(loaderArgs(path, { id: po.id }));
      const html = await renderRoute(route.default, data);
      const result = await route.action(
        actionArgs(
          path,
          { id: po.id },
          {
            idempotencyKey: data.idempotencyKey,
            [`accepted-${po.blueLineId}`]: "10",
          },
        ),
      );
      const refused = await renderRoute(route.default, data, result);

      expect(unsafeWirePaths(data)).toEqual([]);
      expect(html).toContain("Receive PO-1001");
      expect(html).toContain("Widget - Blue");
      expect(html).toContain("Barcode 0123456789012");
      expect(html).toContain(`name="accepted-${po.blueLineId}" value=""`);
      expect(html).toContain("Fill in everything still expected");
      // A paying shop may receive extra units; only a lapsed one loses the
      // choice (R237-5).
      expect(html).toContain('name="allowOverReceipt"');
      expect(html).not.toContain(
        "Receiving more units than the order still expects needs an active plan.",
      );
      expect(html).toContain("Receiving is turned off for this store");
      expect(result).toMatchObject({ ok: false, error: RECEIVING_OFF_MESSAGE });
      expect(refused).toMatch(
        /<s-banner tone="critical" heading="Nothing was received">/,
      );
      expect(await prisma.purchaseOrderReceipt.count()).toBe(0);
    });

    it("receiving page explains why a draft cannot be received", async () => {
      const po = await purchaseOrder();
      const route =
        await import("../../../routes/app.purchase-orders_.$id_.receive");

      const html = await renderRoute(
        route.default,
        await route.loader(
          loaderArgs(`/app/purchase-orders/${po.id}/receive`, { id: po.id }),
        ),
      );

      expect(html).toContain(
        "Send this purchase order or mark it as ordered before receiving it.",
      );
      expect(html).not.toContain('name="idempotencyKey"');
    });

    it("warehouse lists only orders with units to receive, each linked to its receiving page", async () => {
      const po = await purchaseOrder({ ordered: true });
      const { supplierId } = await loadPurchaseOrder(dbA, po.id);
      await createPurchaseOrderDraft(
        dbA,
        BUYER,
        {
          supplierId,
          locationGid: WAREHOUSE,
          lines: [
            { variantGid: RED, quantity: 3, unitCost: new Prisma.Decimal("1") },
          ],
        },
        { today: TODAY },
      );
      const route = await import("../../../routes/app.warehouse");
      const page = async (path: string) => {
        const data = await route.loader(loaderArgs(path));
        expect(unsafeWirePaths(data)).toEqual([]);
        return { data, html: await renderRoute(route.default, data) };
      };

      const { data, html } = await page("/app/warehouse");
      const atWarehouse = await page(
        `/app/warehouse?location=${encodeURIComponent(WAREHOUSE)}&q=acme`,
      );
      // Another shop's location is not a filter this shop can use.
      const foreignLocation = await page(
        "/app/warehouse?location=gid%3A%2F%2Fshopify%2FLocation%2F411",
      );
      const noMatch = await page("/app/warehouse?q=nothing-here");

      expect(data.orders.map((order) => order.id)).toEqual([po.id]);
      expect(html).toContain("PO-1001");
      expect(html).not.toContain("PO-1002");
      expect(html).toContain(`href="/app/purchase-orders/${po.id}/receive"`);
      expect(html).toContain("10 units (0 of 10 received)");
      expect(html).toContain("Warehouse");
      expect(html).toContain("Receiving is turned off for this store");
      expect(atWarehouse.data.location).toBe(WAREHOUSE);
      expect(atWarehouse.data.orders).toHaveLength(1);
      expect(foreignLocation.data.location).toBe("");
      expect(foreignLocation.data.orders).toHaveLength(1);
      expect(noMatch.html).toContain("No incoming purchase orders match.");
      expect(html + noMatch.html).not.toMatch(/NaN|\[object Object\]|undefined/);

      requireAdminTenant.mockResolvedValue({ admin, db: dbB });
      const otherShop = await page("/app/warehouse");
      expect(otherShop.data.orders).toEqual([]);
      expect(otherShop.html).toContain("Nothing to receive");
      expect(otherShop.html).toContain(
        "Purchase orders appear here once they are sent to the supplier.",
      );
    });

    it("warehouse drops an order once everything on it is received", async () => {
      const po = await purchaseOrder({ ordered: true });
      const received = await receive(po.id, {
        idempotencyKey: "warehouse-full-receipt",
        [`accepted-${po.blueLineId}`]: "10",
      });
      const route = await import("../../../routes/app.warehouse");

      const data = await route.loader(loaderArgs("/app/warehouse"));

      expect(received).toMatchObject({ ok: true });
      expect((await current(po.id)).status).toBe("RECEIVED");
      expect(data.orders).toEqual([]);
    });

    it("dates a new order by the supplier's lead time when the form leaves the date empty", async () => {
      const route = await import("../../../routes/app.purchase-orders_.new");
      const path = "/app/purchase-orders/new";
      const withDefault = await createSupplier(dbA, BUYER, {
        ...supplierProfile("Acme Supply"),
        defaultLeadTimeDays: 7,
      });
      const measuredOnly = await createSupplier(
        dbA,
        BUYER,
        supplierProfile("Measured Supply"),
      );
      await prisma.supplier.update({
        where: { id: measuredOnly.id },
        data: { leadTimeDays: 4.2 },
      });
      const without = await createSupplier(
        dbA,
        BUYER,
        supplierProfile("No Lead Supply"),
      );
      const create = async (
        supplierId: string,
        creationKey: string,
        expectedOn = "",
      ) => {
        const result = await route.action(
          actionArgs(
            path,
            {},
            { supplierId, locationGid: WAREHOUSE, creationKey, expectedOn },
          ),
        );
        const id = (result as Response).headers.get("Location")!.split("/").pop()!;
        const po = await prisma.purchaseOrder.findUniqueOrThrow({ where: { id } });
        return formatCalendarDate(po.expectedOn);
      };
      const today = todayInTimeZone("America/New_York")!;
      const plus = (days: number) =>
        formatCalendarDate(
          new Date(Date.parse(`${today}T00:00:00Z`) + days * 86_400_000),
        );

      expect(await create(withDefault.id, "lead-default")).toBe(plus(7));
      expect(await create(measuredOnly.id, "lead-measured")).toBe(plus(5));
      expect(await create(without.id, "lead-none")).toBeNull();
      expect(await create(withDefault.id, "lead-explicit", "2026-12-24")).toBe(
        "2026-12-24",
      );
    });

    it("creates a draft from the new-order form and refuses a malformed one", async () => {
      const supplier = await createSupplier(
        dbA,
        BUYER,
        supplierProfile("Acme Supply"),
      );
      const route = await import("../../../routes/app.purchase-orders_.new");
      const path = "/app/purchase-orders/new";

      const page = await renderRoute(
        route.default,
        await route.loader(loaderArgs(path)),
      );
      const fields = {
        supplierId: supplier.id,
        locationGid: WAREHOUSE,
        creationKey: "screens-new-1",
      };
      const invalid = await route.action(
        actionArgs(path, {}, { ...fields, exchangeRate: "-1" }),
      );
      const created = await route.action(actionArgs(path, {}, fields));
      const again = await route.action(actionArgs(path, {}, fields));

      expect(page).toContain("Acme Supply (USD)");
      expect(page).toContain("Warehouse");
      expect(invalid).toMatchObject({
        ok: false,
        fieldErrors: { exchangeRate: expect.any(String) },
      });
      expect(created).toBeInstanceOf(Response);
      expect((again as Response).headers.get("Location")).toBe(
        (created as Response).headers.get("Location"),
      );
      expect(page).not.toContain(PLAN_REQUIRED_HEADING);
      expect(await prisma.purchaseOrder.count()).toBe(1);
    });

    it("tells a shop with no plan that changes are unavailable, refuses them, and still lets it receive an order already placed", async () => {
      const po = await purchaseOrder({ ordered: true });
      const { supplierId, poNumber } =
        await prisma.purchaseOrder.findUniqueOrThrow({ where: { id: po.id } });
      const newRoute = await import("../../../routes/app.purchase-orders_.new");
      const detailRoute =
        await import("../../../routes/app.purchase-orders_.$id");
      const receiveRoute =
        await import("../../../routes/app.purchase-orders_.$id_.receive");
      const params = { id: po.id };
      const newPath = "/app/purchase-orders/new";
      const detailPath = `/app/purchase-orders/${po.id}`;
      const receivePath = `${detailPath}/receive`;

      await withoutPlan(prisma, SHOP_A_DOMAIN, async () => {
        const pages = [
          await renderRoute(
            newRoute.default,
            await newRoute.loader(loaderArgs(newPath)),
          ),
          await renderRoute(
            detailRoute.default,
            await detailRoute.loader(loaderArgs(detailPath, params)),
          ),
          await renderRoute(
            receiveRoute.default,
            await receiveRoute.loader(loaderArgs(receivePath, params)),
          ),
        ];

        for (const page of pages) expect(page).toContain(PLAN_REQUIRED_HEADING);
        expect(pages[1]).toContain(`Purchase order ${poNumber}`);
        // The order is placed, so the banner says it can still be received
        // (owner decision 5).
        expect(pages[1]).toContain(
          "Deliveries on this order can still be received, and it can be cancelled.",
        );
        expect(pages[2]).toContain(
          "This order has been placed, so its deliveries can still be received.",
        );
        expect(pages[2]).not.toContain('name="allowOverReceipt"');
        expect(pages[2]).toContain(
          "Receiving more units than the order still expects needs an active plan.",
        );
        // Extra units are new work (R237-1).
        await expect(
          receiveRoute.action(
            actionArgs(receivePath, params, {
              idempotencyKey: "screens-no-plan-extra",
              [`accepted-${po.blueLineId}`]: "5000",
              allowOverReceipt: "on",
            }),
          ),
        ).rejects.toMatchObject({ status: 403 });
        // The new order page and the order's own page stay open and say why.
        const notCreated = await newRoute.action(
          actionArgs(
            newPath,
            {},
            {
              supplierId,
              locationGid: WAREHOUSE,
              creationKey: "screens-no-plan",
            },
          ),
        );
        expect(notCreated).toMatchObject({ ok: false, needsPlan: true });
        const newAfter = await renderRoute(
          newRoute.default,
          await newRoute.loader(loaderArgs(newPath)),
          notCreated,
        );
        expect(newAfter).toContain('heading="Purchase order not created"');
        expect(newAfter).toContain(
          '<s-link href="/app/billing">Open Billing</s-link>',
        );
        const refused = await detailRoute.action(
          actionArgs(detailPath, params, {
            intent: "saveDetails",
            version: po.version,
            notes: "changed without a plan",
          }),
        );
        expect(refused).toMatchObject({ ok: false, needsPlan: true });
        const after = await renderRoute(
          detailRoute.default,
          await detailRoute.loader(loaderArgs(detailPath, params)),
          refused,
        );
        expect(after).toContain(`Purchase order ${poNumber}`);
        expect(after).toContain('heading="Purchase order not updated"');
        expect(after).toContain(
          '<s-link href="/app/billing">Open Billing</s-link>',
        );
        const info = vi.spyOn(console, "info").mockImplementation(() => {});
        const received = await receiveRoute.action(
          actionArgs(receivePath, params, {
            idempotencyKey: "screens-no-plan-receipt",
            [`accepted-${po.blueLineId}`]: "1",
          }),
        );
        // Past the plan gate: the receiving write switch, off in this
        // test, is what answers.
        expect(received).toMatchObject({
          ok: false,
          error: RECEIVING_OFF_MESSAGE,
        });
        info.mockRestore();
      });

      expect(await prisma.purchaseOrder.count()).toBe(1);
      expect(await current(po.id)).toMatchObject({ version: po.version });
      expect(await prisma.purchaseOrderReceipt.count()).toBe(0);
    });

    it("lets a shop with no plan stop sending average costs to Shopify, but not start (R255-4)", async () => {
      const route = await import("../../../routes/app.average-costs");
      const path = "/app/average-costs";
      process.env.FEATURE_COST_SYNC = "true";
      try {
        await saveCostSyncSetting(dbA, true);
        await withoutPlan(prisma, SHOP_A_DOMAIN, async () => {
          const stopped = await route.action(actionArgs(path, {}, { intent: "sync-off" }));
          expect(stopped).toMatchObject({ ok: true });
          expect(await readCostSyncState(dbA)).toEqual({ available: true, enabled: false });

          for (const intent of ["sync-on", "send-now"]) {
            const refused = await route.action(actionArgs(path, {}, { intent }));
            expect(refused).toMatchObject({ ok: false, intent, needsPlan: true });
            const page = await renderRoute(
              route.default,
              { kind: "list", sync: await readCostSyncState(dbA), backlog: null, page: 1, pages: 1, total: 0, rows: [] },
              refused,
            );
            expect(page).toContain('heading="Costs not sent to Shopify"');
            expect(page).toContain('<s-link href="/app/billing">Open Billing</s-link>');
          }
          expect(await readCostSyncState(dbA)).toEqual({ available: true, enabled: false });
        });
      } finally {
        delete process.env.FEATURE_COST_SYNC;
        await saveCostSyncSetting(dbA, false);
      }
    });
  });

  describe("purchasing progress", () => {
    const orderStep = async (db: typeof dbA) =>
      (await loadSetupGuide(db)).steps.find((step) => step.id === "purchase_order");

    it("starts empty for a new shop", async () => {
      expect(await getPurchasingProgress(dbA)).toEqual({
        activeSuppliers: 0,
        latestDraftId: null,
        firstOrderPlaced: null,
        firstReceiptPosted: null,
      });
    });

    it("tracks the first order placed and the first delivery received", async () => {
      const draft = await purchaseOrder();
      const drafted = await getPurchasingProgress(dbA);
      expect(await orderStep(dbA)).toMatchObject({
        done: false,
        action: { href: `/app/purchase-orders/${draft.id}` },
      });
      expect(drafted).toMatchObject({
        activeSuppliers: 1,
        latestDraftId: draft.id,
        firstOrderPlaced: null,
        firstReceiptPosted: null,
      });

      await transitionPurchaseOrder(dbA, BUYER, draft.id, 1, "markSent", { today: TODAY });
      const sent = await getPurchasingProgress(dbA);
      expect(sent.latestDraftId).toBeNull();
      expect(sent.firstOrderPlaced?.purchaseOrderId).toBe(draft.id);
      expect(sent.firstOrderPlaced?.at).toBeInstanceOf(Date);
      expect(await orderStep(dbA)).toMatchObject({ done: true, action: null });

      const receipt = await receive(draft.id, {
        idempotencyKey: "progress-received-1",
        [`accepted-${draft.blueLineId}`]: "4",
      });
      expect(receipt).toMatchObject({ ok: true });
      const received = await getPurchasingProgress(dbA);
      expect(received.firstReceiptPosted?.purchaseOrderId).toBe(draft.id);
      expect(received.firstOrderPlaced).toEqual(sent.firstOrderPlaced);
    });

    it("does not count an order that only arrived with history, or another shop's orders", async () => {
      const supplier = await createSupplier(dbA, BUYER, supplierProfile("Acme Supply"));
      // An order brought over from elsewhere: already ordered, no "sent" or
      // "ordered" event recorded in ProPo.
      const imported = await dbA.purchaseOrder.create({
        data: {
          supplierId: supplier.id,
          locationId: WAREHOUSE,
          poNumber: "STOCKY-1",
          status: "ORDERED",
          orderedAt: new Date("2026-01-05T00:00:00Z"),
          lineItems: { create: [{ shopifyVariantId: BLUE, orderedQty: 2, unitCost: new Prisma.Decimal("3") }] },
        },
      });
      // Sending it again records "sent", but it was not placed in ProPo.
      await transitionPurchaseOrder(dbA, BUYER, imported.id, imported.version, "markSent", { today: TODAY });
      const supplierB = await createSupplier(dbB, BUYER, supplierProfile("Shop B Supply"));
      const draftB = await createPurchaseOrderDraft(
        dbB,
        BUYER,
        {
          supplierId: supplierB.id,
          locationGid: "gid://shopify/Location/411",
          lines: [{ variantGid: SHOP_B_VARIANT, quantity: 1, unitCost: new Prisma.Decimal("1") }],
        },
        { today: TODAY },
      );
      await transitionPurchaseOrder(dbB, BUYER, draftB.id, 1, "markOrdered", { today: TODAY });

      expect(await getPurchasingProgress(dbA)).toMatchObject({
        activeSuppliers: 1,
        latestDraftId: null,
        firstOrderPlaced: null,
      });
      expect(await orderStep(dbA)).toMatchObject({
        done: false,
        action: { href: "/app/purchase-orders/new" },
      });
      expect(await orderStep(dbB)).toMatchObject({ done: true });
      expect((await getPurchasingProgress(dbB)).firstOrderPlaced?.purchaseOrderId).toBe(draftB.id);
    });
  });

  describe("documents", () => {
    const loaderArgs = (path: string, params: Record<string, string> = {}) =>
      ({
        request: new Request(`https://app.example.test${path}`),
        params,
        context: {},
      }) as unknown as LoaderFunctionArgs;

    async function withShipping() {
      const po = await purchaseOrder();
      succeeded(
        await submit(po.id, {
          intent: "saveCharges",
          version: po.version,
          chargeCount: "1",
          landedCostMethod: "COST",
          "charge-kind-0": "SHIPPING",
          "charge-amount-0": "10.05",
          "charge-allocate-0": "on",
        }),
      );
      return current(po.id);
    }

    const view = (id: string) =>
      getPurchaseOrderView(dbA, id, { today: TODAY, shopCurrency: "USD" });

    it("answers each document as a download named by order number and version", async () => {
      const po = await purchaseOrder({ ordered: true });
      const routes = {
        pdf: await import("../../../routes/app.purchase-orders_.$id_.pdf"),
        receiver:
          await import("../../../routes/app.purchase-orders_.$id_.receiver"),
        csv: await import("../../../routes/app.purchase-orders_.$id_.csv"),
      };
      const args = (suffix: string) =>
        loaderArgs(`/app/purchase-orders/${po.id}/${suffix}`, { id: po.id });

      const pdf = await routes.pdf.loader(args("pdf"));
      const sheet = await routes.receiver.loader(args("receiver"));
      const csv = await routes.csv.loader(args("csv"));

      for (const response of [pdf, sheet]) {
        expect(response.headers.get("Content-Type")).toBe("application/pdf");
        const bytes = new Uint8Array(await response.arrayBuffer());
        expect(new TextDecoder().decode(bytes.slice(0, 5))).toBe("%PDF-");
      }
      expect(pdf.headers.get("Content-Disposition")).toBe(
        'inline; filename="PO-1001-v1.pdf"',
      );
      expect(sheet.headers.get("Content-Disposition")).toBe(
        'inline; filename="PO-1001-receiving-v1.pdf"',
      );
      expect(csv.headers.get("Content-Type")).toBe("text/csv; charset=utf-8");
      expect(csv.headers.get("Content-Disposition")).toBe(
        'attachment; filename="PO-1001-lines-v1.csv"',
      );
      const rows = (await csv.text()).split("\r\n");
      expect(rows[0]).toBe(
        "PO number,Product,Variant ID,SKU,Supplier SKU,Barcode,Ordered,Cancelled,Received,Still expected,Currency,Unit cost,Discount %,Tax %,Net amount,Tax amount,Landed unit cost,Retail price,Note",
      );
      expect(rows[1]).toMatch(
        new RegExp(
          `^PO-1001,Widget - Blue,${BLUE},W-BLUE,,0123456789012,10,0,0,10,USD,2\\.5000,0,0,25\\.00,0\\.00,2\\.5000,`,
        ),
      );

      requireAdminTenant.mockResolvedValue({ admin, db: dbB });
      for (const [name, loader] of [
        ["pdf", routes.pdf.loader],
        ["receiver", routes.receiver.loader],
        ["csv", routes.csv.loader],
      ] as const) {
        const thrown = await loader(args(name)).then(
          () => null,
          (error: unknown) => error,
        );
        expect(thrown, name).toBeInstanceOf(Response);
        expect((thrown as Response).status, name).toBe(404);
      }
    });

    it("puts costs, charges and terms on the supplier PDF and leaves costs off the receiving sheet", async () => {
      const po = await withShipping();
      const order = await view(po.id);

      const supplierCopy = documentText(
        purchaseOrderDocument(reactPdf, order, "Cellar & Co"),
      );
      const sheet = documentText(
        receivingSheetDocument(reactPdf, order, "USD"),
      ).join("\n");

      expect(supplierCopy).toEqual(
        expect.arrayContaining([
          "Purchase order PO-1001",
          "Acme Supply",
          "orders@acme.example",
          "Cellar & Co",
          "Widget - Blue",
          "SKU W-BLUE",
          "10",
          "$2.50",
          "$25.00",
          "Shipping",
          "$10.05",
          "Total (USD)",
          "$35.05",
        ]),
      );
      expect(supplierCopy.join("\n")).not.toMatch(/NaN|undefined|null/);
      expect(sheet).toContain("Receiving sheet PO-1001");
      expect(sheet).toContain("Widget - Blue");
      expect(sheet).toContain("0123456789012");
      expect(sheet).not.toContain("$2.50");
      expect(sheet).not.toContain("$25.00");
      expect(sheet).not.toContain("$35.05");
      expect(sheet).not.toContain("$10.05");
      expect(sheet).not.toMatch(/NaN|undefined|null/);
    });

    it("drafts the supplier email with the order and keeps long orders within a link's length", async () => {
      const po = await purchaseOrder({ ordered: true });
      const order = await view(po.id);

      const href = supplierEmailHref(order, "Cellar & Co")!;
      const url = new URL(href);
      const many = supplierEmailHref(
        {
          ...order,
          lines: Array.from({ length: 300 }, (_, index) => ({
            ...order.lines[0]!,
            id: `line-${index}`,
            name: `Widget number ${index} with a fairly long product name`,
          })),
        },
        "Cellar & Co",
      )!;
      const manyBody = new URL(many).searchParams.get("body")!;

      expect(url.protocol).toBe("mailto:");
      expect(url.pathname).toBe("orders@acme.example");
      expect(url.searchParams.get("subject")).toBe(
        "Purchase order PO-1001 from Cellar & Co",
      );
      expect(url.searchParams.get("body")).toContain("- 10 × Widget - Blue");
      expect(url.searchParams.get("body")).toContain("Total: $25.00");
      expect(url.searchParams.get("body")).toMatch(/Thank you,\nCellar & Co$/);
      expect(many.length).toBeLessThanOrEqual(2_000);
      expect(manyBody).toMatch(/- and \d+ more lines; see the attached PDF/);
      expect(manyBody).toContain("Total: $");
      expect(
        supplierEmailHref(
          { ...order, supplier: { ...order.supplier, contactEmail: null } },
          "Cellar & Co",
        ),
      ).toBeNull();
    });

    it("offers the documents and the email on the order page, and an export on the list", async () => {
      const po = await purchaseOrder({ ordered: true });
      const detail = await import("../../../routes/app.purchase-orders_.$id");
      const list = await import("../../../routes/app.purchase-orders");

      const data = await detail.loader(
        loaderArgs(`/app/purchase-orders/${po.id}`, { id: po.id }),
      );
      const page = await renderRoute(detail.default, data);
      const listPage = await renderRoute(
        list.default,
        await list.loader(loaderArgs("/app/purchase-orders?view=open&q=acme")),
      );

      expect(data).toMatchObject({ pdfParts: 1 });
      expect(page).toContain(`href="/app/purchase-orders/${po.id}/pdf"`);
      expect(page).toContain(`href="/app/purchase-orders/${po.id}/receiver"`);
      expect(page).toContain("Purchase order (PDF)");
      expect(page).toContain("Receiving sheet (PDF, no costs)");
      expect(page).toContain("Attach the PDF");
      expect(page).toContain(`href="/app/purchase-orders/${po.id}/csv"`);
      expect(page).toContain('href="mailto:orders@acme.example?subject=');
      expect(page).toContain("Email to Acme Supply");
      expect(listPage).toContain(
        'href="/app/purchase-orders/export?view=open&amp;q=acme"',
      );
      expect(listPage).toContain("Export matching purchase orders (CSV)");

      // An order too long for one PDF gets a link for each part.
      const longPage = await renderRoute(detail.default, {
        ...data,
        pdfParts: 3,
      });
      for (const part of [1, 2, 3]) {
        expect(longPage).toContain(
          `href="/app/purchase-orders/${po.id}/pdf?part=${part}"`,
        );
        expect(longPage).toContain(
          `href="/app/purchase-orders/${po.id}/receiver?part=${part}"`,
        );
        expect(longPage).toContain(`Purchase order, part ${part} of 3 (PDF)`);
        expect(longPage).toContain(
          `Receiving sheet, part ${part} of 3 (PDF, no costs)`,
        );
      }
      expect(longPage).not.toContain("part=4");
      expect(longPage).not.toContain(
        `href="/app/purchase-orders/${po.id}/pdf"`,
      );
      expect(longPage).toContain("Attach all 3 parts of the PDF");
    });

    it("exports a list view newest first, in batches, and only this shop's orders", async () => {
      const first = await purchaseOrder({ ordered: true });
      const { supplierId } = await loadPurchaseOrder(dbA, first.id);
      for (const key of ["second", "third"]) {
        await createPurchaseOrderDraft(
          dbA,
          BUYER,
          {
            supplierId,
            locationGid: WAREHOUSE,
            creationKey: `export-${key}`,
            lines: [
              { variantGid: RED, quantity: 2, unitCost: new Prisma.Decimal("1.25") },
            ],
          },
          { today: TODAY },
        );
      }
      const route = await import("../../../routes/app.purchase-orders_.export");

      const capped = await exportPurchaseOrders(dbA, {
        view: "all",
        limit: 2,
        batchSize: 1,
      });
      const whole = await exportPurchaseOrders(dbA, { view: "all", batchSize: 2 });
      const response = await route.loader(
        loaderArgs("/app/purchase-orders/export?view=incoming"),
      );
      const rows = (await response.text()).trimEnd().split("\r\n");
      requireAdminTenant.mockResolvedValue({ admin, db: dbB });
      const otherShop = await (
        await route.loader(loaderArgs("/app/purchase-orders/export?view=all"))
      ).text();

      expect(capped.items.map((item) => item.poNumber)).toEqual([
        "PO-1003",
        "PO-1002",
      ]);
      expect(capped.truncated).toBe(true);
      expect(whole.items.map((item) => item.poNumber)).toEqual([
        "PO-1003",
        "PO-1002",
        "PO-1001",
      ]);
      expect(whole.truncated).toBe(false);
      expect(response.headers.get("Content-Disposition")).toEqual(
        expect.stringMatching(/^attachment; filename="purchase-orders-incoming-\d{4}-\d{2}-\d{2}\.csv"$/),
      );
      expect(rows).toHaveLength(2);
      expect(rows[1]).toMatch(
        /^PO-1001,Ordered,No,Acme Supply,Warehouse,,No,10,0,10,USD,25\.00,/,
      );
      expect(otherShop.trimEnd().split("\r\n")).toHaveLength(1);
    });
  });

  /** What the order page shows beside each line and about the supplier. */
  describe("order page", () => {
    const observed = {
      existenceState: "LIVE",
      existenceKind: "LIVE_FULL_SYNC_PRESENT",
      existenceObservedAt: new Date("2026-11-01T00:00:00Z"),
      sourceKind: "FULL_SYNC",
    } as const;

    beforeAll(async () => {
      await prisma.shopifyLocationFact.create({
        data: {
          ...completeLocationData({ id: "402", shopId: shopAId }),
          name: "Store",
        },
      });
      await prisma.shopifyProductFact.updateMany({
        where: { shopId: shopAId },
        data: { featuredMediaUrl: "https://cdn.example.test/widget.png" },
      });
      await prisma.shopifyInventoryLevelFact.createMany({
        data: [
          ["level-1", "301", "401", 4],
          ["level-2", "301", "402", 8],
        ].map(([id, itemId, locationId, available]) =>
          completeInventoryLevelData({
            id: String(id),
            shopId: shopAId,
            itemId: String(itemId),
            locationId: String(locationId),
            available: Number(available),
          }),
        ),
      });
      // 15 Blue sold ten days ago; the shop is new, so 60 days are covered
      // from the import window before its install.
      const soldAt = new Date(Date.now() - 10 * 86_400_000);
      const order = "gid://shopify/Order/701";
      await prisma.shopifyOrderFact.create({
        data: {
          shopId: shopAId,
          shopifyGid: order,
          name: "#701",
          processedAt: soldAt,
          processedAtShopify: soldAt.toISOString(),
          shopifyUpdatedAt: soldAt,
          closed: false,
          edited: false,
          test: false,
          confirmed: true,
          shopCurrencyCode: "USD",
          taxesIncluded: false,
          accessScopeSnapshot: ["read_orders"],
          ...observed,
        },
      });
      await prisma.shopifyOrderLineFact.create({
        data: {
          shopId: shopAId,
          shopifyGid: "gid://shopify/LineItem/70101",
          shopifyOrderGid: order,
          quantity: 15,
          currentQuantity: 15,
          refundableQuantity: 15,
          isGiftCard: false,
          title: "Widget",
          variantGidAtSale: BLUE,
          productGidAtSale: "gid://shopify/Product/101",
          orderProcessedAt: soldAt,
          orderTest: false,
          orderShopCurrencyCode: "USD",
          accessScopeSnapshot: ["read_orders"],
          ...observed,
        },
      });
      await prisma.shopifyOrderAgreementFact.create({
        data: {
          shopId: shopAId,
          shopifyGid: "gid://shopify/OrderAgreement/701",
          shopifyOrderGid: order,
          happenedAt: soldAt,
          agreementTypename: "OrderAgreement",
          reason: "ORDER",
          accessScopeSnapshot: ["read_orders"],
          ...observed,
        },
      });
      await prisma.shopifyOrderAgreementSaleFact.create({
        data: {
          shopId: shopAId,
          shopifyGid: "gid://shopify/ProductSale/701",
          shopifyAgreementGid: "gid://shopify/OrderAgreement/701",
          shopifyOrderGid: order,
          shopifyLineItemGid: "gid://shopify/LineItem/70101",
          lineType: "PRODUCT",
          actionType: "ORDER",
          saleTypename: "ProductSale",
          quantity: 15,
          happenedAt: soldAt,
          accessScopeSnapshot: ["read_orders"],
          ...observed,
        },
      });
    });

    const context = (shopId: string, db: TenantDb, domain: string) => ({
      admin,
      db,
      tenant: issueTenantAuthority({
        shopId,
        myshopifyDomain: domain,
        source: "verified_admin_request",
      }),
    });

    beforeEach(() => {
      requireAdminTenant.mockResolvedValue(
        context(shopAId, dbA, SHOP_A_DOMAIN),
      );
    });

    const request = (id: string, search = "") => ({
      request: new Request(
        `https://app.example.test/app/purchase-orders/${id}${search}`,
      ),
      params: { id },
      context: {},
    });

    async function load(id: string, search = "") {
      const route =
        await import("../../../routes/app.purchase-orders_.$id");
      const page = await route.loader(
        request(id, search) as unknown as LoaderFunctionArgs,
      );
      return { route, page };
    }

    async function loadSales(id: string) {
      const route =
        await import("../../../routes/app.purchase-orders_.$id_.sales");
      const sales = await route.loader(
        request(id) as unknown as LoaderFunctionArgs,
      );
      if (sales === "tooMany") throw new Error("too many orders to read");
      return sales;
    }

    function renderLines(
      page: Awaited<ReturnType<typeof load>>["page"],
      sales: LineSalesState,
      stock = page.stock,
    ) {
      return renderRoute(
        () =>
          createElement(OrderLines, {
            order: page.order,
            stock,
            sales,
            timeZone: page.timeZone,
            editLineId: null,
          }),
        null,
      );
    }

    async function render(id: string, search = "", actionData?: unknown) {
      const { route, page } = await load(id, search);
      return renderRoute(route.default, page, actionData, search);
    }

    it("shows each line's photo, stock, other orders and recent sales beside its cost", async () => {
      const other = await purchaseOrder({
        ordered: true,
        supplier: "Other Supply",
      });
      const po = await purchaseOrder();
      const { page } = await load(po.id);
      const sales = await loadSales(po.id);

      expect(page.stock?.get(BLUE)).toEqual({
        imageUrl: "https://cdn.example.test/widget.png",
        availableHere: 4,
        availableTotal: 12,
        onOtherOrders: 10,
      });
      expect(sales.byVariant.get(BLUE)).toEqual({ 30: 15, 60: 15, 90: 15 });

      const html = await renderLines(page, sales);
      const cells = [...html.matchAll(/<s-table-cell>(.*?)<\/s-table-cell>/gs)]
        .map((match) => match[1])
        .slice(2, 14);
      // After the product and its buttons: ordered, received, available here, on other orders, sold 30, 60 and
      // 90, per day, days of stock (12 ÷ 0.5), cost, total and margin.
      expect(cells.slice(0, 5)).toEqual(["10", "0", "4", "10", "15"]);
      expect(cells.slice(7)).toEqual([
        "0.50",
        "24.0",
        "$2.50",
        "$25.00",
        expect.stringMatching(/%$/),
      ]);
      expect(html).toContain('src="https://cdn.example.test/widget.png"');
      expect(html).not.toMatch(/NaN|\[object |undefined/);

      // The page itself opens without the sales, however long they take to
      // read (R326-1): its own response holds nothing still being worked out.
      expect(
        Object.values(page).filter((value) => value instanceof Promise),
      ).toEqual([]);
      const opening = await render(po.id);
      expect(opening).toContain("0 of 10 units");
      expect(opening).toContain("<s-table-cell>…</s-table-cell>");
      expect(opening).toContain("<s-table-cell>4</s-table-cell>");
      expect(other.id).not.toBe(po.id);
    });

    it("marks a product added since the sales were read as still loading", async () => {
      const po = await purchaseOrder();
      const { page } = await load(po.id);
      const sales = await loadSales(po.id);
      const html = await renderLines(page, { ...sales, byVariant: new Map() });
      expect(html).toContain("<s-table-cell>…</s-table-cell>");
      expect(html).not.toContain("could not be loaded");
    });

    it("does not read the sales again after a save that changes no product, and keeps the order open when they cannot be read", async () => {
      const route =
        await import("../../../routes/app.purchase-orders_.$id_.sales");
      expect(route.shouldRevalidate()).toBe(false);

      const logged = vi.spyOn(console, "error").mockImplementation(() => {});
      const read = (serverLoader: () => Promise<unknown>) =>
        route.clientLoader({ serverLoader } as unknown as Parameters<
          typeof route.clientLoader
        >[0]);
      expect(await read(async () => "tooMany")).toBe("tooMany");
      expect(
        await read(() => Promise.reject(new Error("connection lost"))),
      ).toBe("failed");
      expect(logged).toHaveBeenCalledOnce();
      logged.mockRestore();
    });

    it("does not count an order's own units as coming on other orders", async () => {
      const po = await purchaseOrder({ ordered: true });
      const { page } = await load(po.id);
      expect(page.stock?.get(BLUE)?.onOtherOrders).toBe(0);
    });

    it("shows the received count on the line and in the header after a delivery", async () => {
      const po = await purchaseOrder({ ordered: true });
      const receipt = await receive(po.id, {
        idempotencyKey: "preview-receipt-0001",
        [`accepted-${po.blueLineId}`]: "4",
      });
      expect(receipt).toMatchObject({ ok: true });
      const html = await render(po.id);
      expect(html).toContain("4 of 10 units");
      expect(html).toContain("0 of 1 line complete");
    });

    it("shows the supplier's contact, lead time and minimum, and warns below the minimum while it can still be edited", async () => {
      const po = await purchaseOrder();
      await prisma.supplier.updateMany({
        where: { name: "Acme Supply" },
        data: {
          contactName: "Rosa Diaz",
          contactPhone: "555 0100",
          defaultLeadTimeDays: 9,
          minimumOrderValue: new Prisma.Decimal("100"),
        },
      });
      const draft = await render(po.id);
      for (const text of [
        "Rosa Diaz",
        "555 0100",
        "Lead time 9 days",
        "Minimum order $100.00",
        "Below the supplier&#x27;s minimum order",
      ]) {
        expect(draft).toContain(text);
      }

      await prisma.supplier.updateMany({
        where: { name: "Acme Supply" },
        data: { minimumOrderValue: new Prisma.Decimal("25.00") },
      });
      expect(await render(po.id)).not.toContain("Below the supplier");
      // A minimum in another currency says nothing about this order.
      await prisma.supplier.updateMany({
        where: { name: "Acme Supply" },
        data: {
          minimumOrderValue: new Prisma.Decimal("100"),
          currency: "EUR",
        },
      });
      const euro = await render(po.id);
      expect(euro).toContain("Minimum order €100.00");
      expect(euro).not.toContain("Below the supplier");
    });

    it("does not warn below the supplier's minimum once the products cannot be changed", async () => {
      const po = await purchaseOrder({ ordered: true });
      await prisma.supplier.updateMany({
        where: { name: "Acme Supply" },
        data: { minimumOrderValue: new Prisma.Decimal("100") },
      });
      expect(await render(po.id)).toContain("Below the supplier");

      await transitionPurchaseOrder(dbA, BUYER, po.id, Number(po.version), "cancel", {
        today: TODAY,
      });
      const { page } = await load(po.id);
      expect(page.order.supplier.belowMinimum).toBe(true);
      expect(page.order.permissions.editLines).toBe(false);
      const html = await render(po.id);
      expect(html).toContain("Minimum order $100.00");
      expect(html).not.toContain("Below the supplier");
    });

    it("opens a line's editor and a confirmation from its own links", async () => {
      const po = await purchaseOrder();
      const page = `/app/purchase-orders/${po.id}`;
      const html = await render(po.id, "?confirm=delete");
      expect(html).toContain(
        `href="${page}?edit=${encodeURIComponent(po.blueLineId)}"`,
      );
      expect(html).toContain(`href="${page}?confirm=delete"`);
      expect(html).toContain("Delete this draft?");
    });

    it("asks before closing an order, which cannot be undone", async () => {
      const po = await purchaseOrder({ ordered: true });
      await receive(po.id, {
        idempotencyKey: "close-receipt-0001",
        [`accepted-${po.blueLineId}`]: "4",
      });
      const page = await render(po.id);
      expect(page).toContain(
        `href="/app/purchase-orders/${po.id}?confirm=close"`,
      );
      expect(page).not.toContain('name="intent" value="close"');
      const asked = await render(po.id, "?confirm=close");
      expect(asked).toContain("Close this purchase order?");
      expect(asked).toContain("its receipts can no longer be reversed");
      expect(asked).toContain('name="intent" value="close"');
    });

    it("asks for the exchange rate of an order in another currency while it can still be set", async () => {
      const po = await purchaseOrder({ ordered: true });
      expect(await render(po.id)).not.toContain("No exchange rate");

      const setTerms = (data: { currency?: string; exchangeRate?: Prisma.Decimal | null }) =>
        prisma.purchaseOrder.update({ where: { id: po.id }, data });
      await setTerms({ currency: "EUR" });
      expect(await render(po.id)).toContain("Enter how much one EUR is in USD");
      await setTerms({ exchangeRate: new Prisma.Decimal("1.1") });
      expect(await render(po.id)).not.toContain("No exchange rate");

      await setTerms({ exchangeRate: null });
      await receive(po.id, {
        idempotencyKey: "no-rate-receipt-0001",
        [`accepted-${po.blueLineId}`]: "4",
      });
      expect(await render(po.id)).not.toContain("No exchange rate");
    });

    it("saves a line, and reopens refused details with the error", async () => {
      const po = await purchaseOrder();
      const editing = await render(
        po.id,
        `?edit=${encodeURIComponent(po.blueLineId)}`,
      );
      expect(editing).toContain("Edit Widget - Blue");
      expect(editing).not.toContain("Save details");

      const route =
        await import("../../../routes/app.purchase-orders_.$id");
      const post = (fields: Record<string, string>) =>
        route.action({
          ...request(po.id),
          request: new Request(
            `https://app.example.test/app/purchase-orders/${po.id}`,
            { method: "POST", body: new URLSearchParams(fields) },
          ),
        } as unknown as ActionFunctionArgs);
      succeeded(
        await post({
          intent: "saveLine",
          version: po.version,
          lineId: po.blueLineId,
          quantity: "24",
          unitCost: "3.00",
        }),
      );
      const saved = await render(po.id);
      expect(saved).toContain("$72.00");
      expect(saved).toContain("0 of 24 units");

      const refused = failed(
        await post({
          intent: "saveDetails",
          version: String(Number(po.version) + 1),
          locationGid: WAREHOUSE,
          currency: "not a currency",
        }),
      );
      const html = await render(po.id, "", refused);
      expect(html).toContain("Save details");
      expect(html).toContain("Purchase order not updated");
    });

    it("shows the order without the sales and stock numbers when they cannot be read", async () => {
      const po = await purchaseOrder();
      const { page } = await load(po.id);
      const html = await renderLines(page, "failed", null);
      expect(html).toContain("Stock levels could not be loaded.");
      expect(html).toContain("Recent sales could not be loaded.");
      expect(html).toContain("$25.00");
    });

    it("opens the order when reading its stock fails", async () => {
      const po = await purchaseOrder();
      const unreadable = new Proxy(dbA, {
        get: (db, model) =>
          model === "shopifyInventoryLevelFact"
            ? {
                findMany: () => Promise.reject(new Error("connection lost")),
              }
            : Reflect.get(db, model),
      });
      requirePurchasingContext.mockResolvedValue({
        ...shopA(),
        db: unreadable,
      });
      const logged = vi.spyOn(console, "error").mockImplementation(() => {});

      const { page } = await load(po.id);
      expect(page.stock).toBeNull();
      expect(logged).toHaveBeenCalledWith(
        "Purchase order page: stock not read",
        expect.objectContaining({ message: "connection lost" }),
      );
      const html = await render(po.id);
      logged.mockRestore();
      expect(html).toContain("Stock levels could not be loaded.");
      expect(html).toContain("0 of 10 units");
    });

    it("lists a long order 50 products at a time, starting where the line being edited is", async () => {
      const po = await purchaseOrder();
      const { page } = await load(po.id);
      const [line] = page.order.lines;
      const long = {
        ...page.order,
        lines: Array.from({ length: 1000 }, (_, index) => ({
          ...line,
          id: `line-${index + 1}`,
          name: `Sock ${index + 1}.`,
        })),
      };
      const list = (editLineId: string | null, order = long) =>
        renderRoute(
          () =>
            createElement(OrderLines, {
              order,
              stock: page.stock,
              sales: "loading",
              timeZone: null,
              editLineId,
            }),
          null,
        );

      const first = await list(null);
      expect(first).toContain("Find a product on this order");
      expect(first).toContain("1 to 50 of 1,000 products");
      expect(first).toContain("Sock 50.");
      expect(first).not.toContain("Sock 51.");

      const editing = await list("line-1000");
      expect(editing).toContain("951 to 1,000 of 1,000 products");
      expect(editing).toContain("Sock 1000.");
      expect(editing).not.toContain("Sock 950.");

      const short = await list(null, { ...long, lines: long.lines.slice(0, 50) });
      expect(short).toContain("Sock 50.");
      expect(short).not.toContain("Find a product on this order");
      expect(short).not.toContain("Next");
    });

    it("names three products that are already on other orders and offers the rest", async () => {
      const po = await purchaseOrder();
      const { page } = await load(po.id);
      const other = (id: string) => ({
        id,
        poNumber: id,
        status: "ORDERED" as const,
        supplierName: "Other Supply",
        remainingQty: 1200,
      });
      const warn = (products: number, orders: number) =>
        renderRoute(
          () =>
            createElement(OrderNotices, {
              order: {
                ...page.order,
                alsoOnOpenOrders: Array.from({ length: products }, (_, p) => ({
                  variantGid: `gid://shopify/ProductVariant/${p}`,
                  name: `Sock ${p + 1}`,
                  orders: Array.from({ length: orders }, (_, o) =>
                    other(`PO-${o + 1}`),
                  ),
                })),
              },
              pendingAction: undefined,
            }),
          null,
        );

      const few = await warn(3, 3);
      expect(few).toContain("Sock 3");
      expect(few).toContain("1,200 still to come");
      expect(few).not.toContain("Show all");
      expect(few).not.toContain("other order");

      const many = await warn(500, 5);
      expect(many).toContain("Sock 3");
      expect(many).not.toContain("Sock 4");
      expect(many).toContain("Show all 500 products");
      expect(many).not.toContain("PO-4");
      expect(many).toContain("and 2 other orders");
    });

    it("shows the products of a receipt that need a look first, and offers the rest", async () => {
      const po = await purchaseOrder({ ordered: true });
      expect(
        await receive(po.id, {
          idempotencyKey: "long-receipt-0001",
          [`accepted-${po.blueLineId}`]: "4",
        }),
      ).toMatchObject({ ok: true });
      const { page } = await load(po.id);
      const [receipt] = page.receipts;
      const lines = Array.from({ length: 12 }, (_, index) => ({
        ...receipt.lines[0],
        id: `receipt-line-${index}`,
        lineItemId: `line-${index}`,
        ...(index === 11 ? { rejectedQty: 2, rejectReason: "Torn" } : {}),
      }));
      const html = await renderRoute(
        () =>
          createElement(ReceiptsSection, {
            order: {
              ...page.order,
              lines: lines.map((line, index) => ({
                ...page.order.lines[0],
                id: line.lineItemId,
                name: `Sock ${index + 1}.`,
              })),
            },
            receipts: [{ ...receipt, lines }],
            confirmReverseId: null,
            timeZone: null,
            receivingEnabled: true,
          }),
        null,
      );
      const names = [...html.matchAll(/<s-list-item>(Sock \d+)\./g)].map(
        (match) => match[1],
      );
      expect(names).toHaveLength(10);
      expect(names.slice(0, 2)).toEqual(["Sock 12", "Sock 1"]);
      expect(html).toContain("2 rejected (Torn)");
      expect(html).toContain("Show all 12 products");
    });

    it("leaves every button and field usable after the page is refreshed", async () => {
      const po = await purchaseOrder();
      succeeded(
        await submit(po.id, {
          intent: "saveCharges",
          version: po.version,
          landedCostMethod: "COST",
          chargeCount: "1",
          "charge-kind-0": "SHIPPING",
          "charge-description-0": "",
          "charge-amount-0": "5.00",
        }),
      );
      const html = await render(
        po.id,
        `?edit=${encodeURIComponent(po.blueLineId)}`,
      );
      expect(html).toContain("Add charge");
      expect(html).toContain("Edit Widget - Blue");
      // A Polaris element takes disabled="false" for disabled.
      expect(html).not.toMatch(/ (disabled|readonly|checked)="false"/i);
    });

    it("shows the landed cost under the unit cost once the order has charges", async () => {
      const po = await purchaseOrder();
      const { page } = await load(po.id);
      const plain = await renderLines(page, "loading");
      expect(plain).toContain("<s-table-cell>$2.50</s-table-cell>");
      const charged = {
        ...page.order,
        totals: { ...page.order.totals, chargesAmount: "10.00" },
        lines: page.order.lines.map((line) => ({
          ...line,
          landedUnitCost: "3.5000",
        })),
      };
      const html = await renderLines({ ...page, order: charged }, "loading");
      expect(html).toMatch(/\$2\.50.{0,60}landed.{0,20}\$3\.50/);
    });

    it("says how fresh the sales are and which orders they leave out", async () => {
      const po = await purchaseOrder();
      const { page } = await load(po.id);
      const sales = await loadSales(po.id);
      const complete = await renderLines(page, sales);
      expect(complete).toMatch(/Last order change: \w{3} \d+, \d{4}/);
      expect(complete).not.toContain("left out");

      const partial = await renderLines(page, {
        ...sales,
        leftOut: { inconsistentOrders: 2, stillSyncing: 3 },
      });
      expect(partial).toContain("contradict each other: 2.");
      expect(partial).toContain("not counted yet: 3.");
    });

    it("opens the order and says so when there are too many recent orders to count", async () => {
      const po = await purchaseOrder();
      const { page } = await load(po.id);
      const sales = await loadLineSales(dbA, po.id, {
        timeZone: page.timeZone,
        installedAt: null,
        maxOrders: 0,
      });
      expect(sales).toBe("tooMany");
      const html = await renderLines(page, "tooMany");
      expect(html).toContain("too many recent orders to count on this page");
      expect(html).toContain("$25.00");
      expect(html).not.toContain("could not be loaded");
    });

    it("reads the order again after a save or a search, not to open a line", async () => {
      const { shouldRevalidate } =
        await import("../../../routes/app.purchase-orders_.$id");
      const reloads = (from: string, to: string, formMethod?: "GET" | "POST") =>
        shouldRevalidate({
          currentUrl: new URL(`https://app.example.test/order${from}`),
          nextUrl: new URL(`https://app.example.test/order${to}`),
          formMethod,
          defaultShouldRevalidate: true,
        } as Parameters<typeof shouldRevalidate>[0]);
      expect(reloads("", "?edit=line-1")).toBe(false);
      expect(reloads("?edit=line-1", "?confirm=delete")).toBe(false);
      expect(reloads("", "")).toBe(true);
      expect(reloads("?edit=line-1", "?find=sock", "GET")).toBe(true);
      expect(reloads("?edit=line-1", "?edit=line-1", "POST")).toBe(true);
      expect(reloads("", "?edit=line-1", "POST")).toBe(true);
    });

    it("shows how to start an order that has no products", async () => {
      const po = await purchaseOrder();
      succeeded(
        await submit(po.id, {
          intent: "removeLine",
          version: po.version,
          lineId: po.blueLineId,
        }),
      );
      const html = await render(po.id);
      expect(html).toContain("No products yet. Search below");
      expect(html).toContain("Find a product");
    });

    it("answers 404 for the sales of another shop's purchase order", async () => {
      const po = await purchaseOrder();
      const shopB = await prisma.shop.findUniqueOrThrow({
        where: { myshopifyDomain: SHOP_B_DOMAIN },
      });
      requireAdminTenant.mockResolvedValue(
        context(shopB.id, dbB, SHOP_B_DOMAIN),
      );
      await expect(loadSales(po.id)).rejects.toMatchObject({ status: 404 });
    });
  });
});
