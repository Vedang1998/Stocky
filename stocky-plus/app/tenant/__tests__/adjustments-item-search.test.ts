import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { LoaderFunctionArgs } from "react-router";
import type { PrismaClient } from "@prisma/client";
import { itemCode } from "../../components/adjustments/ItemSearch";
import { parseAdjustmentLines } from "../../services/adjustments/adjustment-input";
import {
  findVariantsByCode,
  variantsMatchingCode,
} from "../../services/inventory-writes/variant-items.server";
import { issueTenantAuthority } from "../authority.server";
import { createTenantDb } from "../tenant-db.server";
import {
  clearCatalogFacts,
  createPrisma,
  resetPublicSchema,
  seedCatalogVariant,
  seedVariantCacheRow,
  seedTwoShops,
  SHOP_A_DOMAIN,
  SHOP_B_DOMAIN,
} from "./helpers";

const { sessionShop } = vi.hoisted(() => ({ sessionShop: { domain: "" } }));

// Stand in for Shopify's session check only; tenant resolution and queries are real.
vi.mock("../../shopify.server", () => ({
  authenticate: {
    admin: async () => ({ admin: {}, session: { shop: sessionShop.domain } }),
  },
}));

const { loader } = await import("../../routes/app.adjustments_.search");

async function searchAs(shopDomain: string, text: string) {
  sessionShop.domain = shopDomain;
  const request = new Request(
    `https://app.example.com/app/adjustments/search?q=${encodeURIComponent(text)}`,
  );
  return loader({ request, params: {}, context: {} } as LoaderFunctionArgs);
}

describe("adjustments item search", () => {
  let prisma: PrismaClient;
  let shopAId: string;
  let shopBId: string;

  beforeAll(async () => {
    prisma = createPrisma();
    await resetPublicSchema(prisma);
  });

  beforeEach(async () => {
    await clearCatalogFacts(prisma);
    const shops = await seedTwoShops(prisma);
    shopAId = shops.shopA.id;
    shopBId = shops.shopB.id;
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it("finds a product with no SKU or barcode and adds it by variant ID", async () => {
    const a = await seedCatalogVariant(prisma, shopAId, "1001", null, {
      productTitle: "Loose Tea",
      sku: null,
    });
    await seedVariantCacheRow(prisma, shopAId, SHOP_A_DOMAIN, a.variantGid, null);

    const { items } = await searchAs(SHOP_A_DOMAIN, "loose tea");
    expect(items).toEqual([
      { variantGid: a.variantGid, displayName: "Loose Tea", sku: null, barcode: null },
    ]);

    // The line the page writes resolves, on the server, to that one variant.
    const code = itemCode(items[0]);
    expect(code).toBe(a.variantGid);
    const parsed = parseAdjustmentLines(`${code}, 4`, "ADJUST");
    if (!parsed.ok) throw new Error(parsed.errors.join(" "));
    const [line] = parsed.lines;
    const db = createTenantDb(
      issueTenantAuthority({
        shopId: shopAId,
        myshopifyDomain: SHOP_A_DOMAIN,
        source: "verified_admin_request",
      }),
    );
    const catalog = await findVariantsByCode(db, [line.code]);
    expect(variantsMatchingCode(catalog, line.code).map((v) => v.shopifyVariantId)).toEqual([
      a.variantGid,
    ]);
  });

  it("never finds, and never resolves, another shop's product", async () => {
    const b = await seedCatalogVariant(prisma, shopBId, "2001", "B-BARCODE", {
      productTitle: "Reserve Bourbon",
      sku: "BOURBON-750",
    });
    await seedVariantCacheRow(prisma, shopBId, SHOP_B_DOMAIN, b.variantGid, "BOURBON-750");

    for (const text of ["bourbon", "BOURBON-750", "B-BARCODE"]) {
      expect((await searchAs(SHOP_A_DOMAIN, text)).items).toEqual([]);
    }
    expect((await searchAs(SHOP_B_DOMAIN, "bourbon")).items).toHaveLength(1);

    // A variant ID typed or posted by shop A's user does not resolve to shop B's item.
    const dbA = createTenantDb(
      issueTenantAuthority({
        shopId: shopAId,
        myshopifyDomain: SHOP_A_DOMAIN,
        source: "verified_admin_request",
      }),
    );
    expect(await findVariantsByCode(dbA, [b.variantGid])).toEqual([]);
  });
});
