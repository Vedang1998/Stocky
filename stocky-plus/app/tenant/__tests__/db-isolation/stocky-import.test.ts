/**
 * Importing a Stocky data export against PostgreSQL through the tenant
 * database wrapper: what is created, what is reused, what is left out, that
 * a second import changes nothing, and that another shop is untouched,
 * for suppliers, levels and purchase orders. The
 * export is synthetic (see test-utils/stocky-export.ts).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Prisma, type PrismaClient } from "@prisma/client";
import type { PurchasingActor } from "../../../services/purchasing/actor.server";
import { setOpeningAverages } from "../../../services/purchasing/average-cost.server";
import { persistAllocation } from "../../../services/purchasing/purchase-order-records.server";
import { createSupplier, setSupplierArchived } from "../../../services/purchasing/suppliers.server";
import {
  readLastImport,
  recordImportStarted,
  recordPartAdded,
} from "../../../services/stocky-import/import-run.server";
import { countUnknownProducts } from "../../../services/stocky-import/other-store.server";
import { readStockyExport, type StockyExport } from "../../../services/stocky-import/stocky-export.server";
import {
  applyStockyImport,
  continueStockyImport,
  previewStockyImport,
} from "../../../services/stocky-import/stocky-import.server";
import {
  LOCATION_LEVEL_COLUMNS,
  PURCHASE_ORDER_ITEM_COLUMNS,
  STOCKY_MANIFEST,
  stockyCsv,
  stockyZip,
  SUPPLIER_COLUMNS,
  SUPPLIER_PRODUCT_COLUMNS,
  VARIANT_COLUMNS,
} from "../../../test-utils/stocky-export";
import {
  completeLocationData,
  completeProductData,
  completeVariantData,
} from "../../../../scripts/tenant-enforcement/tests/pr5-f3-test-helpers";
import { issueTenantAuthority } from "../../authority.server";
import { createTenantDb, type TenantDb } from "../../tenant-db.server";
import {
  requireRuntimeUrl,
  resetAndEnforce,
  seedActivePlans,
  seedTwoShops,
  SHOP_A_DOMAIN,
  SHOP_B_DOMAIN,
} from "./helpers";

const BUYER: PurchasingActor = { type: "STAFF", id: "42" };
const BLUE = "gid://shopify/ProductVariant/1001";
const RED = "gid://shopify/ProductVariant/1002";
const WAREHOUSE = "gid://shopify/Location/501";

function profile(name: string) {
  return {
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
  };
}

const DAY = 24 * 60 * 60 * 1000;

function daysAgo(days: number): string {
  return new Date(Date.now() - days * DAY).toISOString();
}

/** Stocky purchase order rows: a received order, open ones, a rejected and a deleted one. */
function orderRows(): Array<Record<string, string>> {
  const received = {
    "Purchase order ID": "301",
    "Purchase order number": "1001",
    "Supplier ID": "11",
    "Ordered at": daysAgo(20),
    "Expected on": "2026-11-20",
    Shipping: "12.5",
    Adjustments: "-2",
    "Receive location Shopify ID": "501",
    "Purchase order comment": "Autumn restock",
  };
  const partial = {
    "Purchase order ID": "303",
    "Purchase order number": "1003",
    "Vendor name": "ACME WHOLESALE",
    "Ordered at": daysAgo(5),
    "Receive location Shopify ID": "999",
  };
  return [
    {
      ...received,
      "Variant Shopify ID": "1001",
      "Product title": "Widget",
      "Variant SKU": "W-1",
      "Variant supplier code": "AC-1",
      "Quantity ordered": "10",
      "Expected quantity": "10",
      Status: "delivered",
      "Received at": daysAgo(10),
      "Cost price locked": "4.5",
    },
    {
      ...received,
      "Variant Shopify ID": "1002",
      "Quantity ordered": "5",
      "Expected quantity": "3",
      Status: "delivered",
      "Received at": daysAgo(12),
      "Cost price locked": "9",
    },
    {
      "Purchase order ID": "302",
      "Purchase order number": "1002",
      "Vendor name": "Shoreline Goods",
      "Ordered at": daysAgo(3),
      "Variant Shopify ID": "1001",
      "Quantity ordered": "4",
      Status: "not delivered",
      "Cost price locked": "4",
    },
    {
      ...partial,
      "Variant Shopify ID": "1001",
      "Quantity ordered": "4",
      "Expected quantity": "4",
      Status: "delivered",
      "Received at": daysAgo(1),
    },
    { ...partial, "Variant Shopify ID": "1002", "Quantity ordered": "2", Status: "not delivered" },
    {
      "Purchase order ID": "304",
      "Purchase order number": "1004",
      "Purchase order override number": "1001",
      "Supplier ID": "12",
      "Ordered at": daysAgo(30),
      "Shipping local": "3",
      "Variant Shopify ID": "1002",
      "Quantity ordered": "6",
      Status: "rejected",
    },
    {
      "Purchase order ID": "305",
      "Purchase order number": "1005",
      "Purchase order deleted at": daysAgo(2),
      "Vendor name": "Gone Vendor",
      "Variant Shopify ID": "1001",
      "Quantity ordered": "1",
      Status: "not delivered",
    },
  ];
}

function stockyExport({
  orders = [],
  blueAverage = "9.3333",
}: { orders?: Array<Record<string, string>>; blueAverage?: string } = {}): StockyExport {
  return readStockyExport(
    stockyZip({
      "manifest.json": STOCKY_MANIFEST,
      "suppliers.csv": stockyCsv(SUPPLIER_COLUMNS, [
        {
          "Supplier ID": "11",
          Name: "Acme Wholesale",
          Hidden: "false",
          Currency: "base",
          "Contact email": "orders@acme.example",
          Country: "Canada",
          "Order for days": "30",
        },
        { "Supplier ID": "12", Name: "Euro Goods", Hidden: "true", Currency: "eur" },
        { "Supplier ID": "13", Name: "Bad Email Co", Hidden: "false", "Contact email": "not an email" },
      ]),
      "supplier_variant_costs.csv": stockyCsv(SUPPLIER_PRODUCT_COLUMNS, [
        {
          "Supplier ID": "11",
          "Variant Shopify ID": "1001",
          "Supplier code": "AC-1",
          "Base cost price": "4.5",
          "Minimum order": "12",
          "Pack size": "6",
        },
        { "Supplier ID": "11", "Variant Shopify ID": "1009" },
        { "Supplier ID": "12", "Variant Shopify ID": "1002", "Local cost price": "8.25" },
      ]),
      "product_variants.csv": stockyCsv(VARIANT_COLUMNS, [
        {
          "Variant Shopify ID": "1001",
          "Minimum stock": "5",
          "Shelf limit": "40",
          "Average cost": blueAverage,
        },
        { "Variant Shopify ID": "1002", "Minimum stock": "5", "Shelf limit": "40" },
        { "Variant Shopify ID": "1009", "Lead time": "3", "Average cost": "7" },
      ]),
      "min_max_available.csv": stockyCsv(LOCATION_LEVEL_COLUMNS, [
        { "Location Shopify ID": "501", "Variant Shopify ID": "1001", "Maximum stock": "10" },
      ]),
      "purchase_order_items.csv": stockyCsv(PURCHASE_ORDER_ITEM_COLUMNS, orders),
    }),
  );
}

