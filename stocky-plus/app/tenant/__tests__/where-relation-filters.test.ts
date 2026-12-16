/**
 * C-02, "nested relation where": a relation filter inside `where` must not
 * let a related row of another shop, or one whose shop cannot be proven,
 * decide what a tenant query answers.
 *
 * This suite runs without row-level security and without the composite
 * foreign keys (see helpers.ts), so the tenant client is the only guard and
 * a row of shop A can point at a row of shop B.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Prisma, type PrismaClient } from "@prisma/client";
import { issueTenantAuthority } from "../authority.server";
import { TenantAccessError } from "../errors";
import { MERCHANT_MODEL_SET } from "../models";
import { createTenantDb } from "../tenant-db.server";
import { tenantScopeWhereSync } from "../legacy-scope";
import {
  assertNoRelationOrderBy,
  merchantRelationTarget,
  scopeWhereRelationFilters,
  twoValuedScope,
} from "../where-relations";
import {
  createPrisma,
  resetPublicSchema,
  seedTwoShops,
  SHOP_A_DOMAIN,
  SHOP_B_DOMAIN,
} from "./helpers";

const SCOPE = { shopId: "shop-a" };
const scopeFor = async () => SCOPE;
/** What SCOPE becomes inside a filter on a model whose shopId may be empty. */
const IN_SCOPE = { shopId: { equals: "shop-a", not: null } };

describe("scopeWhereRelationFilters", () => {
  it("leaves scalar filters and their values as they are", async () => {
    const since = new Date("2026-12-01T00:00:00Z");
    const where = {
      status: "DRAFT",
      notes: { contains: "x", mode: "insensitive" },
      id: { in: ["a", "b"] },
      createdAt: { gte: since },
      poNumber: null,
    };
    expect(
      await scopeWhereRelationFilters("PurchaseOrder", where, scopeFor),
    ).toEqual(where);
  });

  it("returns a missing where unchanged", async () => {
    for (const where of [undefined, null]) {
      expect(
        await scopeWhereRelationFilters("PurchaseOrder", where, scopeFor),
      ).toBe(where);
    }
  });

  it("limits a to-one filter, written short or with is and isNot, to the scope", async () => {
    expect(
      await scopeWhereRelationFilters(
        "PurchaseOrder",
        { supplier: { name: "Acme" } },
        scopeFor,
      ),
    ).toEqual({ supplier: { AND: [{ name: "Acme" }, IN_SCOPE] } });

    expect(
      await scopeWhereRelationFilters(
        "PurchaseOrder",
        { supplier: { is: { name: "Acme" }, isNot: { name: "Other" } } },
        scopeFor,
      ),
    ).toEqual({
      supplier: {
        is: { AND: [{ name: "Acme" }, IN_SCOPE] },
        isNot: { AND: [{ name: "Other" }, IN_SCOPE] },
      },
    });
  });

  it("limits some and none to the scope and lets every ignore rows outside it", async () => {
    expect(
      await scopeWhereRelationFilters(
        "Supplier",
        {
          purchaseOrders: {
            some: { status: "DRAFT" },
            none: { status: "CANCELLED" },
            every: { currency: "USD" },
          },
        },
        scopeFor,
      ),
    ).toEqual({
      purchaseOrders: {
        some: { AND: [{ status: "DRAFT" }, IN_SCOPE] },
        none: { AND: [{ status: "CANCELLED" }, IN_SCOPE] },
        every: { OR: [{ NOT: IN_SCOPE }, { currency: "USD" }] },
      },
    });
  });

  it("turns an empty some into 'has a row in the scope'", async () => {
    expect(
      await scopeWhereRelationFilters(
        "Supplier",
        { purchaseOrders: { some: {} } },
        scopeFor,
      ),
    ).toEqual({ purchaseOrders: { some: IN_SCOPE } });
  });

  it("walks AND, OR and NOT, and relation filters inside relation filters", async () => {
    expect(
      await scopeWhereRelationFilters(
        "POLineItem",
        {
          OR: [
            { purchaseOrder: { supplier: { name: "Acme" } } },
            { NOT: { purchaseOrder: { status: "DRAFT" } } },
          ],
          AND: { purchaseOrder: { is: null } },
        },
        scopeFor,
      ),
    ).toEqual({
      OR: [
        {
          purchaseOrder: {
            AND: [
              { supplier: { AND: [{ name: "Acme" }, IN_SCOPE] } },
              IN_SCOPE,
            ],
          },
        },
        { NOT: { purchaseOrder: { AND: [{ status: "DRAFT" }, IN_SCOPE] } } },
      ],
      AND: { purchaseOrder: { is: null } },
    });
  });

  it("asks for the scope of the related model, not of the model queried", async () => {
    const asked: string[] = [];
    await scopeWhereRelationFilters(
      "POLineItem",
      { purchaseOrder: { supplier: { name: "Acme" } } },
      async (model) => {
        asked.push(model);
        return SCOPE;
      },
    );
    expect(asked).toEqual(["PurchaseOrder", "Supplier"]);
  });

  it("keeps a null check, an empty filter and an undefined quantifier", async () => {
    expect(
      await scopeWhereRelationFilters(
        "PurchaseOrder",
        { supplier: null, lineItems: {}, receipts: { some: undefined } },
        scopeFor,
      ),
    ).toEqual({ supplier: null, lineItems: {}, receipts: {} });
  });

  it.each([
    [
      "a to-many filter without some, every or none",
      "Supplier",
      { purchaseOrders: { status: "DRAFT" } },
    ],
    [
      "a to-many quantifier that is not an object",
      "Supplier",
      { purchaseOrders: { some: true } },
    ],
    [
      "is mixed with other keys",
      "PurchaseOrder",
      { supplier: { is: { name: "A" }, name: "A" } },
    ],
    [
      "a to-one quantifier that is not an object",
      "PurchaseOrder",
      { supplier: { isNot: "A" } },
    ],
    [
      "a relation filter that is not an object",
      "PurchaseOrder",
      { supplier: "A" },
    ],
    [
      "a relation to a model that is not merchant data",
      "PurchaseOrderCharge",
      { shop: { myshopifyDomain: "b.myshopify.com" } },
    ],
  ])("refuses %s", async (_label, model, where) => {
    await expect(
      scopeWhereRelationFilters(model, where, scopeFor),
    ).rejects.toMatchObject({ code: "unknown_relation_shape" });
  });

  it("refuses a model the schema metadata does not list", async () => {
    await expect(
      scopeWhereRelationFilters("NoSuchModel", { a: 1 }, scopeFor),
    ).rejects.toBeInstanceOf(TenantAccessError);
  });

  it("knows every merchant model, and none has a field named like a filter keyword", () => {
    const keywords = [
      "AND",
      "OR",
      "NOT",
      "is",
      "isNot",
      "some",
      "every",
      "none",
    ];
    const models = new Map(
      Prisma.dmmf.datamodel.models.map((model) => [model.name, model]),
    );
    for (const name of MERCHANT_MODEL_SET) {
      const model = models.get(name);
      expect(model, name).toBeDefined();
      expect(
        model!.fields.filter((field) => keywords.includes(field.name)),
      ).toEqual([]);
    }
  });
});

