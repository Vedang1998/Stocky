/**
 * The Bundles page's list on the real database under full enforcement: whole
 * bundles on every page, a search that finds a bundle by itself or by one of
 * its components, and nothing of another shop.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { PrismaClient } from "@prisma/client";
import {
  BUNDLE_PAGE_SIZE,
  listBundles,
} from "../../../lib/bundles/bundle-list.server";
import { issueTenantAuthority } from "../../authority.server";
import { createTenantDb, type TenantDb } from "../../tenant-db.server";
import {
  requireRuntimeUrl,
  resetAndEnforce,
  seedTwoShops,
  SHOP_A_DOMAIN,
  SHOP_B_DOMAIN,
} from "./helpers";

const BUNDLES = BUNDLE_PAGE_SIZE + 2;
const box = (n: number) => `gid://shopify/ProductVariant/1${String(n).padStart(3, "0")}`;
const RIBBON = "gid://shopify/ProductVariant/2001";
const CANDLE = "gid://shopify/ProductVariant/2002";

describe("mapped bundles", () => {
  let migrationPrisma: PrismaClient;
  let db: TenantDb;

  async function variants(
    shop: { id: string; myshopifyDomain: string },
    rows: Array<{ gid: string; name: string; sku: string }>,
  ) {
    await migrationPrisma.shopifyVariantFact.createMany({
      data: rows.map(({ gid, name, sku }) => ({
        shopId: shop.id,
        shopifyGid: gid,
        shopifyProductGid: "gid://shopify/Product/1",
        title: "Default Title",
        displayName: name,
        sku,
        selectedOptions: [],
        priceAmount: "10.00",
        currencyCode: "USD",
        existenceState: "LIVE",
        existenceKind: "LIVE_FULL_SYNC_PRESENT",
        existenceObservedAt: new Date("2026-11-01T00:00:00Z"),
        sourceKind: "FULL_SYNC",
      })),
    });
    await migrationPrisma.shopifyVariantCache.createMany({
      data: rows.map(({ gid, sku }) => ({
        shop: shop.myshopifyDomain,
        shopId: shop.id,
        shopifyVariantId: gid,
        shopifyProductId: "gid://shopify/Product/1",
        title: "Default Title",
        sku,
      })),
    });
  }

  const shown = (list: Awaited<ReturnType<typeof listBundles>>) => [
    ...new Set(list.components.map((component) => component.bundleVariantId)),
  ];

  beforeAll(async () => {
    const reset = await resetAndEnforce();
    migrationPrisma = reset.migrationPrisma;
    await reset.runtimePrisma.$disconnect();
    const { shopA, shopB } = await seedTwoShops(migrationPrisma);

    const boxes = Array.from({ length: BUNDLES }, (_, i) => box(i));
    await variants({ ...shopA, myshopifyDomain: SHOP_A_DOMAIN }, [
      ...boxes.map((gid, i) => ({ gid, name: `Gift box ${i}`, sku: `BOX-${i}` })),
      { gid: RIBBON, name: "Ribbon", sku: "RIB_1" },
      { gid: CANDLE, name: "Candle", sku: "CAN-1" },
      // Matches a search, but no bundle names it.
      { gid: "gid://shopify/ProductVariant/3001", name: "Candle holder", sku: "HOL-1" },
    ]);
    await variants({ ...shopB, myshopifyDomain: SHOP_B_DOMAIN }, [
      { gid: "gid://shopify/ProductVariant/9001", name: "Gift box of shop B", sku: "B-1" },
    ]);
    await migrationPrisma.bomComponent.createMany({
      data: [
        ...boxes.map((bundleVariantId) => ({
          shop: SHOP_A_DOMAIN,
          shopId: shopA.id,
          bundleVariantId,
          componentVariantId: RIBBON,
          quantity: "0.5",
        })),
        {
          shop: SHOP_A_DOMAIN,
          shopId: shopA.id,
          bundleVariantId: box(BUNDLE_PAGE_SIZE - 1),
          componentVariantId: CANDLE,
          quantity: "2",
        },
        {
          shop: SHOP_B_DOMAIN,
          shopId: shopB.id,
          bundleVariantId: "gid://shopify/ProductVariant/9001",
          componentVariantId: CANDLE,
          quantity: "1",
        },
      ],
    });

    requireRuntimeUrl();
    db = createTenantDb(
      issueTenantAuthority({
        shopId: shopA.id,
        myshopifyDomain: SHOP_A_DOMAIN,
        source: "verified_admin_request",
      }),
    );
  }, 180_000);

  afterAll(async () => {
    await migrationPrisma?.$disconnect();
  });

  it("shows every bundle once over its pages, each with all its components", async () => {
    const first = await listBundles(db, { search: "", page: 1 });
    const second = await listBundles(db, { search: "", page: 2 });
    const third = await listBundles(db, { search: "", page: 3 });

    expect([...shown(first), ...shown(second)]).toEqual(
      Array.from({ length: BUNDLES }, (_, i) => box(i)),
    );
    expect(shown(first)).toHaveLength(BUNDLE_PAGE_SIZE);
    // The page's last bundle has two components; neither is left behind.
    expect(first.components.slice(-2).map((c) => c.componentVariantId)).toEqual([RIBBON, CANDLE]);
    expect(first.hasNextPage).toBe(true);
    expect(second.hasNextPage).toBe(false);
    expect(third).toMatchObject({ components: [], variants: [], hasNextPage: false });
    expect(second.variants).toContainEqual({ shopifyVariantId: RIBBON, title: "Ribbon" });
  });

  it("finds bundles by their own name or SKU, and by a component's", async () => {
    const find = async (search: string) => shown(await listBundles(db, { search, page: 1 }));
    expect(await find("box 7")).toEqual([box(7)]);
    expect(await find("box-7")).toEqual([box(7)]);
    expect(await find("candle")).toEqual([box(BUNDLE_PAGE_SIZE - 1)]);
    expect(await find("RIB_1")).toHaveLength(BUNDLE_PAGE_SIZE);
    // `%` and `_` are typed characters, not wildcards.
    expect(await find("BOX_7")).toEqual([]);
    expect(await find("%")).toEqual([]);
    // Another shop's bundle, and a match no bundle names.
    expect(await find("shop B")).toEqual([]);
    expect(await find("holder")).toEqual([]);
  });

  it("pages through what a search found", async () => {
    const second = await listBundles(db, { search: "ribbon", page: 2 });
    expect(shown(second)).toEqual([box(BUNDLES - 2), box(BUNDLES - 1)]);
    expect(second.hasNextPage).toBe(false);
  });

  it("shows one bundle on its own, but never another shop's", async () => {
    const one = { search: "", page: 1 };
    expect(shown(await listBundles(db, { ...one, bundleVariantId: box(9) }))).toEqual([box(9)]);
    const foreign = "gid://shopify/ProductVariant/9001";
    expect((await listBundles(db, { ...one, bundleVariantId: foreign })).components).toEqual([]);
  });
});
