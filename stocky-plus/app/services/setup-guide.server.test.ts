import { describe, expect, it, vi } from "vitest";
import { loadSetupGuide } from "./setup-guide.server";
import type { TenantDb } from "../tenant/tenant-db.server";

function fakeDb(locationNames: string[]) {
  const findManyLocations = vi.fn().mockResolvedValue(
    locationNames.map((name) => ({ name })),
  );
  const db = {
    shopifyVariantFact: {
      findFirst: vi.fn().mockResolvedValue({ shopifyGid: "gid://shopify/ProductVariant/1" }),
    },
    shopifyLocationFact: { findMany: findManyLocations },
    supplier: { count: vi.fn().mockResolvedValue(0) },
    purchaseOrder: { findFirst: vi.fn().mockResolvedValue(null) },
    purchasingEvent: { findFirst: vi.fn().mockResolvedValue(null) },
    purchaseOrderReceipt: { findFirst: vi.fn().mockResolvedValue(null) },
  };
  return { db: db as unknown as TenantDb, findManyLocations };
}

describe("loadSetupGuide", () => {
  it("counts the same locations as the plan page: active, and not owned by a fulfilment service", async () => {
    const { db, findManyLocations } = fakeDb(["Main shop", "Back room"]);

    const guide = await loadSetupGuide(db);

    expect(findManyLocations).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          existenceState: "LIVE",
          isActive: true,
          isFulfillmentService: false,
        }),
      }),
    );
    const step = guide.steps.find((candidate) => candidate.id === "locations");
    expect(step?.detail).toContain("2 active locations");
  });
});