describe("twoValuedScope", () => {
  const authority = issueTenantAuthority({
    shopId: "shop-a",
    myshopifyDomain: SHOP_A_DOMAIN,
    source: "verified_admin_request",
  });

  it("guards shopId where the column may be empty, also in a parent scope", () => {
    const legacy = { AND: [{ shopId: null }, { shop: { in: ["a"] } }] };
    expect(
      twoValuedScope("Supplier", { OR: [{ shopId: "shop-a" }, legacy] }),
    ).toEqual({ OR: [IN_SCOPE, legacy] });

    expect(
      twoValuedScope("POLineItem", {
        AND: [
          { OR: [{ shopId: "shop-a" }, { shopId: null }] },
          { purchaseOrder: { OR: [{ shopId: "shop-a" }, legacy] } },
        ],
      }),
    ).toEqual({
      AND: [
        { OR: [IN_SCOPE, { shopId: null }] },
        { purchaseOrder: { OR: [IN_SCOPE, legacy] } },
      ],
    });
  });

  it("leaves a scope on a column that cannot be empty as it is", () => {
    expect(twoValuedScope("ShopifyOrderFact", SCOPE)).toEqual(SCOPE);
  });

  it("leaves no plain shopId comparison on a nullable column in any model's scope", () => {
    const models = new Map(
      Prisma.dmmf.datamodel.models.map((model) => [model.name, model]),
    );
    const plainComparisons = (model: string, scope: unknown): string[] => {
      if (Array.isArray(scope)) {
        return scope.flatMap((part) => plainComparisons(model, part));
      }
      if (typeof scope !== "object" || scope === null) return [];
      const fields = models.get(model)!.fields;
      return Object.entries(scope).flatMap(([key, value]) => {
        const field = fields.find((candidate) => candidate.name === key);
        if (key === "shopId") {
          return typeof value === "string" && !field!.isRequired
            ? [`${model}.shopId`]
            : [];
        }
        return plainComparisons(
          field?.kind === "object" ? field.type : model,
          value,
        );
      });
    };

    for (const model of MERCHANT_MODEL_SET) {
      const scope = tenantScopeWhereSync(model, authority);
      expect(plainComparisons(model, twoValuedScope(model, scope))).toEqual([]);
    }
    // The check itself sees the comparison this guards against.
    expect(
      plainComparisons("Supplier", tenantScopeWhereSync("Supplier", authority)),
    ).toEqual(["Supplier.shopId"]);
  });
});

