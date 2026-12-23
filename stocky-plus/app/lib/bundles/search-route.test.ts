/**
 * The Bundles search finds any variant of the signed-in shop by name, SKU or
 * barcode, so a variant after the first 250 can still be chosen.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { LoaderFunctionArgs } from "react-router";

const { requireAdminTenant, searchLiveVariants } = vi.hoisted(() => ({
  requireAdminTenant: vi.fn(),
  searchLiveVariants: vi.fn(),
}));

vi.mock("../../tenant/require-admin-tenant.server", () => ({
  requireAdminTenant,
}));
vi.mock("../../services/barcode-lookup.server", () => ({ searchLiveVariants }));

import { loader } from "../../routes/app.bundles_.search";

const call = (q: string) =>
  loader({
    request: new Request(
      `https://app.example/app/bundles/search?q=${encodeURIComponent(q)}`,
    ),
    params: {},
    context: {},
  } as unknown as LoaderFunctionArgs);

describe("Bundles variant search", () => {
  beforeEach(() => {
    requireAdminTenant.mockReset();
    searchLiveVariants.mockReset();
  });

  it("searches the signed-in shop's catalog and returns only what the picker shows", async () => {
    const db = { tenant: "shop-a" };
    requireAdminTenant.mockResolvedValue({ db });
    searchLiveVariants.mockResolvedValue({
      variants: [
        {
          variantGid: "gid://shopify/ProductVariant/251",
          productGid: "gid://shopify/Product/9",
          displayName: "Tea tin - Large",
          productTitle: "Tea tin",
          variantTitle: "Large",
          sku: "TEA-L",
          barcode: null,
          imageUrl: "https://cdn.example/x.png",
        },
      ],
      truncated: true,
    });

    const result = await call("tea");

    expect(searchLiveVariants).toHaveBeenCalledWith(db, "tea");
    expect(result).toEqual({
      items: [
        {
          variantGid: "gid://shopify/ProductVariant/251",
          displayName: "Tea tin - Large",
          sku: "TEA-L",
          barcode: null,
        },
      ],
      truncated: true,
    });
  });

  it("refuses a user who is not allowed in and never queries the catalog", async () => {
    requireAdminTenant.mockRejectedValue(
      new Response("Unauthorized", { status: 401 }),
    );

    await expect(call("tea")).rejects.toBeInstanceOf(Response);
    expect(searchLiveVariants).not.toHaveBeenCalled();
  });

  it("searches for nothing when no text was typed", async () => {
    requireAdminTenant.mockResolvedValue({ db: {} });
    searchLiveVariants.mockResolvedValue({ variants: [], truncated: false });

    expect(await call("")).toEqual({ items: [], truncated: false });
    expect(searchLiveVariants).toHaveBeenCalledWith({}, "");
  });
});
