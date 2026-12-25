import { describe, expect, it, vi } from "vitest";
import type { TenantDb } from "../../tenant/tenant-db.server";
import {
  findVariantInventoryItems,
  findVariantsById,
  findVariantsByInventoryItem,
} from "./variant-items.server";

const GID = "gid://shopify/ProductVariant/1";
const ITEM = "gid://shopify/InventoryItem/1";

function dbWith(title: string) {
  return {
    shopifyVariantCache: {
      findMany: vi.fn().mockResolvedValue([
        { shopifyVariantId: GID, title, sku: "MUG", barcode: null, inventoryItemId: ITEM },
      ]),
    },
  } as unknown as TenantDb;
}

describe("variant names on count, transfer and adjustment lines", () => {
  it.each(["Zzt Rehearsal Mug — Default Title", "Zzt Rehearsal Mug - Default Title"])(
    "leave 'Default Title' off a product's only variant: %s",
    async (cached) => {
      const db = dbWith(cached);
      expect((await findVariantsById(db, [GID])).get(GID)?.title).toBe("Zzt Rehearsal Mug");
      expect((await findVariantsByInventoryItem(db, [ITEM])).get(ITEM)?.title).toBe(
        "Zzt Rehearsal Mug",
      );
      expect((await findVariantInventoryItems(db, [GID])).get(GID)?.title).toBe(
        "Zzt Rehearsal Mug",
      );
    },
  );

  it("keep the name of a real variant", async () => {
    const db = dbWith("Zzt Rehearsal Mug — Large");
    expect((await findVariantsById(db, [GID])).get(GID)?.title).toBe("Zzt Rehearsal Mug — Large");
  });
});
