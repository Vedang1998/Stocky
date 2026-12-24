/**
 * The Bundles page's list on the real database under full enforcement: whole
 * bundles on every page, a search that finds a bundle by itself or by one of
 * its components, and nothing of another shop.
 */
import { beforeAll, describe, expect, it } from "vitest";
import {
  BUNDLE_PAGE_SIZE,
  listBundles,
} from "../../../lib/bundles/bundle-list.server";
import {
  completeProductData,
  completeVariantData,
} from "../../../../scripts/tenant-enforcement/tests/pr5-f3-test-helpers";
import { issueTenantAuthority } from "../../authority.server";
import { createTenantDb, type TenantDb } from "../../tenant-db.server";
import {
  resetAndEnforce,
  seedTwoShops,
  SHOP_A_DOMAIN,
  SHOP_B_DOMAIN,
} from "./helpers";

const BUNDLES = BUNDLE_PAGE_SIZE + 2;
const gid = (id: string) => `gid://shopify/ProductVariant/${id}`;
const boxId = (n: number) => `1${String(n).padStart(3, "0")}`;
const box = (n: number) => gid(boxId(n));
const RIBBON = gid("2001");
const CANDLE = gid("2002");
const SHOP_B_BUNDLE = gid("9001");

describe("mapped bundles", () => {
  let dbA: TenantDb;

  /** One product of the shop with these variants, as a sync stores them. */
  async function product(
    db: TenantDb,
    productId: string,
    rows: Array<{ id: string; name: string; sku: string }>,
  ) {
    const { shopId } = db.authority;
    await db.shopifyProductFact.create({
      data: completeProductData({ id: productId, shopId }),
    });
    await db.shopifyVariantFact.createMany({
      data: rows.map(({ id, name, sku }) => ({
        ...completeVariantData({ id, shopId, productId }),
        displayName: name,
        sku,
      })),
    });
    await db.shopifyVariantCache.createMany({
      data: rows.map(({ id, name, sku }) => ({
        shopifyVariantId: gid(id),
        title: name,
        sku,
      })),
    });
  }

  const shown = (list: Awaited<ReturnType<typeof listBundles>>) => [
    ...new Set(list.components.map((component) => component.bundleVariantId)),
  ];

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
    const dbB = connect(shopB.id, SHOP_B_DOMAIN);

    const numbers = Array.from({ length: BUNDLES }, (_, i) => i);
    await product(dbA, "1", [
      ...numbers.map((n) => ({
        id: boxId(n),
        name: `Gift box ${n}`,
        sku: `BOX-${n}`,
      })),
      { id: "2001", name: "Ribbon", sku: "RIB_1" },
      { id: "2002", name: "Candle", sku: "CAN-1" },
      // Matches a search, but no bundle names it.
      { id: "3001", name: "Candle holder", sku: "HOL-1" },
    ]);
    await product(dbB, "2", [
      { id: "9001", name: "Gift box of shop B", sku: "B-1" },
    ]);
    await dbA.bomComponent.createMany({
      data: [
        ...numbers.map((n) => ({
          bundleVariantId: box(n),
          componentVariantId: RIBBON,
          quantity: "0.5",
        })),
        {
          bundleVariantId: box(BUNDLE_PAGE_SIZE - 1),
          componentVariantId: CANDLE,
          quantity: "2",
        },
      ],
    });
    await dbB.bomComponent.createMany({
      data: [
        {
          bundleVariantId: SHOP_B_BUNDLE,
          componentVariantId: CANDLE,
          quantity: "1",
        },
      ],
    });
  }, 180_000);

  it("shows every bundle once over its pages, each with all its components", async () => {
    const first = await listBundles(dbA, { search: "", page: 1 });
    const second = await listBundles(dbA, { search: "", page: 2 });
    const third = await listBundles(dbA, { search: "", page: 3 });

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
    const find = async (search: string) => shown(await listBundles(dbA, { search, page: 1 }));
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
    const second = await listBundles(dbA, { search: "ribbon", page: 2 });
    expect(shown(second)).toEqual([box(BUNDLES - 2), box(BUNDLES - 1)]);
    expect(second.hasNextPage).toBe(false);
  });

  it("shows one bundle on its own, but never another shop's", async () => {
    const one = { search: "", page: 1 };
    expect(shown(await listBundles(dbA, { ...one, bundleVariantId: box(9) }))).toEqual([box(9)]);
    expect((await listBundles(dbA, { ...one, bundleVariantId: SHOP_B_BUNDLE })).components).toEqual([]);
  });
});