describe("relations the client cannot scope", () => {
  it("names the merchant model behind a relation field, also one the relation list lacks", () => {
    expect(merchantRelationTarget("PurchaseOrder", "supplier")).toBe(
      "Supplier",
    );
    expect(merchantRelationTarget("Stocktake", "recountEvents")).toBe(
      "StocktakeRecountEvent",
    );
    expect(merchantRelationTarget("PurchaseOrderCharge", "shop")).toBeNull();
    expect(merchantRelationTarget("PurchaseOrder", "notes")).toBeNull();
  });

  it("accepts an order by the model's own columns", () => {
    for (const orderBy of [
      undefined,
      { createdAt: "desc" },
      [{ position: "asc" }, { id: "asc" }],
      { poNumber: { sort: "asc", nulls: "last" } },
    ]) {
      expect(() =>
        assertNoRelationOrderBy("PurchaseOrder", orderBy),
      ).not.toThrow();
    }
  });

  it.each([
    ["a related row's column", { supplier: { name: "asc" } }],
    [
      "a count of related rows",
      [{ id: "asc" }, { lineItems: { _count: "desc" } }],
    ],
  ])("refuses an order by %s", (_label, orderBy) => {
    expect(() => assertNoRelationOrderBy("PurchaseOrder", orderBy)).toThrow(
      TenantAccessError,
    );
  });
});

