/**
 * A count's progress on the real database under full enforcement: the figures
 * come from lines the database has grouped, and only from the shop's own.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { PrismaClient, StocktakeLineItem } from "@prisma/client";
import { getStocktakeProgress } from "../../../services/stocktakes/stocktake-read.server";
import { issueTenantAuthority } from "../../authority.server";
import { createTenantDb } from "../../tenant-db.server";
import {
  requireRuntimeUrl,
  resetAndEnforce,
  seedTwoShops,
  SHOP_A_DOMAIN,
  SHOP_B_DOMAIN,
} from "./helpers";

const at = (minute: number) => new Date(Date.UTC(2026, 11, 1, 9, minute));

const COUNTED = { countedQty: 5, countSource: "MANUAL" } as const;

/** Two or more lines at the same quantities, so that the database groups them. */
const LINES: Array<Partial<StocktakeLineItem> & { expectedQty: number }> = [
  // As expected.
  { expectedQty: 5, ...COUNTED },
  { expectedQty: 5, ...COUNTED },
  { expectedQty: 5, countedQty: 5, countSource: "SCAN" },
  // Two over each, then three short.
  { expectedQty: 3, ...COUNTED },
  { expectedQty: 3, ...COUNTED },
  { expectedQty: 8, ...COUNTED },
  // Filled with zero: one as expected, two short by four each.
  { expectedQty: 0, countedQty: 0, countSource: "ZERO_FILL" },
  { expectedQty: 4, countedQty: 0, countSource: "ZERO_FILL" },
  { expectedQty: 4, countedQty: 0, countSource: "ZERO_FILL" },
  // Stock moved: two wait for review, two are reviewed at different times.
  { expectedQty: 9, ...COUNTED, movementDetectedQty: 7 },
  { expectedQty: 9, ...COUNTED, movementDetectedQty: 7 },
  { expectedQty: 9, ...COUNTED, movementDetectedQty: 7, movementReviewedAt: at(1) },
  { expectedQty: 9, ...COUNTED, movementDetectedQty: 7, movementReviewedAt: at(2) },
  // Counted after the movement: measured from 5, so no difference.
  {
    expectedQty: 9,
    ...COUNTED,
    movementDetectedQty: 5,
    movementBaselineQty: 5,
    movementReviewedAt: at(3),
  },
  // Not counted, one of them asked for again; so is one counted line.
  { expectedQty: 6 },
  { expectedQty: 6 },
  { expectedQty: 6, recountRequestedAt: at(4) },
  { expectedQty: 5, ...COUNTED, recountRequestedAt: at(5) },
];

describe("stocktake progress", () => {
  let migrationPrisma: PrismaClient;
  const shopIds: Record<string, string> = {};

  function tenantDb(myshopifyDomain: string) {
    requireRuntimeUrl();
    return createTenantDb(
      issueTenantAuthority({
        shopId: shopIds[myshopifyDomain]!,
        myshopifyDomain,
        source: "verified_admin_request",
      }),
    );
  }

  async function count(shop: string, lines: typeof LINES): Promise<string> {
    const shopId = shopIds[shop]!;
    const stocktake = await migrationPrisma.stocktake.create({
      data: {
        shop,
        shopId,
        locationId: "gid://shopify/Location/1",
        name: "Year end",
        status: "IN_PROGRESS",
      },
    });
    await migrationPrisma.stocktakeLineItem.createMany({
      data: lines.map((line, i) => ({
        ...line,
        shopId,
        stocktakeId: stocktake.id,
        shopifyVariantId: `gid://shopify/ProductVariant/${i}`,
      })),
    });
    return stocktake.id;
  }

  beforeAll(async () => {
    const reset = await resetAndEnforce();
    migrationPrisma = reset.migrationPrisma;
    await reset.runtimePrisma.$disconnect();
    const { shopA, shopB } = await seedTwoShops(migrationPrisma);
    shopIds[SHOP_A_DOMAIN] = shopA.id;
    shopIds[SHOP_B_DOMAIN] = shopB.id;
  }, 180_000);

  afterAll(async () => {
    await migrationPrisma?.$disconnect();
  });

  it("adds up counted, different, moved and asked-for-again lines", async () => {
    const id = await count(SHOP_A_DOMAIN, LINES);
    // The other shop's count must not add to this one's.
    await count(SHOP_B_DOMAIN, LINES);

    expect(await getStocktakeProgress(tenantDb(SHOP_A_DOMAIN), id)).toEqual({
      lineCount: 18,
      countedCount: 15,
      countedAboveZeroCount: 12,
      uncountedCount: 3,
      zeroFilledCount: 3,
      differenceCount: 9,
      unitsOver: 4,
      unitsShort: 27,
      movementReviewCount: 2,
      recountCount: 2,
    });
  });

  it("is all zero for a count without items, and for another shop's count", async () => {
    const empty = await count(SHOP_A_DOMAIN, []);
    const foreign = await count(SHOP_B_DOMAIN, LINES);

    for (const id of [empty, foreign]) {
      const progress = await getStocktakeProgress(tenantDb(SHOP_A_DOMAIN), id);
      expect(Object.values(progress).every((figure) => figure === 0)).toBe(true);
    }
  });
});
