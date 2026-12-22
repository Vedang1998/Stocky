/**
 * Importing a Stocky data export against PostgreSQL through the tenant
 * database wrapper: what is created, what is reused, what is left out, that
 * a second import changes nothing, and that another shop is untouched. The
 * export is synthetic (see test-utils/stocky-export.ts).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Prisma, type PrismaClient } from "@prisma/client";
import type { PurchasingActor } from "../../../services/purchasing/actor.server";
import { createSupplier, setSupplierArchived } from "../../../services/purchasing/suppliers.server";
import { readStockyExport, type StockyExport } from "../../../services/stocky-import/stocky-export.server";
import { SHOP_SCOPE } from "../../../lib/replenishment/scope";
import {
  applyStockyImport,
  previewStockyImport,
} from "../../../services/stocky-import/stocky-import.server";
import {
  LOCATION_LEVEL_COLUMNS,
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

function stockyExport(): StockyExport {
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
        { "Variant Shopify ID": "1001", "Minimum stock": "5", "Shelf limit": "40" },
        { "Variant Shopify ID": "1002", "Minimum stock": "5", "Shelf limit": "40" },
        { "Variant Shopify ID": "1009", "Lead time": "3" },
      ]),
      "min_max_available.csv": stockyCsv(LOCATION_LEVEL_COLUMNS, [
        { "Location Shopify ID": "501", "Variant Shopify ID": "1001", "Maximum stock": "10" },
      ]),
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

  beforeEach(async () => {
    await prisma.$executeRawUnsafe(
      `TRUNCATE TABLE "PurchasingEvent", "SupplierSkuMapping", "Supplier",
         "ReplenishmentVariantRule", "ReplenishmentLevelChange" CASCADE`,
    );
  });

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

  it("shows what it would do without changing anything", async () => {
    const counts = await previewStockyImport(dbA, stockyExport(), "CAD");

    expect(counts).toMatchObject({
      suppliers: { created: 3, reused: 0, archived: 1 },
      supplierProducts: { added: 2, alreadyLinked: 0, notInCatalog: 1 },
      levels: { variants: 2, storeWide: 2, atLocations: 1, notInCatalog: 1, alreadySet: false },
    });
    expect(counts.problems.map((p) => p.message)).toEqual([
      "Bad Email Co: Contact email is not a valid address. It was left out.",
    ]);
    expect(await prisma.supplier.count()).toBe(0);
    expect(await prisma.replenishmentVariantRule.count()).toBe(0);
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

  it("reuses a supplier of the same name in any case, archived or not, and keeps its details", async () => {
    const { id } = await createSupplier(dbA, BUYER, { ...profile("EURO GOODS"), contactName: "Kept" });
    await setSupplierArchived(dbA, BUYER, id, true);

    const counts = await applyStockyImport(dbA, BUYER, stockyExport(), "CAD");

    expect(counts.suppliers).toEqual({ created: 2, reused: 1, archived: 0 });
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
      // A live database already holds other shops' levels and keeps planner
      // statistics for them. Without that, this shop's rules grow from an
      // empty table, the planner scans them for each save until autovacuum
      // catches up, and the run time follows the runner (108 s to 259 s on CI).
      for (let i = 0; i < COUNT; i += 5_000) {
        await prisma.replenishmentVariantRule.createMany({
          data: ids.slice(i, i + 5_000).map((id) => ({
            shopId: dbB.authority.shopId,
            variantGid: `gid://shopify/ProductVariant/${id}`,
            scopeKey: SHOP_SCOPE,
            minimumQuantity: 1,
          })),
        });
      }
      await prisma.$executeRawUnsafe(`ANALYZE "ReplenishmentVariantRule"`);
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
            ids.map((id, i) => ({ "Variant Shopify ID": id, "Minimum stock": String(i % 7), "Shelf limit": "50" })),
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
