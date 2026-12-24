/**
 * Rows of one document updated with one statement for every set of values,
 * against PostgreSQL through the tenant database wrapper.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { issueTenantAuthority } from "../../authority.server";
import { TenantAccessError } from "../../errors";
import { createTenantDb, type TenantDb } from "../../tenant-db.server";
import { updateTogether } from "../../update-together.server";
import {
  resetAndEnforce,
  seedTwoShops,
  SHOP_A_DOMAIN,
  SHOP_B_DOMAIN,
} from "./helpers";

describe("updateTogether", () => {
  let prisma: PrismaClient;
  let dbA: TenantDb;
  let shopAId: string;
  let shopBId: string;

  const names = async () =>
    (await prisma.supplier.findMany({ orderBy: { id: "asc" } })).map((s) => [
      s.id,
      s.contactName,
      s.defaultLeadTimeDays,
    ]);

  beforeAll(async () => {
    const ctx = await resetAndEnforce();
    prisma = ctx.migrationPrisma;
    await ctx.runtimePrisma.$disconnect();
    const { shopA, shopB } = await seedTwoShops(prisma);
    shopAId = shopA.id;
    shopBId = shopB.id;
    dbA = createTenantDb(
      issueTenantAuthority({
        source: "verified_admin_request",
        shopId: shopAId,
        myshopifyDomain: SHOP_A_DOMAIN,
      }),
    );
  }, 180_000);

  beforeEach(async () => {
    await prisma.supplier.deleteMany();
    await prisma.supplier.createMany({
      data: [
        ...["a1", "a2", "a3"].map((id) => ({ id, shop: SHOP_A_DOMAIN, shopId: shopAId, name: id })),
        { id: "b1", shop: SHOP_B_DOMAIN, shopId: shopBId, name: "b1" },
      ],
    });
  });

  afterAll(async () => {
    await prisma?.$disconnect();
  });

  it("gives each row its own values", async () => {
    await updateTogether(dbA, "supplier", [
      { id: "a1", data: { contactName: "Kim", defaultLeadTimeDays: 3 } },
      { id: "a2", data: { contactName: "Lee", defaultLeadTimeDays: 3 } },
      { id: "a3", data: { contactName: "Kim", defaultLeadTimeDays: 3 } },
    ]);

    expect(await names()).toEqual([
      ["a1", "Kim", 3],
      ["a2", "Lee", 3],
      ["a3", "Kim", 3],
      ["b1", null, null],
    ]);
  });

  it("sends nothing for no rows", async () => {
    await updateTogether(dbA, "supplier", []);
    expect((await names()).every(([, contact]) => contact === null)).toBe(true);
  });

  it.each([
    ["another shop's", "b1"],
    ["a missing", "gone"],
  ])("refuses %s row, and the transaction leaves every row as it was", async (_, id) => {
    const update = dbA.$transaction((tx) =>
      updateTogether(tx, "supplier", [
        { id: "a1", data: { contactName: "Kim" } },
        { id, data: { contactName: "Kim" } },
      ]),
    );

    await expect(update).rejects.toBeInstanceOf(TenantAccessError);
    expect((await names()).every(([, contact]) => contact === null)).toBe(true);
  });
});
