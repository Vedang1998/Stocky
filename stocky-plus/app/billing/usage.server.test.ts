import { describe, expect, it, vi } from "vitest";
import type { TenantDb } from "../tenant/tenant-db.server";
import {
  countActiveLocations,
  countActiveVariants,
  getPlanUsage,
} from "./usage.server";

function fakeDb(counts: { locations: number; variants?: number }) {
  const locationCount = vi.fn(async () => counts.locations);
  const variantCount = vi.fn(async () => counts.variants ?? 0);
  const db = {
    shopifyLocationFact: { count: locationCount },
    shopifyVariantFact: { count: variantCount },
  } as unknown as TenantDb;
  return { db, locationCount, variantCount };
}

const ACTIVE_VARIANTS = {
  existenceState: "LIVE",
  product: { existenceState: "LIVE", status: "ACTIVE" },
};

describe("getPlanUsage", () => {
  it("counts live active locations and variants of Active products", async () => {
    const { db, locationCount, variantCount } = fakeDb({
      locations: 2,
      variants: 340,
    });

    await expect(getPlanUsage(db)).resolves.toEqual({
      locations: 2,
      activeVariants: 340,
    });
    expect(locationCount).toHaveBeenCalledWith({
      where: {
        existenceState: "LIVE",
        isActive: true,
        isFulfillmentService: false,
      },
    });
    expect(variantCount).toHaveBeenCalledWith({ where: ACTIVE_VARIANTS });
  });

  it("reports locations as unknown before the catalog has synced", async () => {
    const { db } = fakeDb({ locations: 0 });
    const usage = await getPlanUsage(db);

    expect(usage.locations).toBeNull();
    expect(usage.activeVariants).toBeNull();
  });
});

describe("bounded counts", () => {
  it("stop after the given number of rows, so a limit check never counts the whole catalog", async () => {
    const { db, locationCount, variantCount } = fakeDb({
      locations: 1,
    });
    await countActiveLocations(db, 6);
    await countActiveVariants(db, 15_001);

    expect(locationCount).toHaveBeenCalledWith({
      where: {
        existenceState: "LIVE",
        isActive: true,
        isFulfillmentService: false,
      },
      take: 6,
    });
    expect(variantCount).toHaveBeenCalledWith({
      where: ACTIVE_VARIANTS,
      take: 15_001,
    });
  });
});
