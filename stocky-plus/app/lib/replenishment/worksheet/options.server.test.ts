/**
 * The worksheet setup lists: vendors and product types stop at a limit, and
 * the page is told when that happens.
 */
import { describe, expect, it, vi } from "vitest";
import type { TenantDb } from "../../../tenant/tenant-db.server";
import { loadSetupOptions } from "./options.server";

function fakeDb(vendorCount: number, typeCount: number) {
  const groupBy = vi.fn(
    async ({ by, take }: { by: string[]; take: number }) => {
      const column = by[0];
      const total = column === "vendor" ? vendorCount : typeCount;
      return Array.from({ length: Math.min(total, take) }, (_, n) => ({
        [column]: `${column} ${n}`,
      }));
    },
  );
  const db = {
    shopifyLocationFact: { findMany: vi.fn(async () => []) },
    shopifyProductFact: { groupBy },
  };
  return { db: db as unknown as TenantDb, groupBy };
}

describe("loadSetupOptions", () => {
  it("lists every vendor and product type when they fit, and says nothing is cut", async () => {
    const { db } = fakeDb(3, 2);
    const options = await loadSetupOptions(db);
    expect(options.vendors).toHaveLength(3);
    expect(options.productTypes).toHaveLength(2);
    expect(options.vendorsCut).toBe(false);
    expect(options.productTypesCut).toBe(false);
  });

  it("lists exactly 1,000 without saying it is cut", async () => {
    const { db } = fakeDb(1000, 1000);
    const options = await loadSetupOptions(db);
    expect(options.vendors).toHaveLength(1000);
    expect(options.vendorsCut).toBe(false);
  });

  it("leaves blank vendors out in the query, so they never count toward the limit", async () => {
    const { db, groupBy } = fakeDb(3, 2);
    await loadSetupOptions(db);
    expect(groupBy).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          vendor: { not: null, notIn: [""] },
        }),
      }),
    );
  });

  it("shows the first 1,000 of 1,001 vendors and says the list is cut", async () => {
    const { db } = fakeDb(1001, 5);
    const options = await loadSetupOptions(db);
    expect(options.vendors).toHaveLength(1000);
    expect(options.vendors[999]).toBe("vendor 999");
    expect(options.vendorsCut).toBe(true);
    expect(options.productTypesCut).toBe(false);
  });
});
