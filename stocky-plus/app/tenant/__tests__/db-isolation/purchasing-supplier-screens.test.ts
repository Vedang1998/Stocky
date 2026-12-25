/**
 * The supplier pages against PostgreSQL through the tenant database wrapper:
 * what their forms accept and refuse, what another shop can reach, and what
 * the pages show from real loader data.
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
import { Prisma, type PrismaClient } from "@prisma/client";
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import type { PurchasingActionResult } from "../../../services/purchasing/action-result.server";
import type { PurchasingActor } from "../../../services/purchasing/actor.server";
import { parseCsvRecords } from "../../../services/purchasing/csv-import.server";
import { PurchasingError } from "../../../services/purchasing/errors";
import { exportSupplierProducts } from "../../../services/purchasing/supplier-export.server";
import { createPurchaseOrderDraft } from "../../../services/purchasing/purchase-orders.server";
import {
  createSupplierFromForm,
  runSupplierIntent,
} from "../../../services/purchasing/supplier-actions.server";
import { lockSupplier } from "../../../services/purchasing/supplier-records.server";
import {
  addPriceTier,
  addSupplierProducts,
  createSupplier,
  deleteSupplier,
  listSuppliers,
  removePriceTier,
  removeSupplierProduct,
  saveSupplierProduct,
  setSupplierArchived,
  updateSupplier,
} from "../../../services/purchasing/suppliers.server";
import { supplierTermFields } from "../../../lib/purchasing/supplier-terms";
import { CHANGED_SINCE_SHOWN_MESSAGE, shownValues } from "../../../lib/shown-values";
import { renderRoute, unsafeWirePaths } from "../../../test-utils/render-route";
import {
  completeLocationData,
  completeProductData,
  completeVariantData,
} from "../../../../scripts/tenant-enforcement/tests/pr5-f3-test-helpers";
import { issueTenantAuthority } from "../../authority.server";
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
vi.mock("../../../services/purchasing/actor.server", async (original) => ({
  ...(await original<
    typeof import("../../../services/purchasing/actor.server")
  >()),
  requirePurchasingContext,
}));

const BUYER: PurchasingActor = { type: "STAFF", id: "42" };
const TODAY = "2026-11-10";

const BLUE = "gid://shopify/ProductVariant/201";
const RED = "gid://shopify/ProductVariant/202";
const SHOP_B_VARIANT = "gid://shopify/ProductVariant/901";
const WAREHOUSE = "gid://shopify/Location/401";

/** Shopify answering the shop-profile query; it knows no variants. */
const admin = {
  graphql: async () =>
    new Response(
      JSON.stringify({
        data: {
          shop: { currencyCode: "USD", ianaTimezone: "America/New_York" },
        },
      }),
    ),
} as never;

const PROFILE_FIELDS = {
  name: "Acme Supply",
  currency: "USD",
  contactEmail: "orders@acme.example",
};

