import { describe, expect, it } from "vitest";
import { noProductsMessage } from "./empty-catalog";

const NONE = { vendor: null, productType: null, supplierId: null };

describe("noProductsMessage", () => {
  it("points a store with no products to the first sync or to Shopify", () => {
    const message = noProductsMessage(NONE);
    expect(message).toContain("first sync");
    expect(message).toContain("add active products in Shopify");
    expect(message).not.toContain("this selection");
  });

  it.each([
    ["a vendor", { ...NONE, vendor: "Acme" }],
    ["a product type", { ...NONE, productType: "Shoes" }],
    ["a supplier", { ...NONE, supplierId: "s1" }],
  ])(
    "says that a filter matched nothing when %s is chosen",
    (_label, selection) => {
      expect(noProductsMessage(selection)).toBe(
        "No products match this selection.",
      );
    },
  );
});
