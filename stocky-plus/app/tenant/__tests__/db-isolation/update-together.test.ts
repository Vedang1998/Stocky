/**
 * Rows of one document updated with one statement for every set of values,
 * against PostgreSQL through the tenant database wrapper.
 */
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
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
  let dbA: TenantDb;
  let dbB: TenantDb;

  const suppliersOf = async (db: TenantDb) => {
    const rows: Array<{
      id: string;
      contactName: string | null;
      defaultLeadTimeDays: number | null;
    }> = await db.supplier.findMany({ orderBy: { id: "asc" } });
    return rows.map((s) => [s.id, s.contactName, s.defaultLeadTimeDays]);
  };
  const untouched = (ids: string[]) => ids.map((id) => [id, null, null]);

  beforeAll(async () => {
    const { migrationPrisma, runtimePrisma } = await resetAndEnforce();
    const { shopA, shopB } = await seedTwoShops(migrationPrisma);
    await Promise.all([
      migrationPrisma.$disconnect(),
      runtimePrisma.$disconnect(),
    ]);
    const connect = (shopId: string, myshopifyDomain: string) =>
      createTenantDb(
        issueTenantAuthority({
          shopId,
          myshopifyDomain,
          source: "verified_admin_request",
        }),
      );
    dbA = connect(shopA.id, SHOP_A_DOMAIN);
    dbB = connect(shopB.id, SHOP_B_DOMAIN);
  }, 180_000);

  beforeEach(async () => {
    for (const [db, ids] of [
      [dbA, ["a1", "a2", "a3"]],
      [dbB, ["b1"]],
    ] as const) {
      await db.supplier.deleteMany({});
      await db.supplier.createMany({
        data: ids.map((id) => ({ id, name: id })),
      });
    }
  });

  it("gives each row its own values", async () => {
    await updateTogether(dbA, "supplier", [
      { id: "a1", data: { contactName: "Kim", defaultLeadTimeDays: 3 } },
      { id: "a2", data: { contactName: "Lee", defaultLeadTimeDays: 3 } },
      { id: "a3", data: { contactName: "Kim", defaultLeadTimeDays: 3 } },
    ]);

    expect(await suppliersOf(dbA)).toEqual([
      ["a1", "Kim", 3],
      ["a2", "Lee", 3],
      ["a3", "Kim", 3],
    ]);
  });

  it("sends nothing for no rows", async () => {
    await updateTogether(dbA, "supplier", []);
    expect(await suppliersOf(dbA)).toEqual(untouched(["a1", "a2", "a3"]));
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
    expect(await suppliersOf(dbA)).toEqual(untouched(["a1", "a2", "a3"]));
    expect(await suppliersOf(dbB)).toEqual(untouched(["b1"]));
  });
});
