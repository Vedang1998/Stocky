/**
 * The Adjustments product search route and the line the page writes for a
 * picked product. Shop isolation against PostgreSQL is covered in
 * app/tenant/__tests__/adjustments-item-search.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { LoaderFunctionArgs } from "react-router";
import { itemCode } from "../components/adjustments/ItemSearch";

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
          displayName: "House Red",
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

  it("writes the SKU, then the barcode, and the variant ID for a product with neither", () => {
    const base = { variantGid: "gid://shopify/ProductVariant/9", displayName: "Tea" };
    expect(itemCode({ ...base, sku: "TEA-1", barcode: "123" })).toBe("TEA-1");
    expect(itemCode({ ...base, sku: null, barcode: "123" })).toBe("123");
    expect(itemCode({ ...base, sku: null, barcode: null })).toBe(base.variantGid);
  });
});