describe("Stocky import", () => {
  let prisma: PrismaClient;
  let dbA: TenantDb;
  let dbB: TenantDb;

  beforeAll(async () => {
    const ctx = await resetAndEnforce();
    prisma = ctx.migrationPrisma;
    await ctx.runtimePrisma.$disconnect();
    const shops = await seedTwoShops(prisma);
    await seedActivePlans(prisma, [shops.shopA, shops.shopB]);
    await prisma.shopifyProductFact.createMany({
      data: [
        completeProductData({ id: "101", shopId: shops.shopA.id, title: "Widget" }),
        completeProductData({ id: "109", shopId: shops.shopB.id, title: "Gadget" }),
      ],
    });
    await prisma.shopifyVariantFact.createMany({
      data: [
        completeVariantData({ id: "1001", shopId: shops.shopA.id, productId: "101" }),
        completeVariantData({ id: "1002", shopId: shops.shopA.id, productId: "101" }),
        completeVariantData({ id: "901", shopId: shops.shopB.id, productId: "109" }),
      ],
    });
    await prisma.shopifyLocationFact.create({
      data: completeLocationData({ id: "501", shopId: shops.shopA.id }),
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

  async function emptyShop() {
    await prisma.$executeRawUnsafe(
      `TRUNCATE TABLE "PurchasingEvent", "SupplierSkuMapping", "Supplier", "PurchaseOrder", "LeadTimeSnapshot",
         "ReplenishmentVariantRule", "ReplenishmentLevelChange",
         "AverageCostEvent", "VariantAverageCost" CASCADE`,
    );
  }

  beforeEach(emptyShop);

  afterAll(async () => {
    await prisma?.$disconnect();
  });

  async function suppliersOf(db: TenantDb) {
    return (await db.supplier.findMany({ orderBy: { name: "asc" } })) as Array<{
      id: string;
      name: string;
      status: string;
      currency: string;
      contactEmail: string | null;
      countryCode: string | null;
      vendorNotes: string | null;
      defaultRestockDays: number | null;
    }>;
  }

  it("tells an export of another store by its products", async () => {
    // One product of the file is this store's; none is the other one's.
    expect(await countUnknownProducts(dbA, stockyExport())).toBe(0);
    expect(await countUnknownProducts(dbB, stockyExport())).toBe(3);
  });

  it("shows what it would do without changing anything", async () => {
    const counts = await previewStockyImport(dbA, stockyExport(), "CAD");

    expect(counts).toMatchObject({
      suppliers: { created: 3, reused: 0, archived: 1 },
      supplierProducts: { added: 2, alreadyLinked: 0, notInCatalog: 1 },
      levels: { variants: 2, storeWide: 2, atLocations: 1, notInCatalog: 1, alreadySet: false },
      averageCosts: { set: 1, alreadySet: 0, notInCatalog: 1 },
    });
    expect(counts.problems.map((p) => p.message)).toEqual([
      "Bad Email Co: Contact email is not a valid address. It was left out.",
    ]);
    expect(await prisma.supplier.count()).toBe(0);
    expect(await prisma.replenishmentVariantRule.count()).toBe(0);
    expect(await prisma.variantAverageCost.count()).toBe(0);
  });

  it("creates suppliers with their products and sets the planning levels", async () => {
    const counts = await applyStockyImport(dbA, BUYER, stockyExport(), "CAD");

    expect(counts).toMatchObject({
      suppliers: { created: 3, reused: 0, archived: 1 },
      supplierProducts: { added: 2, alreadyLinked: 0, notInCatalog: 1 },
      levels: { variants: 2, storeWide: 2, atLocations: 1, notInCatalog: 1, alreadySet: false },
    });
    const suppliers = await suppliersOf(dbA);
    expect(suppliers).toMatchObject([
      {
        name: "Acme Wholesale",
        status: "ACTIVE",
        currency: "CAD",
        contactEmail: "orders@acme.example",
        countryCode: null,
        vendorNotes: "Country: Canada",
        defaultRestockDays: 30,
      },
      { name: "Bad Email Co", status: "ACTIVE", contactEmail: null },
      { name: "Euro Goods", status: "ARCHIVED", currency: "EUR" },
    ]);
    const [acme, , euro] = suppliers;
    const mappings = await prisma.supplierSkuMapping.findMany({ orderBy: { shopifyVariantId: "asc" } });
    expect(
      mappings.map((m) => [m.supplierId, m.shopifyVariantId, m.vendorSku, m.supplierCost?.toFixed(), m.moq, m.packSize]),
    ).toEqual([
      [acme!.id, BLUE, "AC-1", "4.5", 12, 6],
      [euro!.id, RED, null, "8.25", 1, 1],
    ]);
    expect(
      await prisma.purchasingEvent.findMany({
        where: { subjectId: acme!.id },
        select: { action: true, details: true },
      }),
    ).toEqual([
      { action: "supplier.imported", details: { name: "Acme Wholesale", source: "stocky", products: 1 } },
    ]);

    const rules = await prisma.replenishmentVariantRule.findMany({
      select: { scopeKey: true, variantGid: true, minimumQuantity: true, shelfLimitQuantity: true },
    });
    // Text order of "SHOP" against "gid://…" depends on the database collation.
    expect(rules).toHaveLength(3);
    expect(rules).toEqual(
      expect.arrayContaining([
        { scopeKey: WAREHOUSE, variantGid: BLUE, minimumQuantity: null, shelfLimitQuantity: 10 },
        { scopeKey: "SHOP", variantGid: BLUE, minimumQuantity: 5, shelfLimitQuantity: 40 },
        { scopeKey: "SHOP", variantGid: RED, minimumQuantity: 5, shelfLimitQuantity: 40 },
      ]),
    );
    // The levels are in the level history like any other bulk save.
    expect(await prisma.replenishmentLevelChange.count()).toBe(3);
  });

  it("starts a variant's average from Stocky's, and keeps an average ProPo already has", async () => {
    const first = await applyStockyImport(dbA, BUYER, stockyExport(), "CAD");

    expect(first.averageCosts).toEqual({ set: 1, alreadySet: 0, notInCatalog: 1 });
    const average = await prisma.variantAverageCost.findFirstOrThrow({ where: { variantGid: BLUE } });
    expect(average).toMatchObject({ currencyCode: "CAD", shopifyCostPending: false });
    expect(average.averageCost?.toFixed()).toBe("9.3333");
    const opening = await prisma.averageCostEvent.findUniqueOrThrow({ where: { id: average.lastEventId! } });
    expect(opening).toMatchObject({
      kind: "OPENING",
      rule: "OPENING",
      quantity: 0,
      source: "stocky_import",
      currencyCode: "CAD",
      actorType: "STAFF",
      actorId: "42",
      stockBefore: null,
      averageBefore: null,
    });
    expect(opening.averageAfter!.toFixed()).toBe("9.3333");

    // Stocky's figure changed since, but ProPo's average is the one that counts now.
    const again = await applyStockyImport(dbA, BUYER, stockyExport({ blueAverage: "12" }), "CAD");
    const preview = await previewStockyImport(dbA, stockyExport({ blueAverage: "12" }), "CAD");

    expect(again.averageCosts).toEqual({ set: 0, alreadySet: 1, notInCatalog: 1 });
    expect(preview.averageCosts).toEqual({ set: 0, alreadySet: 1, notInCatalog: 1 });
    const kept = await prisma.variantAverageCost.findFirstOrThrow({ where: { variantGid: BLUE } });
    expect(kept.averageCost?.toFixed()).toBe("9.3333");
    expect(await prisma.averageCostEvent.count()).toBe(1);
    expect(await prisma.variantAverageCost.count({ where: { shopId: dbB.authority.shopId } })).toBe(0);
  });

  it("replaces an average kept in another currency, and keeps one in the shop's (R260-6)", async () => {
    const start = (variantGid: string, currencyCode: string) =>
      prisma.variantAverageCost.create({
        data: { shopId: dbA.authority.shopId, variantGid, averageCost: "3", currencyCode, lastEventId: "delivery", shopifyCostPending: true },
      });
    await start(BLUE, "USD");
    await start(RED, "CAD");
    const costs = [BLUE, RED].map((variantGid) => ({ variantGid, cost: new Prisma.Decimal("9.5") }));

    expect(
      await dbA.$transaction((tx) =>
        setOpeningAverages(tx, { costs, currencyCode: "CAD", source: "stocky_import", actor: BUYER }),
      ),
    ).toEqual({ set: 1, kept: 1 });

    const [blue, red] = await prisma.variantAverageCost.findMany({ orderBy: { variantGid: "asc" } });
    expect([blue!.averageCost?.toFixed(), blue!.currencyCode, blue!.shopifyCostPending]).toEqual(["9.5", "CAD", false]);
    expect([red!.averageCost?.toFixed(), red!.currencyCode, red!.shopifyCostPending]).toEqual(["3", "CAD", true]);
    expect(await prisma.averageCostEvent.count()).toBe(1);
  });

  it.each([
    ["creates the variant's first row", false],
    ["fills an empty row", true],
  ])("keeps an average that a delivery sets meanwhile, when it %s (R260-6)", async (_name, rowExists) => {
    const shopId = dbA.authority.shopId;
    if (rowExists) await prisma.variantAverageCost.create({ data: { shopId, variantGid: BLUE } });
    let importing!: Promise<{ set: number; kept: number }>;
    await prisma.$transaction(async (tx) => {
      const data = { averageCost: "3", currencyCode: "CAD", lastEventId: "delivery" };
      await tx.variantAverageCost.upsert({
        where: { shopId_variantGid: { shopId, variantGid: BLUE } },
        create: { shopId, variantGid: BLUE, ...data },
        update: data,
      });
      importing = dbA.$transaction((importTx) =>
        setOpeningAverages(importTx, {
          costs: [BLUE, RED].map((variantGid) => ({ variantGid, cost: new Prisma.Decimal("9.5") })),
          currencyCode: "CAD",
          source: "stocky_import",
          actor: BUYER,
        }),
      );
      // Commit only once the import is waiting for this row.
      await vi.waitFor(async () => {
        const [{ waiting }] = await prisma.$queryRaw<[{ waiting: number }]>`
          SELECT count(*)::int AS waiting FROM pg_locks WHERE NOT granted`;
        expect(waiting).toBeGreaterThan(0);
      }, 4_000);
    });

    expect(await importing).toEqual({ set: 1, kept: 1 });
    const [blue, red] = await prisma.variantAverageCost.findMany({ orderBy: { variantGid: "asc" } });
    expect([blue!.averageCost?.toFixed(), blue!.lastEventId]).toEqual(["3", "delivery"]);
    expect(red!.averageCost?.toFixed()).toBe("9.5");
    expect(await prisma.averageCostEvent.findMany({ select: { variantGid: true } })).toEqual([{ variantGid: RED }]);
  });

  it("looks again once it holds the row, for an average a delivery set after the first look (R260-7)", async () => {
    const shopId = dbA.authority.shopId;
    await prisma.variantAverageCost.create({ data: { shopId, variantGid: BLUE } });
    let looks = 0;
    const outcome = await dbA.$transaction((tx) => {
      const averages = tx.variantAverageCost;
      const lookThenDeliver = async (...args: Parameters<typeof averages.findMany>) => {
        const rows = await averages.findMany(...args);
        if (++looks === 1) {
          await prisma.variantAverageCost.updateMany({
            where: { shopId, variantGid: BLUE },
            data: { averageCost: "3", currencyCode: "CAD", lastEventId: "delivery" },
          });
        }
        return rows;
      };
      const importTx = new Proxy(tx, {
        get: (target, key) =>
          key === "variantAverageCost"
            ? new Proxy(averages, {
                get: (model, name) => (name === "findMany" ? lookThenDeliver : Reflect.get(model, name)),
              })
            : Reflect.get(target, key),
      });
      return setOpeningAverages(importTx, {
        costs: [{ variantGid: BLUE, cost: new Prisma.Decimal("9.5") }],
        currencyCode: "CAD",
        source: "stocky_import",
        actor: BUYER,
      });
    });

    expect(looks).toBe(2);
    expect(outcome).toEqual({ set: 0, kept: 1 });
    const blue = await prisma.variantAverageCost.findFirstOrThrow({ where: { variantGid: BLUE } });
    expect([blue.averageCost?.toFixed(), blue.lastEventId]).toEqual(["3", "delivery"]);
    expect(await prisma.averageCostEvent.count()).toBe(0);
  });

  it("changes nothing when the same export is imported again", async () => {
    await applyStockyImport(dbA, BUYER, stockyExport(), "CAD");
    // The merchant changed a cost in ProPo after the first import.
    await prisma.supplierSkuMapping.updateMany({
      where: { shopifyVariantId: BLUE },
      data: { supplierCost: new Prisma.Decimal("5.00") },
    });

    const again = await applyStockyImport(dbA, BUYER, stockyExport(), "CAD");

    expect(again).toMatchObject({
      suppliers: { created: 0, reused: 3, archived: 0 },
      supplierProducts: { added: 0, alreadyLinked: 2, notInCatalog: 1 },
      levels: { variants: 2, storeWide: 2, atLocations: 1, alreadySet: true },
    });
    expect(await prisma.supplier.count()).toBe(3);
    const blue = await prisma.supplierSkuMapping.findFirstOrThrow({ where: { shopifyVariantId: BLUE } });
    expect(blue.supplierCost?.toFixed(2)).toBe("5.00");
    expect(await prisma.purchasingEvent.count({ where: { action: "supplier.products_added" } })).toBe(0);
  });

  it("finds a supplier renamed since the first import instead of adding it again", async () => {
    await applyStockyImport(dbA, BUYER, stockyExport({ orders: orderRows() }), "CAD");
    const count = await prisma.supplier.count();
    // One Stocky lists, and one it only names on a purchase order.
    await prisma.supplier.updateMany({ where: { name: "Acme Wholesale" }, data: { name: "Acme Inc" } });
    await prisma.supplier.updateMany({ where: { name: "Shoreline Goods" }, data: { name: "Shoreline" } });
    // As if the first import had left two orders for the next one.
    await prisma.leadTimeSnapshot.deleteMany();
    await prisma.purchaseOrder.deleteMany({ where: { poNumber: { in: ["STOCKY-1001", "STOCKY-1002"] } } });

    const data = stockyExport({ orders: orderRows() });
    const preview = await previewStockyImport(dbA, data, "CAD");
    const again = await applyStockyImport(dbA, BUYER, data, "CAD");

    for (const counts of [preview, again]) {
      expect(counts.suppliers).toEqual({ created: 0, reused: 3, archived: 0, fromVendors: 0 });
      expect(counts.problems.map((p) => p.message)).toContain(
        "Acme Wholesale is called Acme Inc in ProPo now, so its products and purchase orders go there.",
      );
    }
    expect(await prisma.supplier.count()).toBe(count);
    const orders = await prisma.purchaseOrder.findMany({
      where: { poNumber: { in: ["STOCKY-1001", "STOCKY-1002"] } },
      select: { poNumber: true, supplier: { select: { name: true } } },
      orderBy: { poNumber: "asc" },
    });
    expect(orders.map((order) => [order.poNumber, order.supplier.name])).toEqual([
      ["STOCKY-1001", "Acme Inc"],
      ["STOCKY-1002", "Shoreline"],
    ]);
  });

  it("adds an imported supplier again once the merchant has deleted it", async () => {
    await applyStockyImport(dbA, BUYER, stockyExport(), "CAD");
    await prisma.supplier.deleteMany({ where: { name: "Bad Email Co" } });
    const again = await applyStockyImport(dbA, BUYER, stockyExport(), "CAD");
    expect(again.suppliers).toMatchObject({ created: 1, reused: 2 });
  });

  it("goes back to the renamed supplier once a second copy of it was deleted", async () => {
    await applyStockyImport(dbA, BUYER, stockyExport(), "CAD");
    const { id } = await prisma.supplier.findFirstOrThrow({ where: { name: "Acme Wholesale" } });
    await prisma.supplier.update({ where: { id }, data: { name: "Acme Inc" } });
    // A copy an import made under the old name, deleted by the merchant since.
    const copied = await prisma.purchasingEvent.findFirstOrThrow({
      where: { subjectId: id, action: "supplier.imported" },
    });
    await prisma.purchasingEvent.create({
      data: {
        shopId: copied.shopId,
        subjectType: copied.subjectType,
        subjectId: "deleted-copy",
        action: copied.action,
        actorType: copied.actorType,
        actorId: copied.actorId,
        details: copied.details!,
      },
    });
    const count = await prisma.supplier.count();
    const again = await applyStockyImport(dbA, BUYER, stockyExport(), "CAD");
    expect(again.suppliers).toMatchObject({ created: 0 });
    expect(await prisma.supplier.count()).toBe(count);
  });

  it("keeps a supplier's measured lead time when its last delivery is more than 90 days ago", async () => {
    const data = stockyExport({ orders: orderRows() });
    await applyStockyImport(dbA, BUYER, data, "CAD");
    const measured = () => prisma.supplier.findFirstOrThrow({ where: { name: "Acme Wholesale" } });
    const before = (await measured()).leadTimeDays;
    expect(before).not.toBeNull();
    await prisma.leadTimeSnapshot.updateMany({ data: { recordedAt: new Date(Date.now() - 100 * DAY) } });
    await applyStockyImport(dbA, BUYER, data, "CAD");
    expect((await measured()).leadTimeDays).toBe(before);
  });

  it("says which orders a later part leaves out because their supplier was deleted meanwhile", async () => {
    const data = stockyExport({ orders: orderRows() });
    await applyStockyImport(dbA, BUYER, data, "CAD");
    const { id } = await prisma.supplier.findFirstOrThrow({ where: { name: "Acme Wholesale" } });
    await prisma.leadTimeSnapshot.deleteMany({ where: { supplierId: id } });
    await prisma.purchaseOrder.deleteMany({ where: { supplierId: id } });
    await prisma.supplier.delete({ where: { id } });
    const part = await continueStockyImport(dbA, BUYER, data, "CAD");
    expect(part.problems.map((problem) => problem.message)).toContain(
      "Purchase order 1001 was left out because its supplier was deleted in ProPo while the import ran. Import the file again to add both.",
    );
  });

  it("makes one supplier of two with the same name, says so, and counts it the same beforehand", async () => {
    const data = exportWith({
      "suppliers.csv": stockyCsv(SUPPLIER_COLUMNS, [
        { "Supplier ID": "31", Name: "Twin Supply", Hidden: "false", "Contact name": "First" },
        { "Supplier ID": "32", Name: "TWIN SUPPLY", Hidden: "false", "Contact name": "Second" },
      ]),
      "supplier_variant_costs.csv": stockyCsv(SUPPLIER_PRODUCT_COLUMNS, [
        { "Supplier ID": "31", "Variant Shopify ID": "1001", "Base cost price": "1" },
        { "Supplier ID": "32", "Variant Shopify ID": "1001", "Base cost price": "2" },
        { "Supplier ID": "32", "Variant Shopify ID": "1002", "Base cost price": "3" },
      ]),
    });

    const preview = await previewStockyImport(dbA, data, "CAD");
    const counts = await applyStockyImport(dbA, BUYER, data, "CAD");

    expect(counts).toMatchObject({
      suppliers: { created: 1, reused: 0 },
      supplierProducts: { added: 2, alreadyLinked: 1 },
    });
    expect(preview).toEqual(counts);
    expect(counts.problems).toEqual([
      {
        file: "suppliers.csv",
        line: 3,
        message:
          "TWIN SUPPLY: Stocky has more than one supplier with this name. They become one supplier in ProPo, and the contact details on this line are not used.",
      },
    ]);
    expect(await prisma.supplier.findMany({ select: { name: true, contactName: true } })).toEqual([
      { name: "Twin Supply", contactName: "First" },
    ]);
  });

  it("ends the same when it is stopped at any point and the file is imported again", async () => {
    const data = stockyExport({ orders: orderRows() });
    const outcome = async () => ({
      suppliers: await prisma.supplier.findMany({
        select: { name: true, status: true, leadTimeDays: true, _count: { select: { skuMappings: true } } },
        orderBy: { name: "asc" },
      }),
      orders: await prisma.purchaseOrder.findMany({
        select: { poNumber: true, status: true, _count: { select: { lineItems: true, charges: true } } },
        orderBy: { poNumber: "asc" },
      }),
      levels: await prisma.replenishmentVariantRule.findMany({
        select: { variantGid: true, scopeKey: true, minimumQuantity: true, shelfLimitQuantity: true },
        orderBy: [{ variantGid: "asc" }, { scopeKey: "asc" }],
      }),
      averages: await prisma.variantAverageCost.count(),
      averageEvents: await prisma.averageCostEvent.count(),
      leadTimes: await prisma.leadTimeSnapshot.count(),
    });
    /** The shop's database, which goes away at its save number `failing`. */
    const breaking = (failing: number) => {
      let saves = 0;
      const db = new Proxy(dbA, {
        get(target, property) {
          const value = Reflect.get(target, property, target) as unknown;
          if (property !== "$transaction") return value;
          return (...args: unknown[]) => {
            if (++saves === failing) throw new Error("connection lost");
            return (value as (...args: unknown[]) => unknown).apply(target, args);
          };
        },
      });
      return { db, saves: () => saves };
    };

    const whole = breaking(0);
    await applyStockyImport(whole.db, BUYER, data, "CAD");
    const expected = await outcome();
    expect(expected.suppliers.filter((supplier) => supplier.leadTimeDays !== null)).toHaveLength(1);
    expect(whole.saves()).toBeGreaterThan(8);

    for (let failing = 1; failing <= whole.saves(); failing++) {
      await emptyShop();
      await expect(applyStockyImport(breaking(failing).db, BUYER, data, "CAD")).rejects.toThrow("connection lost");
      await applyStockyImport(dbA, BUYER, data, "CAD");
      expect(await outcome(), `stopped at save ${failing}`).toEqual(expected);
    }
  }, 60_000);

  it("reuses a supplier of the same name in any case, archived or not, and keeps its details", async () => {
    const { id } = await createSupplier(dbA, BUYER, { ...profile("EURO GOODS"), contactName: "Kept" });
    await setSupplierArchived(dbA, BUYER, id, true);

    const counts = await applyStockyImport(dbA, BUYER, stockyExport(), "CAD");

    expect(counts.suppliers).toEqual({ created: 2, reused: 1, archived: 0, fromVendors: 0 });
    const kept = await prisma.supplier.findUniqueOrThrow({ where: { id } });
    expect(kept).toMatchObject({ name: "EURO GOODS", contactName: "Kept", currency: "USD" });
    // Stocky's cost is in EUR and the supplier in ProPo uses USD (R251-5).
    const [mapping] = await prisma.supplierSkuMapping.findMany({ where: { supplierId: id } });
    expect(mapping).toMatchObject({ shopifyVariantId: RED, supplierCost: null });
    expect(counts.problems.map((p) => p.message)).toContain(
      "Euro Goods: Stocky lists its costs in EUR, but the supplier in ProPo uses USD, so its product costs were left empty.",
    );
    expect(
      await prisma.purchasingEvent.findFirst({
        where: { subjectId: id, action: "supplier.products_added" },
        select: { details: true },
      }),
    ).toEqual({ details: { count: 1, source: "stocky" } });
  });

  it("does not touch or reuse another shop's suppliers", async () => {
    const { id: theirs } = await createSupplier(dbB, BUYER, profile("Acme Wholesale"));

    await applyStockyImport(dbA, BUYER, stockyExport(), "CAD");

    expect((await suppliersOf(dbB)).map((s) => s.id)).toEqual([theirs]);
    expect(await prisma.supplierSkuMapping.count({ where: { supplierId: theirs } })).toBe(0);
    expect((await suppliersOf(dbA)).map((s) => s.name)).toEqual([
      "Acme Wholesale",
      "Bad Email Co",
      "Euro Goods",
    ]);
    expect(await prisma.replenishmentVariantRule.count({ where: { shopId: dbB.authority.shopId } })).toBe(0);
  });

  it("keeps how the last import stands, for its own shop only", async () => {
    expect(await readLastImport(dbA)).toBeNull();
    await recordImportStarted(dbA, BUYER);
    expect(await readLastImport(dbA)).toMatchObject({ finished: false, orders: null });
    await recordPartAdded(dbA, BUYER, { added: 900, alreadyImported: 100, left: 1, next: "77" });
    expect(await readLastImport(dbA)).toMatchObject({
      finished: false,
      orders: { done: 1_000, left: 1, next: "77" },
    });
    await recordPartAdded(dbA, BUYER, { added: 1, alreadyImported: 1_000, left: 0, next: null });
    expect(await readLastImport(dbA)).toMatchObject({ finished: true, orders: null });
    expect(await readLastImport(dbB)).toBeNull();
  });

  it("previews purchase orders without adding any", async () => {
    const counts = await previewStockyImport(dbA, stockyExport({ orders: orderRows() }), "CAD");

    expect(counts.purchaseOrders).toMatchObject({ added: 4, alreadyImported: 0, open: 2, deleted: 1 });
    expect(counts.suppliers.fromVendors).toBe(1);
    expect(await prisma.purchaseOrder.count()).toBe(0);
  });

  it("imports purchase orders as a record, keeping open ones receivable, without touching stock", async () => {
    const counts = await applyStockyImport(dbA, BUYER, stockyExport({ orders: orderRows() }), "CAD");

    expect(counts.purchaseOrders).toMatchObject({ added: 4, alreadyImported: 0, open: 2, deleted: 1 });
    expect(counts.suppliers.fromVendors).toBe(1);
    expect(counts.purchaseOrders).toMatchObject({ relocated: 3, relocatedTo: "Location 501" });
    const suppliers = await suppliersOf(dbA);
    const byName = new Map(suppliers.map((s) => [s.name, s]));
    expect(byName.get("Shoreline Goods")).toMatchObject({ status: "ACTIVE", currency: "CAD" });

    const orders = (
      await prisma.purchaseOrder.findMany({
        include: { lineItems: { orderBy: { position: "asc" } }, charges: { orderBy: { position: "asc" } } },
      })
    ).sort((a, b) => (a.poNumber! < b.poNumber! ? -1 : 1));
    expect(orders.map((o) => [o.poNumber, o.status, o.supplierId, o.currency, o.locationId, o.poSequence])).toEqual([
      ["STOCKY-1001", "RECEIVED", byName.get("Acme Wholesale")!.id, "CAD", WAREHOUSE, null],
      // Stocky let two orders share a number; the second keeps its Stocky ID.
      ["STOCKY-1001-304", "CANCELLED", byName.get("Euro Goods")!.id, "EUR", WAREHOUSE, null],
      ["STOCKY-1002", "ORDERED", byName.get("Shoreline Goods")!.id, "CAD", WAREHOUSE, null],
      // Made out to a vendor named like a supplier: that supplier, any case.
      ["STOCKY-1003", "PARTIAL", byName.get("Acme Wholesale")!.id, "CAD", WAREHOUSE, null],
    ]);
    const [received, rejected, ordered] = orders;
    expect(received!.creationKey).toBe("stocky-po:301");
    expect(received!.notes).toBe("Autumn restock");
    expect(received!.expectedOn?.toISOString().slice(0, 10)).toBe("2026-11-20");
    expect(received!.fullyReceivedAt?.getTime()).toBeGreaterThan(received!.orderedAt!.getTime());
    expect(
      received!.lineItems.map((l) => [l.shopifyVariantId, l.orderedQty, l.receivedQty, l.cancelledQty, l.unitCost.toFixed(), l.sku, l.vendorSku]),
    ).toEqual([
      [BLUE, 10, 10, 0, "4.5", "W-1", "AC-1"],
      [RED, 5, 3, 2, "9", null, null],
    ]);
    expect(received!.charges.map((c) => [c.kind, c.amount.toFixed(2)])).toEqual([
      ["SHIPPING", "12.50"],
      ["DISCOUNT", "2.00"],
    ]);
    // Charges are spread over the lines like any other order's: 10.50 by cost, 45 to 27.
    const shares = (lines: NonNullable<typeof received>["lineItems"]) =>
      lines.map((l) => [l.allocatedChargesTotal?.toFixed(2), l.allocatedLandedCost?.toFixed(4)]);
    expect(shares(received!.lineItems)).toEqual([
      ["6.56", "0.6560"],
      ["3.94", "1.3133"],
    ]);
    const { po: reallocated } = await persistAllocation(dbA, received!.id);
    expect(shares(reallocated.lineItems)).toEqual(shares(received!.lineItems));
    expect(rejected!.cancelledAt).not.toBeNull();
    expect(rejected!.charges.map((c) => [c.kind, c.amount.toFixed(2)])).toEqual([["SHIPPING", "3.00"]]);
    expect(ordered!.lineItems.map((l) => [l.orderedQty, l.receivedQty, l.cancelledQty])).toEqual([[4, 0, 0]]);

    // The received order measured the supplier's lead time: ordered 20 days ago, last units 10 days ago.
    const acme = await prisma.supplier.findUniqueOrThrow({ where: { id: byName.get("Acme Wholesale")!.id } });
    expect(acme.leadTimeDays).toBeCloseTo(10, 3);
    expect(await prisma.leadTimeSnapshot.count()).toBe(1);

    expect(
      await prisma.purchasingEvent.findFirst({
        where: { subjectId: received!.id },
        select: { action: true, details: true },
      }),
    ).toEqual({
      action: "purchase_order.imported",
      details: { poNumber: "STOCKY-1001", source: "stocky", lineCount: 2 },
    });
    // Nothing is received again: no receipts, nothing on hand changes.
    expect(await prisma.purchaseOrderReceipt.count()).toBe(0);
    expect(await prisma.purchaseOrder.count({ where: { shopId: dbB.authority.shopId } })).toBe(0);
  });

  it("adds no purchase order or vendor supplier twice", async () => {
    await applyStockyImport(dbA, BUYER, stockyExport({ orders: orderRows() }), "CAD");

    const again = await applyStockyImport(dbA, BUYER, stockyExport({ orders: orderRows() }), "CAD");

    expect(again.purchaseOrders).toMatchObject({ added: 0, alreadyImported: 4, open: 0, deleted: 1 });
    expect(again.suppliers.fromVendors).toBe(0);
    expect(await prisma.purchaseOrder.count()).toBe(4);
    expect(await prisma.supplier.count({ where: { name: "Shoreline Goods" } })).toBe(1);
  });

  it("uses a vendor supplier someone else created while the import ran", async () => {
    const data = exportWith({
      "purchase_order_items.csv": stockyCsv(PURCHASE_ORDER_ITEM_COLUMNS, [
        {
          "Purchase order ID": "501",
          "Purchase order number": "5001",
          "Vendor name": "Shoreline Goods",
          "Ordered at": daysAgo(3),
          "Variant Shopify ID": "1001",
          "Quantity ordered": "4",
          Status: "not delivered",
        },
      ]),
    });
    let theirs: { id: string } | null = null;
    // The import's first transaction creates the vendor's supplier.
    const racing = new Proxy(dbA, {
      get(target, property, receiver) {
        if (property !== "$transaction" || theirs) return Reflect.get(target, property, receiver);
        return async (...args: Parameters<TenantDb["$transaction"]>) => {
          theirs = await createSupplier(dbA, BUYER, profile("SHORELINE GOODS"));
          return target.$transaction(...args);
        };
      },
    });

    const counts = await applyStockyImport(racing, BUYER, data, "CAD");

    expect(counts.suppliers.fromVendors).toBe(0);
    expect(counts.purchaseOrders).toMatchObject({ added: 1, open: 1 });
    expect(await prisma.purchaseOrder.findFirstOrThrow({ select: { supplierId: true } })).toEqual({
      supplierId: theirs!.id,
    });
    expect(await prisma.supplier.count()).toBe(1);
  });

  /** One purchase order of one line, open and made out to Euro Goods (EUR) unless the row says otherwise. */
  function euroOrder(id: string, row: Record<string, string> = {}): Record<string, string> {
    return {
      "Purchase order ID": id,
      "Purchase order number": id,
      "Supplier ID": "12",
      "Purchase order created at": "2025-03-01T10:00:00-05:00",
      "Ordered at": daysAgo(3),
      "Receive location Shopify ID": "501",
      "Variant Shopify ID": "1001",
      "Quantity ordered": "4",
      Status: "not delivered",
      "Cost price locked": "4",
      ...row,
    };
  }

  it("dates orders as Stocky did (R264-2)", async () => {
    await applyStockyImport(dbA, BUYER, stockyExport({ orders: [euroOrder("701")] }), "CAD");
    const imported = await prisma.purchaseOrder.findFirstOrThrow({ where: { creationKey: "stocky-po:701" } });
    expect(imported.createdAt).toEqual(new Date("2025-03-01T15:00:00Z"));
  });

  it("brings archived orders in archived and not incoming (R264-3)", async () => {
    const archived = { "Purchase order archived": "true" };
    const counts = await applyStockyImport(
      dbA,
      BUYER,
      stockyExport({ orders: [
        euroOrder("711", archived),
        euroOrder("712", { ...archived, Status: "delivered", "Received at": daysAgo(1) }),
        euroOrder("712", archived),
      ] }),
      "CAD",
    );
    expect(counts.purchaseOrders).toMatchObject({ added: 2, open: 0 });
    const orders = await prisma.purchaseOrder.findMany({ orderBy: { poNumber: "asc" } });
    expect(orders.map((o) => [o.status, o.archivedAt !== null, o.closedAt !== null, o.cancelledAt !== null])).toEqual([
      ["CANCELLED", true, false, true],
      ["CLOSED", true, true, false],
    ]);
  });

  it("says on an open order in another currency that it has no exchange rate, and flags a missing cost (R264-4, R264-5)", async () => {
    const counts = await applyStockyImport(
      dbA,
      BUYER,
      stockyExport({ orders: [
        euroOrder("721", { "Purchase order comment": "Call first", "Cost price locked": "" }),
        euroOrder("722", { Status: "delivered", "Received at": daysAgo(1) }),
        euroOrder("722"),
        euroOrder("723", { Status: "delivered", "Received at": daysAgo(1) }),
        euroOrder("724", { "Supplier ID": "11" }),
      ] }),
      "CAD",
    );
    expect(counts.purchaseOrders.withoutRate).toBe(2);
    const orders = await prisma.purchaseOrder.findMany({
      orderBy: { poNumber: "asc" },
      include: { lineItems: true },
    });
    expect(orders.map((o) => o.notes)).toEqual([
      "Imported from Stocky without an exchange rate. Set one before receiving, so that average costs are updated.\n\nCall first",
      "Imported from Stocky without an exchange rate, so receiving the rest does not update average costs.",
      null,
      null,
    ]);
    expect(orders[0]!.lineItems.map((l) => [l.unitCost.toFixed(), l.manualCostOverride])).toEqual([["0", false]]);
    expect(orders[3]!.lineItems.map((l) => [l.unitCost.toFixed(), l.manualCostOverride])).toEqual([["4", true]]);
  });

  it("adds a long history in parts of 1,000 orders, and later parts touch nothing else (R264-8)", async () => {
    // Eight lines an order, as in a real export; the last order is a new vendor's.
    const rows = Array.from({ length: 1_001 }, (_, i) =>
      Array.from({ length: 8 }, () =>
        euroOrder(String(10_000 + i), {
          Shipping: "5",
          "Shipping local": "5",
          Status: "delivered",
          "Received at": daysAgo(1),
          ...(i === 1_000 ? { "Supplier ID": "", "Vendor name": "Last Vendor" } : {}),
        }),
      ),
    ).flat();
    const data = stockyExport({ orders: rows });

    const preview = await previewStockyImport(dbA, data, "CAD");
    expect(preview.purchaseOrders).toMatchObject({ added: 1_001, left: 0 });
    expect(preview.suppliers.fromVendors).toBe(1);

    const started = Date.now();
    const first = await applyStockyImport(dbA, BUYER, data, "CAD");
    const seconds = (Date.now() - started) / 1000;
    console.info(`1,000 Stocky orders of 8 lines imported in ${seconds.toFixed(1)} s`);
    expect(first.purchaseOrders).toMatchObject({
      added: 1_000,
      alreadyImported: 0,
      left: 1,
      next: data.purchaseOrders[1_000]!.number,
    });

    // A level changed between two parts stays as the merchant set it.
    await prisma.replenishmentVariantRule.updateMany({
      where: { scopeKey: "SHOP", variantGid: BLUE },
      data: { minimumQuantity: 77 },
    });
    const second = await continueStockyImport(dbA, BUYER, data, "CAD");
    expect(second.purchaseOrders).toMatchObject({
      added: 1,
      alreadyImported: 1_000,
      left: 0,
      next: null,
    });
    expect(second.suppliers).toMatchObject({ created: 0, fromVendors: 1 });
    expect(await dbA.purchaseOrder.count()).toBe(1_001);
    expect(
      await prisma.replenishmentVariantRule.findFirst({ where: { scopeKey: "SHOP", variantGid: BLUE } }),
    ).toMatchObject({ minimumQuantity: 77 });

    const third = await continueStockyImport(dbA, BUYER, data, "CAD");
    expect(third.purchaseOrders).toMatchObject({ added: 0, alreadyImported: 1_001, left: 0 });
  }, 600_000);

  function exportWith(files: Record<string, string>): StockyExport {
    return readStockyExport(
      stockyZip({
        "manifest.json": STOCKY_MANIFEST,
        "suppliers.csv": stockyCsv(SUPPLIER_COLUMNS, []),
        "supplier_variant_costs.csv": stockyCsv(SUPPLIER_PRODUCT_COLUMNS, []),
        "product_variants.csv": stockyCsv(VARIANT_COLUMNS, []),
        ...files,
      }),
    );
  }

  it("leaves out levels for a location that is not synced, in the check and the import (R251-2)", async () => {
    const data = exportWith({
      "min_max_available.csv": stockyCsv(LOCATION_LEVEL_COLUMNS, [
        { "Location Shopify ID": "999", "Variant Shopify ID": "1001", "Minimum stock": "3" },
        { "Location Shopify ID": "999", "Variant Shopify ID": "1002", "Minimum stock": "3" },
        { "Location Shopify ID": "501", "Variant Shopify ID": "1001", "Minimum stock": "4" },
      ]),
    });
    const leftOut = "Location 999 is not in your synced locations, so its 2 level rows were left out.";

    const check = await previewStockyImport(dbA, data, "CAD");
    expect(check.levels).toMatchObject({ variants: 1, atLocations: 1, notInLocations: 2 });
    expect(check.problems.map((p) => p.message)).toEqual([leftOut]);

    const done = await applyStockyImport(dbA, BUYER, data, "CAD");
    expect(done.levels).toMatchObject({ variants: 1, atLocations: 1, notInLocations: 2, alreadySet: false });
    expect(done.problems.map((p) => p.message)).toEqual([leftOut]);
    expect(
      await prisma.replenishmentVariantRule.findMany({ select: { scopeKey: true, variantGid: true, minimumQuantity: true } }),
    ).toEqual([{ scopeKey: WAREHOUSE, variantGid: BLUE, minimumQuantity: 4 }]);
  });

  it("leaves costs empty when the supplier's currency is refused and the store's is used (R251-5)", async () => {
    const data = exportWith({
      "suppliers.csv": stockyCsv(SUPPLIER_COLUMNS, [
        { "Supplier ID": "31", Name: "Odd Money Co", Hidden: "false", Currency: "euro" },
      ]),
      "supplier_variant_costs.csv": stockyCsv(SUPPLIER_PRODUCT_COLUMNS, [
        { "Supplier ID": "31", "Variant Shopify ID": "1001", "Local cost price": "3.00" },
      ]),
    });

    const counts = await applyStockyImport(dbA, BUYER, data, "CAD");

    const [supplier] = await suppliersOf(dbA);
    expect(supplier).toMatchObject({ name: "Odd Money Co", currency: "CAD" });
    expect(await prisma.supplierSkuMapping.findMany({ select: { shopifyVariantId: true, supplierCost: true } })).toEqual([
      { shopifyVariantId: BLUE, supplierCost: null },
    ]);
    expect(counts.problems.map((p) => p.message)).toContain(
      "Odd Money Co: Stocky lists its costs in EURO, but the supplier in ProPo uses CAD, so its product costs were left empty.",
    );
  });

  it("imports a 50,000-variant catalog in one go without a transaction timing out", async () => {
    const COUNT = 50_000;
    const ids = Array.from({ length: COUNT }, (_, i) => String(2_000_000 + i));
    const shopId = dbA.authority.shopId;
    try {
      for (let i = 0; i < COUNT; i += 5_000) {
        await prisma.shopifyVariantFact.createMany({
          data: ids.slice(i, i + 5_000).map((id) => completeVariantData({ id, shopId, productId: "101" })),
        });
      }
      // The worst case for planning: statistics that say the levels table is
      // empty while this import fills it, as on a new or emptied database.
      // Postgres then reads the shop's whole scope for each lookup (90 s here
      // with 1,000-variant lookups, 108 s to 259 s on CI).
      await prisma.$executeRawUnsafe(`ANALYZE "ReplenishmentVariantRule", "VariantAverageCost"`);
      const data = readStockyExport(
        stockyZip({
          "manifest.json": STOCKY_MANIFEST,
          "suppliers.csv": stockyCsv(SUPPLIER_COLUMNS, [
            { "Supplier ID": "21", Name: "Big Wholesale", Hidden: "false", Currency: "base" },
          ]),
          "supplier_variant_costs.csv": stockyCsv(
            SUPPLIER_PRODUCT_COLUMNS,
            ids.map((id) => ({ "Supplier ID": "21", "Variant Shopify ID": id, "Base cost price": "1.25" })),
          ),
          "product_variants.csv": stockyCsv(
            VARIANT_COLUMNS,
            ids.map((id, i) => ({ "Variant Shopify ID": id, "Minimum stock": String(i % 7), "Shelf limit": "50", "Average cost": "9.123456" })),
          ),
        }),
      );

      const started = Date.now();
      const counts = await applyStockyImport(dbA, BUYER, data, "CAD");
      const seconds = (Date.now() - started) / 1000;

      expect(counts).toMatchObject({
        suppliers: { created: 1 },
        supplierProducts: { added: COUNT, notInCatalog: 0 },
        levels: { variants: COUNT, storeWide: COUNT, atLocations: 0, notInCatalog: 0 },
        averageCosts: { set: COUNT, alreadySet: 0, notInCatalog: 0 },
      });
      expect(await prisma.supplierSkuMapping.count()).toBe(COUNT);
      // A bound for CI runners, well above what a merchant would wait for an upload.
      expect(seconds).toBeLessThan(120);
    } finally {
      await prisma.$executeRawUnsafe(
        `TRUNCATE TABLE "SupplierSkuMapping", "ReplenishmentVariantRule", "ReplenishmentLevelChange" CASCADE`,
      );
      for (let i = 0; i < COUNT; i += 5_000) {
        await prisma.shopifyVariantFact.deleteMany({ where: { id: { in: ids.slice(i, i + 5_000) } } });
      }
    }
  }, 300_000);

  it("sets levels that differ from variant to variant in few saves (R251-4)", async () => {
    const COUNT = 3_000;
    const ids = Array.from({ length: COUNT }, (_, i) => String(3_000_000 + i));
    const shopId = dbA.authority.shopId;
    try {
      await prisma.shopifyVariantFact.createMany({
        data: ids.map((id) => completeVariantData({ id, shopId, productId: "101" })),
      });
      // 350 different pairs of minimum and shelf limit, from 50 minimums and 70 shelf limits.
      const data = exportWith({
        "product_variants.csv": stockyCsv(
          VARIANT_COLUMNS,
          ids.map((id, i) => ({
            "Variant Shopify ID": id,
            "Minimum stock": String(i % 50),
            "Shelf limit": String(60 + (i % 70)),
          })),
        ),
      });

      const started = Date.now();
      const counts = await applyStockyImport(dbA, BUYER, data, "CAD");
      const seconds = (Date.now() - started) / 1000;

      expect(counts.levels).toMatchObject({ variants: COUNT, storeWide: COUNT });
      const saves = await prisma.replenishmentLevelChange.groupBy({ by: ["batchId"], _count: true });
      expect(saves).toHaveLength(120);
      const sample = await prisma.replenishmentVariantRule.findFirstOrThrow({
        where: { variantGid: `gid://shopify/ProductVariant/${ids[123]}` },
      });
      expect(sample).toMatchObject({ minimumQuantity: 23, shelfLimitQuantity: 60 + 53 });
      expect(seconds).toBeLessThan(60);
    } finally {
      await prisma.$executeRawUnsafe(`TRUNCATE TABLE "ReplenishmentVariantRule", "ReplenishmentLevelChange" CASCADE`);
      await prisma.shopifyVariantFact.deleteMany({ where: { id: { in: ids } } });
    }
  }, 180_000);
});