function profileInput(name: string) {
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

function redirectedTo(result: PurchasingActionResult | Response): string {
  if (!(result instanceof Response)) {
    throw new Error(
      `Expected a redirect: ${result.ok ? result.notice : result.error}`,
    );
  }
  return result.headers.get("Location") ?? "";
}

/**
 * A TenantDb whose first transaction starts only after `competitor` has run:
 * the request has done its reads outside the transaction, and another request
 * finishes in between.
 */
function raceBeforeTransaction(base: TenantDb, competitor: () => Promise<unknown>): TenantDb {
  let done = false;
  return new Proxy(base, {
    get(target, key, receiver) {
      const value = Reflect.get(target, key, receiver);
      if (key !== "$transaction" || done) return value;
      return async (...args: unknown[]) => {
        done = true;
        await competitor();
        return (value as (...a: unknown[]) => Promise<unknown>).apply(target, args);
      };
    },
  }) as TenantDb;
}

/** Waits until some backend is blocked on a lock, such as an INSERT behind an uncommitted duplicate key. */
async function waitForBlockedBackend(prisma: PrismaClient): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const [{ n }] = await prisma.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted`;
    if (n > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("no backend blocked on a lock within 10 seconds");
}

describe("supplier pages", () => {
  let prisma: PrismaClient;
  let dbA: TenantDb;
  let dbB: TenantDb;

  const shopA = () => ({ admin, db: dbA, actor: BUYER });
  const shopB = () => ({ admin, db: dbB, actor: BUYER });

  beforeAll(async () => {
    const ctx = await resetAndEnforce();
    prisma = ctx.migrationPrisma;
    await ctx.runtimePrisma.$disconnect();
    const shops = await seedTwoShops(prisma);
    await seedActivePlans(prisma, [shops.shopA, shops.shopB]);

    await prisma.shopifyProductFact.createMany({
      data: [
        {
          ...completeProductData({ id: "101", shopId: shops.shopA.id }),
          title: "Widget",
          vendor: "Acme Goods",
        },
        {
          ...completeProductData({ id: "109", shopId: shops.shopB.id }),
          title: "Gadget",
          vendor: "Shop B Goods",
        },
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
          sku: "G-1",
        },
      ],
    });
    await prisma.shopifyLocationFact.create({
      data: {
        ...completeLocationData({ id: "401", shopId: shops.shopA.id }),
        name: "Warehouse",
      },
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
      `TRUNCATE TABLE "PurchasingEvent", "PurchaseOrderCharge", "POLineItem",
         "PurchaseOrder", "VolumePriceTier", "SupplierSkuMapping",
         "LeadTimeSnapshot", "Supplier" CASCADE`,
    );
    vi.clearAllMocks();
    requireAdminTenant.mockResolvedValue({ admin, db: dbA });
    requirePurchasingContext.mockResolvedValue(shopA());
  });

  afterAll(async () => {
    await prisma?.$disconnect();
  });

  const submit = (
    supplierId: string,
    fields: Record<string, string>,
    context = shopA(),
  ) => runSupplierIntent(context, supplierId, formData(fields));

  async function supplier(name = "Acme Supply") {
    return (await createSupplier(dbA, BUYER, profileInput(name))).id;
  }

  async function mappings(supplierId: string) {
    return prisma.supplierSkuMapping.findMany({
      where: { supplierId },
      orderBy: { shopifyVariantId: "asc" },
    });
  }

  describe("new-supplier form", () => {
    it("creates the supplier and opens its page", async () => {
      const result = await createSupplierFromForm(
        shopA(),
        formData({ intent: "create", ...PROFILE_FIELDS, currency: "eur" }),
      );

      const [created] = await prisma.supplier.findMany();
      expect(redirectedTo(result)).toBe(`/app/suppliers/${created!.id}`);
      expect(created).toMatchObject({
        name: "Acme Supply",
        currency: "EUR",
        status: "ACTIVE",
      });
    });

    it("saves no preferred contact method from the form's Not set option", async () => {
      const result = await createSupplierFromForm(
        shopA(),
        formData({
          intent: "create",
          ...PROFILE_FIELDS,
          preferredContactMethod: "NONE",
        }),
      );
      const [created] = await prisma.supplier.findMany();
      const set = await submit(created!.id, {
        intent: "saveProfile",
        ...PROFILE_FIELDS,
        preferredContactMethod: "PORTAL",
      });
      const cleared = await submit(created!.id, {
        intent: "saveProfile",
        ...PROFILE_FIELDS,
        preferredContactMethod: "NONE",
      });

      expect(redirectedTo(result)).toBe(`/app/suppliers/${created!.id}`);
      expect(created!.preferredContactMethod).toBeNull();
      expect(set).toMatchObject({ ok: true });
      expect(cleared).toMatchObject({ ok: true });
      expect(
        (await prisma.supplier.findUniqueOrThrow({ where: { id: created!.id } }))
          .preferredContactMethod,
      ).toBeNull();
    });

    it.each([
      ["no name", { name: "" }, "name"],
      ["a currency that is not 3 letters", { currency: "US" }, "currency"],
      [
        "an email without a domain",
        { contactEmail: "orders@" },
        "contactEmail",
      ],
      [
        "a website that is not http",
        { website: "ftp://acme.example" },
        "website",
      ],
      ["a 3-letter country", { countryCode: "USA" }, "countryCode"],
      [
        "a negative lead time",
        { defaultLeadTimeDays: "-1" },
        "defaultLeadTimeDays",
      ],
      [
        "a fractional lead time",
        { defaultLeadTimeDays: "2.5" },
        "defaultLeadTimeDays",
      ],
      [
        "a tax rate above 100%",
        { defaultTaxRatePercent: "101" },
        "defaultTaxRatePercent",
      ],
      [
        "a minimum order with fractions of a cent",
        { minimumOrderValue: "10.001" },
        "minimumOrderValue",
      ],
      [
        "a contact method that does not exist",
        { preferredContactMethod: "FAX" },
        "preferredContactMethod",
      ],
    ])("refuses %s", async (_name, fields, field) => {
      const result = failed(
        await createSupplierFromForm(
          shopA(),
          formData({ intent: "create", ...PROFILE_FIELDS, ...fields }),
        ),
      );

      expect(result.fieldErrors[field]).toEqual(expect.any(String));
      expect(await prisma.supplier.count()).toBe(0);
    });

    it("refuses a second active supplier with the same name", async () => {
      await supplier("Acme Supply");

      const result = failed(
        await createSupplierFromForm(
          shopA(),
          formData({ ...PROFILE_FIELDS, name: "ACME supply" }),
        ),
      );

      expect(result.fieldErrors.name).toBe(
        'A supplier named "ACME supply" already exists.',
      );
      expect(await prisma.supplier.count()).toBe(1);
    });

    it("compares names literally, wildcards and backslashes included (SEC-28)", async () => {
      await supplier("Sweep Supplier 1");
      const create = (name: string) =>
        createSupplierFromForm(shopA(), formData({ ...PROFILE_FIELDS, name }));

      // "_" and "%" are ordinary characters, not wildcards.
      expect(redirectedTo(await create("Sweep_Supplier_1"))).toMatch(/^\/app\/suppliers\//);
      expect(redirectedTo(await create("%"))).toMatch(/^\/app\/suppliers\//);
      // A backslash is compared too: the second is refused, not a server error.
      expect(redirectedTo(await create("Dup\\Name\\"))).toMatch(/^\/app\/suppliers\//);
      expect(failed(await create("dup\\name\\")).fieldErrors.name).toBe(
        'A supplier named "dup\\name\\" already exists.',
      );

      const search = async (text: string) =>
        (await listSuppliers(dbA, { status: "ACTIVE", search: text })).suppliers
          .map((row) => row.name)
          .sort();
      expect(await search("%")).toEqual(["%"]);
      expect(await search("_")).toEqual(["Sweep_Supplier_1"]);
      expect(await search("\\")).toEqual(["Dup\\Name\\"]);
    });

    it("allows a name another shop already uses", async () => {
      await createSupplier(dbB, BUYER, profileInput("Acme Supply"));

      const result = await createSupplierFromForm(
        shopA(),
        formData(PROFILE_FIELDS),
      );

      expect(redirectedTo(result)).toMatch(/^\/app\/suppliers\/[a-z0-9]+$/);
      expect(await prisma.supplier.count()).toBe(2);
    });

    // R201-2/R261-1: the name check reads before writing, so a second request
    // can pass it while the first is still saving. Each test holds a
    // transaction open with "Race Supply" inserted, starts the write, waits
    // until the write is blocked on the unique index, then commits: the write
    // must end with the name-field message, not the database error.
    async function raceAgainstHeldName(write: () => Promise<unknown>) {
      let release!: () => void;
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      let inserted!: () => void;
      const insertedName = new Promise<void>((resolve) => {
        inserted = resolve;
      });
      const holder = dbA.$transaction(
        async (tx) => {
          await tx.supplier.create({ data: { name: "Race Supply" } });
          inserted();
          await released;
        },
        { timeout: 20_000 },
      );
      await insertedName;
      const outcome = write().then(
        () => undefined,
        (error: unknown) => error,
      );
      await waitForBlockedBackend(prisma);
      release();
      await holder;
      const error = await outcome;
      expect(error).toBeInstanceOf(PurchasingError);
      expect((error as PurchasingError).fieldErrors.name).toMatch(
        /^A supplier named "race supply" already exists\.$/i,
      );
    }

    it("refuses a new supplier whose name another request saved at the same moment (R201-2)", async () => {
      await raceAgainstHeldName(() => createSupplier(dbA, BUYER, profileInput("race supply")));
      expect(await prisma.supplier.count()).toBe(1);
    });

    it("refuses a rename to a name another request saved at the same moment", async () => {
      const { id } = await createSupplier(dbA, BUYER, profileInput("Other Supply"));
      await raceAgainstHeldName(() => updateSupplier(dbA, BUYER, id, profileInput("RACE SUPPLY")));
      expect((await prisma.supplier.findUniqueOrThrow({ where: { id } })).name).toBe("Other Supply");
    });

    it("refuses a restore when another request saved the same name at that moment", async () => {
      const { id } = await createSupplier(dbA, BUYER, profileInput("Race Supply"));
      await setSupplierArchived(dbA, BUYER, id, true);
      await raceAgainstHeldName(() => setSupplierArchived(dbA, BUYER, id, false));
      expect((await prisma.supplier.findUniqueOrThrow({ where: { id } })).status).toBe("ARCHIVED");
    });

    it("lets the database hold one active supplier per name, archived ones aside", async () => {
      await dbA.supplier.create({ data: { name: "Twin Supply" } });

      await expect(dbA.supplier.create({ data: { name: "TWIN supply" } })).rejects.toMatchObject({
        code: "P2002",
      });
      await dbA.supplier.create({
        data: { name: "twin supply", status: "ARCHIVED", archivedAt: new Date() },
      });
      await dbB.supplier.create({ data: { name: "Twin Supply" } });
      expect(await prisma.supplier.count()).toBe(3);
    });
  });

  describe("supplier page forms", () => {
    it("saves the profile and records which fields changed", async () => {
      const id = await supplier();

      const saved = succeeded(
        await submit(id, {
          intent: "saveProfile",
          ...PROFILE_FIELDS,
          defaultLeadTimeDays: "14",
          minimumOrderValue: "250.00",
        }),
      );

      expect(saved.notice).toBe("Supplier saved.");
      expect(
        await prisma.supplier.findUniqueOrThrow({ where: { id } }),
      ).toMatchObject({
        contactEmail: "orders@acme.example",
        defaultLeadTimeDays: 14,
        minimumOrderValue: new Prisma.Decimal("250"),
      });
      const events = await prisma.purchasingEvent.findMany({
        where: { subjectId: id, action: "supplier.updated" },
      });
      expect(events).toHaveLength(1);
      expect(events[0]!.details).toEqual({
        fields: ["contactEmail", "defaultLeadTimeDays", "minimumOrderValue"],
      });
    });

    it("refuses an invalid profile without saving any of it", async () => {
      const id = await supplier();

      const result = failed(
        await submit(id, {
          intent: "saveProfile",
          ...PROFILE_FIELDS,
          contactName: "New Name",
          defaultRestockDays: "731",
        }),
      );

      expect(result.intent).toBe("saveProfile");
      expect(result.fieldErrors.defaultRestockDays).toEqual(expect.any(String));
      expect(
        (await prisma.supplier.findUniqueOrThrow({ where: { id } }))
          .contactName,
      ).toBeNull();
    });

    it("adds a product once and reports products it cannot add", async () => {
      const id = await supplier();

      const first = succeeded(
        await submit(id, { intent: "addProduct", variantGid: BLUE }),
      );
      const again = succeeded(
        await submit(id, { intent: "addProduct", variantGid: BLUE }),
      );
      const otherShops = succeeded(
        await submit(id, { intent: "addProduct", variantGid: SHOP_B_VARIANT }),
      );
      const malformed = failed(
        await submit(id, { intent: "addProduct", variantGid: "201" }),
      );

      expect(first.notice).toBe("1 product added.");
      expect(again.notice).toBe(
        "No products added; 1 was already on this supplier.",
      );
      expect(otherShops.notice).toBe(
        "No products added; 1 is no longer in Shopify.",
      );
      expect(malformed.error).toEqual(expect.any(String));
      expect((await mappings(id)).map((m) => m.shopifyVariantId)).toEqual([
        BLUE,
      ]);
    });

    it("adds every product of a Shopify vendor, and only this shop's", async () => {
      const id = await supplier();

      const added = succeeded(
        await submit(id, { intent: "addVendor", vendor: "Acme Goods" }),
      );
      const otherShops = failed(
        await submit(id, { intent: "addVendor", vendor: "Shop B Goods" }),
      );

      expect(added.notice).toBe("2 products added.");
      expect(otherShops.error).toBe(
        'No products with the vendor "Shop B Goods" are in the synced catalog.',
      );
      expect((await mappings(id)).map((m) => m.shopifyVariantId)).toEqual([
        BLUE,
        RED,
      ]);
    });

    it.each([
      ["a minimum order quantity of zero", { moq: "0" }, "moq"],
      ["a negative pack size", { packSize: "-2" }, "packSize"],
      ["a fractional pack size", { packSize: "1.5" }, "packSize"],
      [
        "a cost with five decimals",
        { supplierCost: "1.23456" },
        "supplierCost",
      ],
      ["a negative cost", { supplierCost: "-1" }, "supplierCost"],
      [
        "a lead time over two years",
        { leadTimeDaysOverride: "731" },
        "leadTimeDaysOverride",
      ],
    ])("does not save product terms with %s", async (_name, fields, field) => {
      const id = await supplier();
      await addSupplierProducts(dbA, BUYER, id, [BLUE]);

      const result = failed(
        await submit(id, {
          intent: "saveProduct",
          variantGid: BLUE,
          moq: "6",
          packSize: "2",
          ...fields,
        }),
      );

      expect(result.fieldErrors[field]).toEqual(expect.any(String));
      expect(await mappings(id)).toMatchObject([{ moq: 1, packSize: 1 }]);
    });

    it("saves product terms and moves the preferred mark from another supplier", async () => {
      const other = await supplier("Other Supply");
      const id = await supplier();
      await saveSupplierProduct(dbA, BUYER, other, {
        variantGid: BLUE,
        vendorSku: null,
        moq: 1,
        packSize: 1,
        supplierCost: null,
        leadTimeDaysOverride: null,
        orderUnit: null,
        isPreferred: true,
      });

      const saved = succeeded(
        await submit(id, {
          intent: "saveProduct",
          variantGid: BLUE,
          vendorSku: "ACME-BLUE",
          moq: "6",
          packSize: "2",
          supplierCost: "7.2500",
          orderUnit: "case",
          isPreferred: "on",
        }),
      );

      expect(saved.notice).toBe("Product added.");
      expect(await mappings(id)).toMatchObject([
        {
          vendorSku: "ACME-BLUE",
          moq: 6,
          packSize: 2,
          supplierCost: new Prisma.Decimal("7.25"),
          orderUnit: "case",
          isPreferred: true,
        },
      ]);
      expect(await mappings(other)).toMatchObject([{ isPreferred: false }]);
    });

    it("adds price tiers without overlaps and removes them", async () => {
      const id = await supplier();
      await addSupplierProducts(dbA, BUYER, id, [BLUE]);

      succeeded(
        await submit(id, {
          intent: "addTier",
          variantGid: BLUE,
          minQty: "10",
          maxQty: "49",
          unitCost: "7.25",
        }),
      );
      const overlapping = failed(
        await submit(id, {
          intent: "addTier",
          variantGid: BLUE,
          minQty: "40",
          unitCost: "6.80",
        }),
      );
      const inverted = failed(
        await submit(id, {
          intent: "addTier",
          variantGid: BLUE,
          minQty: "60",
          maxQty: "50",
          unitCost: "6.80",
        }),
      );
      const notSold = failed(
        await submit(id, {
          intent: "addTier",
          variantGid: RED,
          minQty: "1",
          unitCost: "1",
        }),
      );

      expect(overlapping.fieldErrors.minQty).toBe(
        "This range overlaps the existing 10-49 tier.",
      );
      expect(inverted.fieldErrors.maxQty).toBe(
        "To quantity cannot be less than the from quantity.",
      );
      expect(notSold.error).toBe(
        "Add the product to this supplier before pricing it.",
      );
      const [tier] = await prisma.volumePriceTier.findMany();
      expect(tier).toMatchObject({ minQty: 10, maxQty: 49 });

      succeeded(await submit(id, { intent: "removeTier", tierId: tier!.id }));
      expect(await prisma.volumePriceTier.count()).toBe(0);
    });

    it("removes a product together with its price tiers", async () => {
      const id = await supplier();
      await addSupplierProducts(dbA, BUYER, id, [BLUE, RED]);
      await addPriceTier(dbA, BUYER, id, {
        variantGid: BLUE,
        minQty: 10,
        maxQty: null,
        unitCost: new Prisma.Decimal("7"),
      });
      const blue = (await mappings(id)).find(
        (m) => m.shopifyVariantId === BLUE,
      )!;

      const result = await submit(id, {
        intent: "removeProduct",
        mappingId: blue.id,
      });

      expect(redirectedTo(result)).toBe(`/app/suppliers/${id}`);
      expect((await mappings(id)).map((m) => m.shopifyVariantId)).toEqual([
        RED,
      ]);
      expect(await prisma.volumePriceTier.count()).toBe(0);
    });

    it("keeps an archived supplier read-only until it is restored", async () => {
      const id = await supplier();

      succeeded(await submit(id, { intent: "archive" }));
      const refused = failed(
        await submit(id, { intent: "addProduct", variantGid: BLUE }),
      );
      expect(refused.error).toBe(
        "This supplier is archived. Restore it before making changes.",
      );

      await supplier("Acme Supply");
      const clash = failed(await submit(id, { intent: "restore" }));
      expect(clash.fieldErrors.name).toBe(
        'A supplier named "Acme Supply" already exists.',
      );
    });

    it("deletes only a supplier that has no purchase orders", async () => {
      const unused = await supplier("Unused Supply");
      const used = await supplier("Used Supply");
      await addSupplierProducts(dbA, BUYER, used, [BLUE]);
      await createPurchaseOrderDraft(
        dbA,
        BUYER,
        {
          supplierId: used,
          locationGid: WAREHOUSE,
          lines: [
            {
              variantGid: BLUE,
              quantity: 1,
              unitCost: new Prisma.Decimal("1"),
            },
          ],
        },
        { today: TODAY },
      );

      expect(redirectedTo(await submit(unused, { intent: "delete" }))).toBe(
        "/app/suppliers",
      );
      expect(failed(await submit(used, { intent: "delete" })).error).toBe(
        "This supplier has purchase orders and cannot be deleted. Archive it instead.",
      );
      expect((await prisma.supplier.findMany()).map((s) => s.name)).toEqual([
        "Used Supply",
      ]);
    });

    it("treats a second delete of the same supplier as done, not a server error", async () => {
      const id = await supplier("Twice Supply");
      // The second request has read the supplier when the first one deletes
      // it, and then waits for the lock: a double submit.
      let raced = false;
      const racing = raceBeforeTransaction(dbA, async () => {
        raced = true;
        await prisma.supplier.delete({ where: { id } });
      });

      await expect(deleteSupplier(racing, BUYER, id)).resolves.toBeUndefined();
      expect(raced).toBe(true);
      expect(await prisma.supplier.count()).toBe(0);
      // The losing request records nothing; the page then goes to the list.
      expect(
        await prisma.purchasingEvent.count({ where: { subjectId: id, action: "supplier.deleted" } }),
      ).toBe(0);
    });

    it("records one removal when the same supplier product is removed twice at once", async () => {
      const id = await supplier("Twice Supply");
      await saveSupplierProduct(dbA, BUYER, id, {
        variantGid: BLUE,
        vendorSku: "TWICE-BLUE",
        moq: 1,
        packSize: 1,
        supplierCost: new Prisma.Decimal("5.00"),
        leadTimeDaysOverride: null,
        orderUnit: null,
        isPreferred: false,
      });
      const [mapping] = await mappings(id);
      // The second request has read the product when the first one removes
      // it, and then waits for the lock: a double submit.
      let raced = false;
      const racing = raceBeforeTransaction(dbA, async () => {
        raced = true;
        await removeSupplierProduct(dbA, BUYER, id, mapping!.id);
      });

      await expect(removeSupplierProduct(racing, BUYER, id, mapping!.id)).resolves.toBeUndefined();
      expect(raced).toBe(true);
      expect(await mappings(id)).toEqual([]);
      expect(
        await prisma.purchasingEvent.count({
          where: { subjectId: id, action: "supplier.product_removed" },
        }),
      ).toBe(1);
    });

    it("records one removal when the same price tier is removed twice at once", async () => {
      const id = await supplier("Twice Tier Supply");
      await addSupplierProducts(dbA, BUYER, id, [BLUE]);
      await addPriceTier(dbA, BUYER, id, {
        variantGid: BLUE,
        minQty: 10,
        maxQty: null,
        unitCost: new Prisma.Decimal("4.00"),
      });
      const tier = await prisma.volumePriceTier.findFirstOrThrow({ where: { supplierId: id } });
      // The second request has read the tier when the first one removes it,
      // and then waits for the lock: a double submit (R215-N2).
      let raced = false;
      const racing = raceBeforeTransaction(dbA, async () => {
        raced = true;
        await removePriceTier(dbA, BUYER, id, tier.id);
      });

      await expect(removePriceTier(racing, BUYER, id, tier.id)).resolves.toBeUndefined();
      expect(raced).toBe(true);
      expect(await prisma.volumePriceTier.count({ where: { supplierId: id } })).toBe(0);
      expect(
        await prisma.purchasingEvent.count({
          where: { subjectId: id, action: "supplier.price_tier_removed" },
        }),
      ).toBe(1);
    });

    // R208-2: changes to one supplier at the same moment take its lock in
    // turn, so the one that runs second gets a merchant answer, never a
    // database error. Each pair runs at once several times.
    const PAIRS = 10;
    const outcome = (result: PromiseSettledResult<unknown>): string => {
      if (result.status === "fulfilled") return "ok";
      const error = result.reason;
      return error instanceof PurchasingError ? error.code : `unexpected: ${String(error)}`;
    };

    it("answers a delete and a new purchase order for the same supplier at once with merchant answers", async () => {
      for (let pair = 0; pair < PAIRS; pair++) {
        const id = await supplier(`Race Supply ${pair}`);
        await addSupplierProducts(dbA, BUYER, id, [BLUE]);
        const results = await Promise.allSettled([
          deleteSupplier(dbA, BUYER, id),
          createPurchaseOrderDraft(
            dbA,
            BUYER,
            {
              supplierId: id,
              locationGid: WAREHOUSE,
              lines: [{ variantGid: BLUE, quantity: 1, unitCost: new Prisma.Decimal("1") }],
            },
            { today: TODAY },
          ),
        ]);
        const [deleted, created] = results.map(outcome);
        // Either the delete went first and the order finds no supplier, or
        // the order went first and the delete is refused.
        expect([
          ["ok", "not_found"],
          ["invalid_state", "ok"],
        ]).toContainEqual([deleted, created]);
        const orders = await prisma.purchaseOrder.count({ where: { supplierId: id } });
        expect(orders).toBe(created === "ok" ? 1 : 0);
      }
    });

    it("answers an archive and a delete of the same supplier at once with merchant answers", async () => {
      for (let pair = 0; pair < PAIRS; pair++) {
        const id = await supplier(`Archive Race ${pair}`);
        const results = await Promise.allSettled([
          setSupplierArchived(dbA, BUYER, id, true),
          deleteSupplier(dbA, BUYER, id),
        ]);
        const [archived, deleted] = results.map(outcome);
        expect(deleted).toBe("ok");
        expect(["ok", "not_found"]).toContain(archived);
        expect(await prisma.supplier.count({ where: { id } })).toBe(0);
      }
    });

    it("leaves no price tier behind when a tier is added while its product is removed", async () => {
      // R215-N3: a leftover tier would still price orders for the supplier.
      for (let pair = 0; pair < PAIRS; pair++) {
        const id = await supplier(`Tier Race ${pair}`);
        await addSupplierProducts(dbA, BUYER, id, [BLUE]);
        const [mapping] = await mappings(id);
        const results = await Promise.allSettled([
          addPriceTier(dbA, BUYER, id, {
            variantGid: BLUE,
            minQty: 10,
            maxQty: null,
            unitCost: new Prisma.Decimal("4.00"),
          }),
          removeSupplierProduct(dbA, BUYER, id, mapping!.id),
        ]);
        const [added, removed] = results.map(outcome);
        expect(removed).toBe("ok");
        expect(["ok", "invalid_input"]).toContain(added);
        expect(await mappings(id)).toEqual([]);
        expect(await prisma.volumePriceTier.count({ where: { supplierId: id } })).toBe(0);
      }
    });

    /** Holds the supplier's lock while `waiting` queues behind it, then runs `last` and lets go. */
    async function behindTheLock<T>(
      id: string,
      waiting: () => Promise<T>,
      last: (tx: TenantDb) => Promise<unknown> = async () => {},
    ): Promise<PromiseSettledResult<T>> {
      let result!: Promise<[PromiseSettledResult<T>]>;
      await dbA.$transaction(async (tx) => {
        await lockSupplier(tx, id);
        result = Promise.allSettled([waiting()]);
        await waitForBlockedBackend(prisma);
        await last(tx);
      });
      return (await result)[0];
    }

    it("adds a price tier after waiting for an unrelated change to the supplier (R246-1)", async () => {
      const id = await supplier("Patient Supply");
      await addSupplierProducts(dbA, BUYER, id, [BLUE]);

      const added = await behindTheLock(id, () =>
        addPriceTier(dbA, BUYER, id, {
          variantGid: BLUE,
          minQty: 10,
          maxQty: null,
          unitCost: new Prisma.Decimal("4.00"),
        }),
      );

      expect(outcome(added)).toBe("ok");
      expect(await prisma.volumePriceTier.count({ where: { supplierId: id } })).toBe(1);
    });

    it("adds only one of two overlapping price tiers sent at once", async () => {
      for (let pair = 0; pair < PAIRS; pair++) {
        const id = await supplier(`Overlap Race ${pair}`);
        await addSupplierProducts(dbA, BUYER, id, [BLUE]);
        const add = (minQty: number) =>
          addPriceTier(dbA, BUYER, id, {
            variantGid: BLUE,
            minQty,
            maxQty: null,
            unitCost: new Prisma.Decimal("4.00"),
          });
        const results = await Promise.allSettled([add(10), add(20)]);
        expect(results.map(outcome).sort()).toEqual(["invalid_input", "ok"]);
        expect(await prisma.volumePriceTier.count({ where: { supplierId: id } })).toBe(1);
      }
    });

    it("finds the supplier gone when an archive waited for its delete (R246-4)", async () => {
      const id = await supplier("Deleted First");

      const archived = await behindTheLock(
        id,
        () => setSupplierArchived(dbA, BUYER, id, true),
        (tx) => tx.supplier.deleteMany({ where: { id } }),
      );

      expect(outcome(archived)).toBe("not_found");
    });

    it("asks to try again when the supplier's lock is held for too long (R246-2)", async () => {
      const id = await supplier("Busy Supply");

      const late = await behindTheLock(
        id,
        () => dbA.$transaction((tx) => lockSupplier(tx, id), { timeout: 500 }),
        () => new Promise((resolve) => setTimeout(resolve, 1_000)),
      );

      expect(outcome(late)).toBe("conflict");
      expect((late as PromiseRejectedResult).reason.message).toBe(
        "Someone else is changing this supplier. Nothing was saved. Try again in a moment.",
      );
    });

    it("refuses an intent the page does not have", async () => {
      const id = await supplier();

      expect(failed(await submit(id, { intent: "merge" })).error).toBe(
        "That action is not available.",
      );
    });
  });

  describe("catalog import", () => {
    const importCatalog = (supplierId: string, csv: string, context = shopA()) => {
      const form = new FormData();
      form.set("intent", "importCatalog");
      form.set("catalogFile", new Blob([csv], { type: "text/csv" }), "catalog.csv");
      return runSupplierIntent(context, supplierId, form);
    };

    it("adds products with their terms, found by SKU or variant ID", async () => {
      const id = await supplier();

      const result = succeeded(
        await importCatalog(
          id,
          [
            "SKU,Variant ID,Supplier SKU,Cost,Pack size,Minimum order,Lead time (days),Order unit,Preferred",
            "W-BLUE,,AC-1,2.5,6,12,14,case,yes",
            ",202,AC-2,3.1250,,,,,",
          ].join("\n"),
        ),
      );

      expect(result.notice).toBe("Catalog imported: 2 products added, 0 products updated.");
      const [blue, red] = await mappings(id);
      expect(blue).toMatchObject({
        shopifyVariantId: BLUE,
        vendorSku: "AC-1",
        packSize: 6,
        moq: 12,
        leadTimeDaysOverride: 14,
        orderUnit: "case",
        isPreferred: true,
      });
      expect(blue!.supplierCost?.toString()).toBe("2.5");
      expect(red).toMatchObject({
        shopifyVariantId: RED,
        vendorSku: "AC-2",
        packSize: 1,
        moq: 1,
        leadTimeDaysOverride: null,
        isPreferred: false,
      });
      expect(red!.supplierCost?.toString()).toBe("3.125");
      const events = await prisma.purchasingEvent.findMany({
        where: { subjectId: id, action: "supplier.catalog_imported" },
      });
      expect(events.map((e) => e.details)).toEqual([{ rows: 2, added: 2, updated: 0 }]);
    });

    it("changes only the columns in the file and keeps a blank cell's value", async () => {
      const id = await supplier();
      await saveSupplierProduct(dbA, BUYER, id, {
        variantGid: BLUE,
        vendorSku: "OLD",
        moq: 5,
        packSize: 10,
        supplierCost: new Prisma.Decimal("4"),
        leadTimeDaysOverride: 7,
        orderUnit: "box",
        isPreferred: false,
      });
      await addSupplierProducts(dbA, BUYER, id, [RED]);

      const result = succeeded(
        await importCatalog(id, ["SKU,Cost,Supplier SKU", "W-BLUE,4.20,", "W-RED,,"].join("\n")),
      );

      expect(result.notice).toBe(
        "Catalog imported: 0 products added, 1 product updated, 1 already up to date.",
      );
      const [blue] = await mappings(id);
      expect(blue!.supplierCost?.toString()).toBe("4.2");
      expect(blue).toMatchObject({ vendorSku: "OLD", moq: 5, packSize: 10, leadTimeDaysOverride: 7, orderUnit: "box" });
    });

    it.each([
      ["SKU,Cost\nW-BLUE,3,50\n", "Row 2: there are more values than headings."],
      ["SKU,Currency,Cost\nW-BLUE,EUR,3.50\n", "Row 2: the cost is in EUR, but USD is used here."],
      ["SKU,Supplier SKU\nW-BLUE,#N/A\n", "Row 2: #N/A is a number or formula"],
      ["SKU,Supplier SKU\nW-BLUE,1.23457E+11\n", "Row 2: 1.23457E+11 is a number or formula"],
    ])("adds nothing when a spreadsheet spoiled the file: %j", async (csv, problem) => {
      const id = await supplier();
      expect(failed(await importCatalog(id, csv)).error).toContain(problem);
      expect(await mappings(id)).toEqual([]);
    });

    it("says that a price column under another name was not read, but not a retail price", async () => {
      const id = await supplier();
      const unread = succeeded(await importCatalog(id, "SKU,Retail price,Wholesale price\nW-BLUE,9,4\n"));
      expect(unread.notice).toBe(
        'Catalog imported: 1 product added, 0 products updated. No Cost column was found, so "Wholesale price" was not read. If it is what you pay, name it Cost and import the file again.',
      );
      const read = succeeded(await importCatalog(id, "SKU,Retail price,Currency,Cost\nW-BLUE,9,usd,4\n"));
      expect(read.notice).toBe("Catalog imported: 0 products added, 1 product updated.");
    });

    it("moves the preferred mark from another supplier", async () => {
      const other = await supplier("Other Supply");
      await saveSupplierProduct(dbA, BUYER, other, {
        variantGid: BLUE,
        vendorSku: null,
        moq: 1,
        packSize: 1,
        supplierCost: null,
        leadTimeDaysOverride: null,
        orderUnit: null,
        isPreferred: true,
      });
      const id = await supplier();

      succeeded(await importCatalog(id, "SKU,Preferred\nW-BLUE,Yes"));

      expect((await mappings(other))[0]!.isPreferred).toBe(false);
      expect((await mappings(id))[0]!.isPreferred).toBe(true);
    });

    it("changes nothing when any row has a problem, and lists the rows", async () => {
      const id = await supplier();
      await saveSupplierProduct(dbA, BUYER, id, {
        variantGid: BLUE,
        vendorSku: null,
        moq: 1,
        packSize: 1,
        supplierCost: new Prisma.Decimal("1"),
        leadTimeDaysOverride: null,
        orderUnit: null,
        isPreferred: false,
      });

      const badCost = failed(await importCatalog(id, "SKU,Cost\nW-BLUE,2\nW-RED,1.23456"));
      const unknown = failed(
        await importCatalog(id, "SKU,Cost\nW-BLUE,2\nG-1,3\nNOPE,4\n201,5"),
      );
      const twice = failed(await importCatalog(id, "SKU,Variant ID,Cost\nW-BLUE,,2\n,201,3"));
      const noProductColumn = failed(await importCatalog(id, "Supplier SKU,Cost\nAC-1,2"));
      const badPreferred = failed(await importCatalog(id, "SKU,Preferred\nW-BLUE,maybe"));

      expect(badCost.error).toBe(
        "Nothing was imported. Row 3: the cost must be a number from 0 to 999,999, such as 12.50, with at most 4 decimals.",
      );
      expect(unknown.error).toBe(
        "Nothing was imported. Row 3: no product has SKU G-1. Row 4: no product has SKU NOPE. Row 5: no product has SKU 201.",
      );
      expect(twice.error).toBe("Nothing was imported. Row 3: the same product as row 2.");
      expect(noProductColumn.error).toBe("The file needs a SKU, Barcode or Variant ID column.");
      expect(badPreferred.error).toBe("Nothing was imported. Row 2: Preferred must be yes or no.");
      const [blue] = await mappings(id);
      expect(blue!.supplierCost?.toString()).toBe("1");
      expect(await mappings(id)).toHaveLength(1);
    });

    it("asks for a file, and refuses an archived supplier", async () => {
      const id = await supplier();
      const form = new FormData();
      form.set("intent", "importCatalog");
      const noFile = failed(await runSupplierIntent(shopA(), id, form));
      await setSupplierArchived(dbA, BUYER, id, true);
      const archived = failed(await importCatalog(id, "SKU\nW-BLUE"));

      expect(noFile.fieldErrors).toEqual({ catalogFile: "Choose a CSV file to import." });
      expect(archived.error).toBe("This supplier is archived. Restore it before making changes.");
      expect(await mappings(id)).toHaveLength(0);
    });

    it("refuses a file with the products of several suppliers", async () => {
      const id = await supplier();
      const several = await importCatalog(id, "Supplier,SKU\nAcme Supply,W-BLUE\nOther,W-RED\n");
      expect(failed(several).error).toBe(
        "The file has the products of more than one supplier. Keep only this supplier's rows and try again.",
      );
      expect(await mappings(id)).toEqual([]);
      succeeded(await importCatalog(id, "Supplier,SKU\nAcme Supply,W-BLUE\nACME SUPPLY,W-RED\n"));
      expect(await mappings(id)).toHaveLength(2);
    });

    it("cannot import into another shop's supplier", async () => {
      const id = await supplier();

      const result = failed(await importCatalog(id, "SKU\nG-1", shopB()));

      expect(result.error).toMatch(/not found|no longer/i);
      expect(await mappings(id)).toHaveLength(0);
    });
  });

  describe("downloads", () => {
    const download = async (query = "", db = dbA) => {
      requireAdminTenant.mockResolvedValue({ db, tenant: db.authority });
      const { loader } = await import("../../../routes/app.suppliers_.export");
      const response = await loader({
        request: new Request(`https://app.example.test/app/suppliers/export${query}`),
        params: {},
        context: {},
      } as unknown as LoaderFunctionArgs);
      return { response, csv: await response.text() };
    };
    const odd = {
      vendorSku: "-A,1 \"é\"",
      moq: 12,
      packSize: 6,
      supplierCost: new Prisma.Decimal("0.1234"),
      leadTimeDaysOverride: 0,
      orderUnit: "=case",
      isPreferred: true,
    };

    it("brings a supplier's products back the same after a download and an import", async () => {
      const id = await supplier();
      await saveSupplierProduct(dbA, BUYER, id, { variantGid: BLUE, ...odd });
      await saveSupplierProduct(dbA, BUYER, id, {
        ...odd,
        variantGid: RED,
        vendorSku: "007",
        supplierCost: new Prisma.Decimal("999999"),
        orderUnit: null,
        isPreferred: false,
      });
      const strip = async (of: string) =>
        (await mappings(of)).map((row) => ({
          ...row,
          id: null,
          supplierId: null,
          supplierCost: String(row.supplierCost),
        }));
      const before = await strip(id);

      const { response, csv } = await download(`?file=products&supplier=${id}`);
      const copy = await supplier("Copy");
      const form = formData({ intent: "importCatalog" });
      form.set("catalogFile", new Blob([csv], { type: "text/csv" }), "products.csv");
      succeeded(await runSupplierIntent(shopA(), copy, form));

      expect(await strip(copy)).toEqual(before);
      expect(response.headers.get("Content-Disposition")).toMatch(/supplier-products-\d{4}-\d\d-\d\d\.csv/);
      expect(response.headers.get("Cache-Control")).toBe("private, no-store");
      expect(response.headers.has("X-Report-Truncated")).toBe(false);
    });

    it("holds every supplier, active and archived, with everything typed about them", async () => {
      await createSupplier(dbA, BUYER, {
        ...profileInput("Älta, \"Sons\""),
        accountNumber: "0012",
        contactPhone: "+1 555 0100",
        preferredContactMethod: "PHONE",
        minimumOrderValue: new Prisma.Decimal("250.50"),
        vendorNotes: "Closed in July,\ncall first",
      });
      const archived = await supplier("Zed");
      await setSupplierArchived(dbA, BUYER, archived, true);

      const { csv } = await download();
      const [header, ...rows] = parseCsvRecords(csv);
      const cells = Object.fromEntries(
        header!.map((name, index) => [name, rows.find((row) => row[0]!.startsWith("Ä"))![index]]),
      );

      expect(rows).toHaveLength(2);
      expect(rows.find((row) => row[0] === "Zed")![1]).toBe("Archived");
      expect(cells).toMatchObject({
        Supplier: "Älta, \"Sons\"",
        Status: "Active",
        "Account number": "0012",
        Phone: "'+1 555 0100",
        "Preferred contact method": "Phone",
        "Minimum order value": "250.5",
        Notes: "Closed in July,\ncall first",
      });
    });

    it("lists the products of every supplier, also one that Shopify no longer has", async () => {
      const id = await supplier();
      await addSupplierProducts(dbA, BUYER, id, [BLUE]);
      await prisma.supplierSkuMapping.create({
        data: { shopId: dbA.authority.shopId, supplierId: id, shopifyVariantId: "gid://shopify/ProductVariant/77" },
      });
      await addSupplierProducts(dbA, BUYER, await supplier("Other Supply"), [RED]);

      const rows = parseCsvRecords((await download("?file=products")).csv).slice(1);

      expect(rows.map((row) => row[0])).toEqual(["Acme Supply", "Acme Supply", "Other Supply"]);
      expect(rows.find((row) => row[2]!.endsWith("/77"))![1]).toBe("Product no longer in Shopify");
    });

    it("reads past one batch, and says when the file is cut", async () => {
      const id = await supplier();
      await prisma.supplierSkuMapping.createMany({
        data: Array.from({ length: 2_001 }, (_, index) => ({
          shopId: dbA.authority.shopId,
          supplierId: id,
          shopifyVariantId: `gid://shopify/ProductVariant/${5_000 + index}`,
        })),
      });
      const all = await exportSupplierProducts(dbA, null);
      const ids = parseCsvRecords(all.csv).slice(1).map((row) => row[2]);
      expect(new Set(ids).size).toBe(2_001);
      expect(all.truncated).toBe(false);

      const cut = await exportSupplierProducts(dbA, null, 2_000);
      expect(parseCsvRecords(cut.csv)).toHaveLength(2_001);
      expect(cut.truncated).toBe(true);
      expect((await exportSupplierProducts(dbA, null, 2_001)).truncated).toBe(false);
    });

    it("still opens for a store whose plan has ended, and never shows another store's records", async () => {
      const id = await supplier();
      await addSupplierProducts(dbA, BUYER, id, [BLUE]);
      await withoutPlan(prisma, SHOP_A_DOMAIN, async () => {
        expect((await download()).csv).toContain("Acme Supply");
        expect((await download("?file=products")).csv).toContain(BLUE);
      });
      for (const query of ["", "?file=products", `?file=products&supplier=${id}`]) {
        expect(parseCsvRecords((await download(query, shopB().db)).csv)).toHaveLength(1);
      }
    });
  });

  describe("another shop", () => {
    it("cannot change, archive, delete or stock this shop's supplier", async () => {
      const id = await supplier();
      await addSupplierProducts(dbA, BUYER, id, [BLUE]);
      await addPriceTier(dbA, BUYER, id, {
        variantGid: BLUE,
        minQty: 1,
        maxQty: null,
        unitCost: new Prisma.Decimal("5"),
      });
      const [mapping] = await mappings(id);
      const [tier] = await prisma.volumePriceTier.findMany();
      const before = await prisma.supplier.findUniqueOrThrow({ where: { id } });

      const attempts: Array<Record<string, string>> = [
        { intent: "saveProfile", ...PROFILE_FIELDS, name: "Taken over" },
        { intent: "archive" },
        { intent: "delete" },
        { intent: "addProduct", variantGid: SHOP_B_VARIANT },
        { intent: "addVendor", vendor: "Shop B Goods" },
        {
          intent: "saveProduct",
          variantGid: BLUE,
          moq: "99",
          packSize: "1",
        },
        { intent: "removeProduct", mappingId: mapping!.id },
        {
          intent: "addTier",
          variantGid: BLUE,
          minQty: "500",
          unitCost: "0.01",
        },
        { intent: "removeTier", tierId: tier!.id },
      ];
      for (const fields of attempts) {
        const result = failed(await submit(id, fields, shopB()));
        expect(result.error).toBe("Supplier was not found.");
      }

      expect(
        await prisma.supplier.findUniqueOrThrow({ where: { id } }),
      ).toEqual(before);
      expect(await mappings(id)).toMatchObject([{ moq: 1 }]);
      expect(await prisma.volumePriceTier.count()).toBe(1);
    });

    it("cannot reach this shop's products or tiers through its own supplier", async () => {
      const id = await supplier();
      await addSupplierProducts(dbA, BUYER, id, [BLUE]);
      await addPriceTier(dbA, BUYER, id, {
        variantGid: BLUE,
        minQty: 1,
        maxQty: null,
        unitCost: new Prisma.Decimal("5"),
      });
      const [mapping] = await mappings(id);
      const [tier] = await prisma.volumePriceTier.findMany();
      const own = (await createSupplier(dbB, BUYER, profileInput("Own Supply")))
        .id;

      const removeProduct = failed(
        await submit(
          own,
          { intent: "removeProduct", mappingId: mapping!.id },
          shopB(),
        ),
      );
      const removeTier = failed(
        await submit(own, { intent: "removeTier", tierId: tier!.id }, shopB()),
      );
      const addProduct = succeeded(
        await submit(own, { intent: "addProduct", variantGid: BLUE }, shopB()),
      );

      expect(removeProduct.error).toBe("Supplier product was not found.");
      expect(removeTier.error).toBe("Price tier was not found.");
      expect(addProduct.notice).toBe(
        "No products added; 1 is no longer in Shopify.",
      );
      expect(await prisma.supplierSkuMapping.count()).toBe(1);
      expect(await prisma.volumePriceTier.count()).toBe(1);
    });
  });

  describe("pages", () => {
    const loaderArgs = (path: string, params: Record<string, string> = {}) =>
      ({
        request: new Request(`https://app.example.test${path}`),
        params,
        context: {},
      }) as unknown as LoaderFunctionArgs;

    const actionArgs = (path: string, fields: Record<string, string>) =>
      ({
        request: new Request(`https://app.example.test${path}`, {
          method: "POST",
          body: new URLSearchParams(fields),
        }),
        params: {},
        context: {},
      }) as unknown as ActionFunctionArgs;

    it("does not put back details or terms that someone else changed after the page was opened", async () => {
      const id = await supplier();
      await addSupplierProducts(dbA, BUYER, id, [BLUE]);
      const [product] = await mappings(id);
      const path = `/app/suppliers/${id}?edit=${product!.id}`;
      const route = await import("../../../routes/app.suppliers_.$id");
      const opened = async () => {
        const data = await route.loader(loaderArgs(path, { id }));
        return {
          html: await renderRoute(route.default, data),
          details: shownValues(data.supplier.profile),
          terms: shownValues(supplierTermFields(data.supplier.products[0]!)),
        };
      };
      const details = { intent: "saveProfile", ...PROFILE_FIELDS, preferredContactMethod: "NONE" };
      const terms = { intent: "saveProduct", variantGid: BLUE, packSize: "1" };
      const before = await opened();
      expect(before.html.match(/name="shown"/g)).toHaveLength(2);

      succeeded(await submit(id, { ...details, contactEmail: "new@acme.example", shown: before.details }));
      succeeded(await submit(id, { ...terms, moq: "1", supplierCost: "7.50", shown: before.terms }));
      const staleDetails = { ...details, contactPhone: "555", shown: before.details };
      const staleTerms = { ...terms, moq: "12", shown: before.terms };
      expect(failed(await submit(id, staleDetails)).error).toBe(CHANGED_SINCE_SHOWN_MESSAGE);
      expect(failed(await submit(id, staleTerms)).error).toBe(CHANGED_SINCE_SHOWN_MESSAGE);
      expect(await prisma.supplier.findUniqueOrThrow({ where: { id } })).toMatchObject({
        contactEmail: "new@acme.example",
        contactPhone: null,
      });
      expect(await mappings(id)).toMatchObject([{ moq: 1, supplierCost: new Prisma.Decimal("7.5") }]);

      const after = await opened();
      succeeded(
        await submit(id, {
          ...staleDetails,
          contactEmail: "new@acme.example",
          shown: after.details,
        }),
      );
      succeeded(await submit(id, { ...staleTerms, supplierCost: "7.5", shown: after.terms }));
      expect(await mappings(id)).toMatchObject([{ moq: 12, supplierCost: new Prisma.Decimal("7.5") }]);
    });

    it("lists active and archived suppliers, and says so when nothing matches", async () => {
      const id = await supplier();
      await addSupplierProducts(dbA, BUYER, id, [BLUE, RED]);
      const archived = await supplier("Old Supply");
      await submit(archived, { intent: "archive" });
      await createSupplier(dbB, BUYER, profileInput("Shop B Supply"));
      const route = await import("../../../routes/app.suppliers");

      const data = await route.loader(loaderArgs("/app/suppliers"));
      const active = await renderRoute(route.default, data);
      const archivedList = await renderRoute(
        route.default,
        await route.loader(loaderArgs("/app/suppliers?status=archived")),
      );
      const none = await renderRoute(
        route.default,
        await route.loader(loaderArgs("/app/suppliers?q=nothing-here")),
      );

      expect(unsafeWirePaths(data)).toEqual([]);
      expect(active).toContain("Acme Supply");
      expect(active).toContain("<s-table-cell>2</s-table-cell>");
      expect(active).not.toContain("Old Supply");
      expect(active).not.toContain("Shop B Supply");
      expect(archivedList).toContain("Old Supply");
      expect(archivedList).not.toContain("Acme Supply");
      expect(none).toContain("No active suppliers match “nothing-here”.");
      expect(active).toContain("Download suppliers");
      expect(active).toContain("Download supplier products");
      expect(active).toContain("Price tiers are not in the files.");
    });

    it("shows a supplier's products, terms, tiers and history", async () => {
      const id = await supplier();
      await saveSupplierProduct(dbA, BUYER, id, {
        variantGid: BLUE,
        vendorSku: "ACME-BLUE",
        moq: 6,
        packSize: 2,
        supplierCost: new Prisma.Decimal("7.2500"),
        leadTimeDaysOverride: null,
        orderUnit: null,
        isPreferred: true,
      });
      await addPriceTier(dbA, BUYER, id, {
        variantGid: BLUE,
        minQty: 10,
        maxQty: 49,
        unitCost: new Prisma.Decimal("6.8125"),
      });
      const [mapping] = await mappings(id);
      const route = await import("../../../routes/app.suppliers_.$id");

      const data = await route.loader(
        loaderArgs(`/app/suppliers/${id}?edit=${mapping!.id}&find=widget`, {
          id,
        }),
      );
      const html = await renderRoute(route.default, data);

      expect(unsafeWirePaths(data)).toEqual([]);
      expect(html).toContain("Widget - Blue");
      expect(html).toContain("ACME-BLUE");
      expect(html).toContain("$7.25");
      expect(html).toContain("$6.8125");
      expect(html).toContain("10 to 49");
      expect(html).toContain("Preferred supplier");
      expect(html).toContain("Edit Widget - Blue");
      expect(html).toContain("Already added");
      expect(html).toContain("Widget - Red");
      expect(html).toContain("Acme Goods");
      expect(html).toContain("Supplier created.");
      expect(html).toContain("Download products");
      // The way to order sits in the page header, the rarely used forms are
      // folded away, and one line says who the supplier is.
      expect(html).toMatch(
        /<s-button[^>]*slot="primary-action"[^>]*href="\/app\/purchase-orders\/new\?supplier=[^"]+"[^>]*>Create purchase order<\/s-button>/,
      );
      expect(html).toContain("<summary>Edit supplier details</summary>");
      expect(html).toContain(
        "<summary>Import a price list or catalog (CSV)</summary>",
      );
      expect(html).toMatch(/USD( · [^<]*)? · 0 purchase orders/);
      expect(html).not.toMatch(/NaN|\[object Object\]|undefined/);
    });

    it("asks before deleting and shows a refused action in a critical banner", async () => {
      const id = await supplier();
      const route = await import("../../../routes/app.suppliers_.$id");
      const path = `/app/suppliers/${id}`;

      const confirming = await renderRoute(
        route.default,
        await route.loader(loaderArgs(`${path}?confirm=delete`, { id })),
      );
      const refusal = failed(
        await submit(id, { intent: "saveProfile", name: "" }),
      );
      const refused = await renderRoute(
        route.default,
        await route.loader(loaderArgs(path, { id })),
        refusal,
      );

      expect(confirming).toContain('heading="Delete this supplier?"');
      expect(refused).toMatch(
        /<s-banner tone="critical" heading="Supplier not updated">.*Fix the highlighted fields and try again\..*<\/s-banner>/s,
      );
    });

    it("hides the forms of an archived supplier", async () => {
      const id = await supplier();
      await submit(id, { intent: "archive" });
      const route = await import("../../../routes/app.suppliers_.$id");

      const html = await renderRoute(
        route.default,
        await route.loader(loaderArgs(`/app/suppliers/${id}`, { id })),
      );

      expect(html).toContain("This supplier is archived");
      expect(html).toContain("Restore supplier");
      expect(html).not.toContain('value="saveProfile"');
      expect(html).not.toContain("Add products");
    });

    it("answers 404 for a supplier of another shop", async () => {
      const other = (
        await createSupplier(dbB, BUYER, profileInput("Shop B Supply"))
      ).id;
      const route = await import("../../../routes/app.suppliers_.$id");

      const thrown = await route
        .loader(loaderArgs(`/app/suppliers/${other}`, { id: other }))
        .then(
          () => null,
          (error: unknown) => error,
        );

      expect(thrown).toBeInstanceOf(Response);
      expect((thrown as Response).status).toBe(404);
    });

    it("offers the shop's currency on the new-supplier page and creates from it", async () => {
      const route = await import("../../../routes/app.suppliers_.new");

      const html = await renderRoute(
        route.default,
        await route.loader(loaderArgs("/app/suppliers/new")),
      );
      const created = await route.action(
        actionArgs("/app/suppliers/new", {
          intent: "create",
          ...PROFILE_FIELDS,
        }),
      );

      expect(html).toContain('name="currency" value="USD"');
      expect(html).toContain("Supplier portal");
      // An option with an empty value would submit its label instead.
      expect(html).toMatch(/name="preferredContactMethod" value="NONE"/);
      expect(html).toContain('<s-option value="NONE">Not set</s-option>');
      expect(html).not.toContain('<s-option value="">');
      expect(html).not.toContain(PLAN_REQUIRED_HEADING);
      expect(redirectedTo(created)).toMatch(/^\/app\/suppliers\/[a-z0-9]+$/);
    });

    it("tells a shop with no plan that changes are unavailable, and refuses them", async () => {
      const id = await supplier();
      const newRoute = await import("../../../routes/app.suppliers_.new");
      const detailRoute = await import("../../../routes/app.suppliers_.$id");
      const detailPath = `/app/suppliers/${id}`;

      await withoutPlan(prisma, SHOP_A_DOMAIN, async () => {
        const newPage = await renderRoute(
          newRoute.default,
          await newRoute.loader(loaderArgs("/app/suppliers/new")),
        );
        const detailPage = await renderRoute(
          detailRoute.default,
          await detailRoute.loader(loaderArgs(detailPath, { id })),
        );

        expect(newPage).toContain(PLAN_REQUIRED_HEADING);
        expect(detailPage).toContain(PLAN_REQUIRED_HEADING);
        expect(detailPage).toContain("Acme Supply");

        // Both pages stay open and say why.
        const notAdded = await newRoute.action(
          actionArgs("/app/suppliers/new", {
            intent: "create",
            ...PROFILE_FIELDS,
          }),
        );
        const notArchived = await detailRoute.action({
          ...actionArgs(detailPath, { intent: "archive" }),
          params: { id },
        });
        expect(notAdded).toMatchObject({ intent: "create", needsPlan: true });
        expect(notArchived).toMatchObject({
          intent: "archive",
          needsPlan: true,
        });
        const newPageAfter = await renderRoute(
          newRoute.default,
          await newRoute.loader(loaderArgs("/app/suppliers/new")),
          notAdded,
        );
        const detailPageAfter = await renderRoute(
          detailRoute.default,
          await detailRoute.loader(loaderArgs(detailPath, { id })),
          notArchived,
        );
        expect(newPageAfter).toContain('heading="Supplier not added"');
        expect(detailPageAfter).toContain('heading="Supplier not updated"');
        for (const page of [newPageAfter, detailPageAfter]) {
          expect(page).toContain(
            '<s-link href="/app/billing">Open Billing</s-link>',
          );
        }
      });

      expect(
        await prisma.supplier.findMany({ select: { id: true, status: true } }),
      ).toEqual([{ id, status: "ACTIVE" }]);
    });
  });
});
