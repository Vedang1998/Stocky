/**
 * Choices offered when setting up a worksheet: the shop's active locations
 * and the vendors and product types that appear on its unarchived products.
 */
import type { TenantDb } from "../../../tenant/tenant-db.server";

const LIVE = "LIVE";
/** Longest list a picker shows; beyond this the merchant narrows by another field. */
const MAX_OPTIONS = 1000;

export type SetupOptions = {
  locations: Array<{ gid: string; name: string }>;
  vendors: string[];
  productTypes: string[];
  /** The vendor or product type list stops at the limit; some are not offered. */
  vendorsCut: boolean;
  productTypesCut: boolean;
};

async function distinctProductValues(
  db: TenantDb,
  column: "vendor" | "productType",
): Promise<{ values: string[]; cut: boolean }> {
  const rows: Array<Record<string, string | null>> = await db.shopifyProductFact.groupBy({
    by: [column],
    where: {
      existenceState: LIVE,
      status: { not: "ARCHIVED" },
      // Rows with no value, or a blank one, are not choices.
      [column]: { not: null, notIn: [""] },
    },
    orderBy: { [column]: "asc" },
    // One more than the limit, to know whether the list is cut.
    take: MAX_OPTIONS + 1,
  });
  const values = rows.flatMap((row) => {
    const value = row[column];
    return value ? [value] : [];
  });
  return {
    values: values.slice(0, MAX_OPTIONS),
    cut: rows.length > MAX_OPTIONS,
  };
}

export async function loadSetupOptions(db: TenantDb): Promise<SetupOptions> {
  const [locations, vendors, productTypes] = await Promise.all([
    db.shopifyLocationFact.findMany({
      where: { existenceState: LIVE, isActive: true },
      select: { shopifyGid: true, name: true },
      orderBy: { name: "asc" },
    }) as Promise<Array<{ shopifyGid: string; name: string }>>,
    distinctProductValues(db, "vendor"),
    distinctProductValues(db, "productType"),
  ]);
  return {
    locations: locations.map((location) => ({
      gid: location.shopifyGid,
      name: location.name,
    })),
    vendors: vendors.values,
    productTypes: productTypes.values,
    vendorsCut: vendors.cut,
    productTypesCut: productTypes.cut,
  };
}