describe("relation filters in where, against the database (C-02)", () => {
  let prisma: PrismaClient;
  let shopAId: string;
  let shopBId: string;
  let supplierA: { id: string };
  /** Shop A's order whose supplier belongs to shop B. */
  let orderToB: { id: string };
  /** Shop A's order whose supplier has no provable shop. */
  let orderToUnproven: { id: string };
  let orderOwn: { id: string };

  beforeAll(async () => {
    prisma = createPrisma();
    await resetPublicSchema(prisma);
  });

  beforeEach(async () => {
    await prisma.pOLineItem.deleteMany();
    await prisma.purchaseOrder.deleteMany();
    await prisma.supplier.deleteMany();
    await prisma.shop.deleteMany();
    const shops = await seedTwoShops(prisma);
    shopAId = shops.shopA.id;
    shopBId = shops.shopB.id;

    supplierA = await prisma.supplier.create({
      data: { shop: SHOP_A_DOMAIN, shopId: shopAId, name: "Own supplier" },
    });
    const supplierB = await prisma.supplier.create({
      data: { shop: SHOP_B_DOMAIN, shopId: shopBId, name: "SECRET-B" },
    });
    const unproven = await prisma.supplier.create({
      data: { shop: "", shopId: null, name: "SECRET-U" },
    });
    const order = (supplierId: string, notes: string) =>
      prisma.purchaseOrder.create({
        data: {
          shop: SHOP_A_DOMAIN,
          shopId: shopAId,
          supplierId,
          locationId: "loc",
          notes,
        },
      });
    orderOwn = await order(supplierA.id, "own");
    orderToB = await order(supplierB.id, "to-b");
    orderToUnproven = await order(unproven.id, "to-unproven");
    for (const po of [orderOwn, orderToB, orderToUnproven]) {
      await prisma.pOLineItem.create({
        data: {
          shopId: shopAId,
          purchaseOrderId: po.id,
          shopifyVariantId: "gid://shopify/ProductVariant/1",
          orderedQty: 1,
          unitCost: "1.00",
        },
      });
    }
    // An order of shop B that names shop A's supplier.
    await prisma.purchaseOrder.create({
      data: {
        shop: SHOP_B_DOMAIN,
        shopId: shopBId,
        supplierId: supplierA.id,
        locationId: "loc",
        notes: "SECRET-PO",
      },
    });
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  function dbA() {
    return createTenantDb(
      issueTenantAuthority({
        shopId: shopAId,
        myshopifyDomain: SHOP_A_DOMAIN,
        source: "verified_admin_request",
      }),
    );
  }

  const named = (name: string) => ({ supplier: { name } });

  it("does not find an order by the name of another shop's supplier, or of an unproven one", async () => {
    const db = dbA();
    expect(await db.purchaseOrder.count({ where: named("Own supplier") })).toBe(
      1,
    );
    expect(await db.purchaseOrder.count({ where: named("SECRET-B") })).toBe(0);
    expect(await db.purchaseOrder.count({ where: named("SECRET-U") })).toBe(0);
    expect(
      await db.purchaseOrder.findMany({
        where: { supplier: { is: { name: { startsWith: "SECRET" } } } },
      }),
    ).toEqual([]);
    expect(
      await db.purchaseOrder.findFirst({ where: named("SECRET-B") }),
    ).toBeNull();
    const total = await db.purchaseOrder.aggregate({
      where: named("SECRET-B"),
      _count: { _all: true },
    });
    expect(total._count._all).toBe(0);
    expect(
      await db.purchaseOrder.groupBy({
        by: ["status"],
        where: named("SECRET-B"),
        _count: { _all: true },
      }),
    ).toEqual([]);
  });

  it("answers isNot and NOT the same whatever the other shop's supplier is called", async () => {
    const db = dbA();
    const ids = async (where: unknown) =>
      (
        (await db.purchaseOrder.findMany({
          where,
          select: { id: true },
          orderBy: { id: "asc" },
        })) as Array<{ id: string }>
      ).map((row) => row.id);

    const everyOrder = [orderOwn.id, orderToB.id, orderToUnproven.id].sort();
    for (const name of ["SECRET-B", "SECRET-U", "no such name"]) {
      expect(await ids({ supplier: { isNot: { name } } })).toEqual(everyOrder);
      expect(await ids({ NOT: named(name) })).toEqual(everyOrder);
    }
    expect(
      await ids({ supplier: { isNot: { name: "Own supplier" } } }),
    ).toEqual([orderToB.id, orderToUnproven.id].sort());
  });

  it("applies the scope under OR and through two relations", async () => {
    const db = dbA();
    expect(
      await db.purchaseOrder.count({
        where: { OR: [named("SECRET-B"), { id: "no-such-order" }] },
      }),
    ).toBe(0);
    const throughOrder = (name: string) => ({
      purchaseOrder: { supplier: { name } },
    });
    expect(
      await db.pOLineItem.count({ where: throughOrder("Own supplier") }),
    ).toBe(1);
    expect(await db.pOLineItem.count({ where: throughOrder("SECRET-B") })).toBe(
      0,
    );
    expect(
      await db.purchaseOrder.count({
        where: { lineItems: { some: throughOrder("SECRET-B") } },
      }),
    ).toBe(0);
  });

  it("some, none and every on a to-many relation count only the shop's own rows", async () => {
    const db = dbA();
    const withOrders = (filter: unknown) =>
      db.supplier.count({
        where: { id: supplierA.id, purchaseOrders: filter },
      });

    expect(await withOrders({ some: { notes: "own" } })).toBe(1);
    expect(await withOrders({ some: { notes: "SECRET-PO" } })).toBe(0);
    expect(await withOrders({ none: { notes: "SECRET-PO" } })).toBe(1);
    expect(await withOrders({ none: { notes: "own" } })).toBe(0);
    // Shop B's order under this supplier does not hold "own" in its notes.
    expect(await withOrders({ every: { notes: "own" } })).toBe(1);
    expect(await withOrders({ every: { notes: "SECRET-PO" } })).toBe(0);
  });

  it("applies the scope to a where nested in include, select and _count", async () => {
    const db = dbA();
    const throughOrder = { purchaseOrder: { supplier: { name: "SECRET-B" } } };

    const included = (await db.purchaseOrder.findMany({
      where: { id: orderToB.id },
      include: { lineItems: { where: throughOrder } },
    })) as Array<{ lineItems: unknown[] }>;
    expect(included).toHaveLength(1);
    expect(included[0]!.lineItems).toEqual([]);

    const counted = (await db.purchaseOrder.findMany({
      where: { id: orderToB.id },
      select: {
        id: true,
        lineItems: { where: throughOrder, select: { id: true } },
        _count: { select: { lineItems: { where: throughOrder } } },
      },
    })) as Array<{ lineItems: unknown[]; _count: { lineItems: number } }>;
    expect(counted[0]!.lineItems).toEqual([]);
    expect(counted[0]!._count.lineItems).toBe(0);
  });

  it("changes and deletes nothing through another shop's supplier", async () => {
    const db = dbA();
    const throughOrder = (name: string) => ({
      purchaseOrder: { supplier: { name } },
    });

    expect(
      await db.pOLineItem.updateMany({
        where: throughOrder("SECRET-B"),
        data: { note: "changed" },
      }),
    ).toEqual({ count: 0 });
    expect(
      await db.pOLineItem.deleteMany({ where: throughOrder("SECRET-U") }),
    ).toEqual({ count: 0 });
    expect(await prisma.pOLineItem.count({ where: { note: "changed" } })).toBe(
      0,
    );
    expect(await prisma.pOLineItem.count()).toBe(3);

    expect(
      await db.pOLineItem.updateMany({
        where: throughOrder("Own supplier"),
        data: { note: "changed" },
      }),
    ).toEqual({ count: 1 });
  });

  it("takes no relation filter in the where of a nested updateMany or deleteMany", async () => {
    const db = dbA();
    const nested = (lineItems: Record<string, unknown>) =>
      db.purchaseOrder.update({
        where: { id: orderOwn.id },
        data: { lineItems },
      });
    const through = { purchaseOrder: { supplier: { name: "SECRET-B" } } };

    // Prisma's own input types for these two hold no relation fields.
    await expect(
      nested({ updateMany: { where: through, data: { note: "changed" } } }),
    ).rejects.toBeInstanceOf(Prisma.PrismaClientValidationError);
    await expect(nested({ deleteMany: through })).rejects.toBeInstanceOf(
      Prisma.PrismaClientValidationError,
    );
    expect(await prisma.pOLineItem.count({ where: { note: "changed" } })).toBe(
      0,
    );
    expect(await prisma.pOLineItem.count()).toBe(3);

    // The same writes with a filter on the lines' own columns go through.
    await nested({
      updateMany: { where: { orderedQty: 1 }, data: { note: "changed" } },
    });
    expect(await prisma.pOLineItem.count({ where: { note: "changed" } })).toBe(
      1,
    );
    await nested({ deleteMany: { note: "changed" } });
    expect(await prisma.pOLineItem.count()).toBe(2);
  });

  it("refuses an order through a relation and a select of a relation it has no scope rule for", async () => {
    const db = dbA();
    await expect(
      db.purchaseOrder.findMany({ orderBy: { supplier: { name: "asc" } } }),
    ).rejects.toMatchObject({ code: "unknown_relation_shape" });
    await expect(
      db.purchaseOrder.findMany({
        include: {
          lineItems: { orderBy: { purchaseOrder: { notes: "asc" } } },
        },
      }),
    ).rejects.toMatchObject({ code: "unknown_relation_shape" });
    await expect(
      db.stocktake.findMany({ select: { id: true, recountEvents: true } }),
    ).rejects.toMatchObject({ code: "unknown_relation_shape" });

    // Ordering by the model's own columns, and a listed relation, still work.
    const rows = (await db.purchaseOrder.findMany({
      orderBy: [{ poNumber: { sort: "asc", nulls: "last" } }, { id: "asc" }],
      select: {
        id: true,
        lineItems: { orderBy: { id: "asc" }, select: { id: true } },
      },
    })) as Array<{ lineItems: unknown[] }>;
    expect(rows).toHaveLength(3);
    expect(rows.every((row) => row.lineItems.length === 1)).toBe(true);
  });

  it("refuses a relation filter it cannot scope", async () => {
    const db = dbA();
    await expect(
      db.supplier.count({ where: { purchaseOrders: { notes: "own" } } }),
    ).rejects.toMatchObject({ code: "unknown_relation_shape" });
    await expect(
      db.purchaseOrderCharge.count({
        where: { shop: { myshopifyDomain: SHOP_B_DOMAIN } },
      }),
    ).rejects.toMatchObject({ code: "unknown_relation_shape" });
  });
});
