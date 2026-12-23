/**
 * The Adjustments search shows each product's full name, its variant when
 * the name does not say it, and keeps the names of picked products listed
 * for as long as their lines are in the Items box.
 */
import { describe, expect, it } from "vitest";
import { pickedCodes, showVariantTitle } from "./adjustments/ItemSearch";

describe("showVariantTitle", () => {
  it("adds a variant line when the name leaves the variant out", () => {
    expect(
      showVariantTitle({ displayName: "Trail Shoe", variantTitle: "Size 9" }),
    ).toBe(true);
  });

  it("adds nothing when the name already ends in the variant", () => {
    expect(
      showVariantTitle({
        displayName: "Trail Shoe - Size 9",
        variantTitle: "Size 9",
      }),
    ).toBe(false);
  });

  it("still adds the line when the variant title only appears inside the name", () => {
    expect(
      showVariantTitle({ displayName: "Snowboard", variantTitle: "S" }),
    ).toBe(true);
    expect(
      showVariantTitle({
        displayName: "Snowboard - Medium",
        variantTitle: "S",
      }),
    ).toBe(true);
    expect(
      showVariantTitle({ displayName: "Snowboard - S", variantTitle: "S" }),
    ).toBe(false);
  });

  it("adds nothing for a product with a single default variant", () => {
    expect(
      showVariantTitle({
        displayName: "House Red",
        variantTitle: "Default Title",
      }),
    ).toBe(false);
    expect(
      showVariantTitle({ displayName: "House Red", variantTitle: "" }),
    ).toBe(false);
  });
});

describe("pickedCodes", () => {
  const names = {
    "gid://shopify/ProductVariant/1": "Trail Shoe - 9",
    "SKU-2": "Wool Sock",
  };

  it("lists a picked product again after the box is rebuilt with its lines", () => {
    expect(
      pickedCodes("gid://shopify/ProductVariant/1, \nSKU-2, 4", names),
    ).toEqual(["gid://shopify/ProductVariant/1", "SKU-2"]);
  });

  it("drops a product whose line was deleted, and lines typed by hand", () => {
    expect(pickedCodes("SKU-2, 4\nTYPED-9, 3", names)).toEqual(["SKU-2"]);
    expect(pickedCodes("", names)).toEqual([]);
  });

  it("does not mistake a built-in property name for a picked code", () => {
    expect(pickedCodes("constructor, 1\ntoString, 2", names)).toEqual([]);
  });
});
