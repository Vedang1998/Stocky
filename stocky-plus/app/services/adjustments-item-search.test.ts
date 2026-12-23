/**
 * The Adjustments product search route and the line the page writes for a
 * picked product. Shop isolation against PostgreSQL is covered in
 * app/tenant/__tests__/adjustments-item-search.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { LoaderFunctionArgs } from "react-router";
import { parseAdjustmentLines } from "./adjustments/adjustment-input";

const { requireAdminTenant, searchLiveVariants } = vi.hoisted(() => ({
  requireAdminTenant: vi.fn(),
  searchLiveVariants: vi.fn(),
}));

vi.mock("../tenant/require-admin-tenant.server", () => ({ requireAdminTenant }));
vi.mock("./barcode-lookup.server", () => ({ searchLiveVariants }));
const { loader } = await import("../routes/app.adjustments_.search");

const call = (query: string) =>
  loader({
    request: new Request(`https://app.example.com/app/adjustments/search?q=${query}`),
    params: {},
    context: {},
  } as LoaderFunctionArgs);

describe("adjustments product search", () => {
  beforeEach(() => {
    requireAdminTenant.mockReset();
    searchLiveVariants.mockReset();
  });

  it("searches the signed-in shop's database client and returns only what the page needs", async () => {
    const db = { tenant: "shop-a" };
    requireAdminTenant.mockResolvedValue({ db });
    searchLiveVariants.mockResolvedValue({
      variants: [
        {
          variantGid: "gid://shopify/ProductVariant/1",
          productGid: "gid://shopify/Product/1",
          displayName: "House Red",
          productTitle: "House Red",
          variantTitle: "Default Title",
          sku: null,
          barcode: null,
          imageUrl: "https://cdn.example/x.png",
        },
      ],
      truncated: false,
    });

    const result = await call("red");

    expect(searchLiveVariants).toHaveBeenCalledWith(db, "red");
    expect(result).toEqual({
      items: [
        {
          variantGid: "gid://shopify/ProductVariant/1",
          code: "gid://shopify/ProductVariant/1",
          displayName: "House Red",
          variantTitle: "Default Title",
          sku: null,
          barcode: null,
        },
      ],
      truncated: false,
    });
  });

  it("refuses a user who is not allowed in and never queries the catalog", async () => {
    requireAdminTenant.mockRejectedValue(new Response("Unauthorized", { status: 401 }));

    await expect(call("red")).rejects.toMatchObject({ status: 401 });
    expect(searchLiveVariants).not.toHaveBeenCalled();
  });

  const variant = (n: number, sku: string | null, barcode: string | null) => ({
    variantGid: `gid://shopify/ProductVariant/${n}`,
    productGid: "gid://shopify/Product/1",
    displayName: `Item ${n}`,
    productTitle: "Item",
    variantTitle: "Default Title",
    sku,
    barcode,
    imageUrl: null,
  });
  const cached = (n: number, sku: string | null, barcode: string | null) => ({
    shopifyVariantId: `gid://shopify/ProductVariant/${n}`,
    title: "Item",
    sku,
    barcode,
    inventoryItemId: null,
  });
  const codesFor = async (
    found: ReturnType<typeof variant>[],
    catalog: ReturnType<typeof cached>[],
  ) => {
    requireAdminTenant.mockResolvedValue({
      db: {
        shopifyVariantCache: { findMany: vi.fn().mockResolvedValue(catalog) },
      },
    });
    searchLiveVariants.mockResolvedValue({ variants: found, truncated: false });
    return (await call("x")).items.map((item) => item.code);
  };

  it("writes the SKU, then the barcode, and the variant ID for a product with neither", async () => {
    const found = [variant(1, "TEA-1", "111"), variant(2, null, "222"), variant(3, null, null)];
    const catalog = [cached(1, "TEA-1", "111"), cached(2, null, "222"), cached(3, null, null)];
    expect(await codesFor(found, catalog)).toEqual([
      "TEA-1",
      "222",
      "gid://shopify/ProductVariant/3",
    ]);
  });

  it("uses the variant ID when the SKU is empty or has spaces at an end", async () => {
    const found = [variant(1, "", null), variant(2, " TEA-2", null)];
    expect(await codesFor(found, [cached(1, "", null), cached(2, " TEA-2", null)])).toEqual([
      "gid://shopify/ProductVariant/1",
      "gid://shopify/ProductVariant/2",
    ]);
  });

  it("uses the variant ID when two products share the SKU, so neither is refused as ambiguous", async () => {
    const found = [variant(1, "DUP", null), variant(2, "DUP", null)];
    const catalog = [cached(1, "DUP", null), cached(2, "DUP", null)];
    expect(await codesFor(found, catalog)).toEqual([
      "gid://shopify/ProductVariant/1",
      "gid://shopify/ProductVariant/2",
    ]);
  });

  it("reads a bounded number of rows, and uses variant IDs when the codes name more than that", async () => {
    const found = [variant(1, "0", null), variant(2, "TEA-2", null)];
    const crowd = Array.from({ length: 101 }, (_, n) => cached(n + 1, "0", null));
    const findMany = vi.fn().mockResolvedValue(crowd);
    requireAdminTenant.mockResolvedValue({
      db: { shopifyVariantCache: { findMany } },
    });
    searchLiveVariants.mockResolvedValue({ variants: found, truncated: false });

    const codes = (await call("x")).items.map((item) => item.code);

    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({ take: 101 }),
    );
    expect(codes).toEqual([
      "gid://shopify/ProductVariant/1",
      "gid://shopify/ProductVariant/2",
    ]);
  });

  it("uses the variant ID for a SKU that holds a comma", async () => {
    expect(await codesFor([variant(1, "A,B", null)], [cached(1, "A,B", null)])).toEqual([
      "gid://shopify/ProductVariant/1",
    ]);
  });

  it("the line the page writes has no quantity and is refused until one is typed", () => {
    expect(parseAdjustmentLines("TEA-1, ", "SET").ok).toBe(false);
    expect(parseAdjustmentLines("TEA-1, 5", "SET").ok).toBe(true);
  });
});
