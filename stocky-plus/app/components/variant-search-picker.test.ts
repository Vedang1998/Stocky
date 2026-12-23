/**
 * The Bundles picker starts with nothing chosen, sends the chosen variant
 * with the form under the field's name, and shows the form's refusal.
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("react-router", () => ({
  useFetcher: () => ({ state: "idle", data: undefined, load: vi.fn() }),
}));

import { VariantSearchPicker } from "./bundles/VariantSearchPicker";

describe("VariantSearchPicker", () => {
  it("starts with nothing chosen and an empty hidden field of the given name", () => {
    const html = renderToStaticMarkup(
      createElement(VariantSearchPicker, {
        label: "Bundle variant",
        name: "bundleVariantId",
      }),
    );
    expect(html).toContain("Bundle variant");
    expect(html).toContain('name="bundleVariantId"');
    expect(html).toContain('value=""');
    expect(html).toContain("None chosen yet.");
    expect(html).toContain("Search by product name, SKU or barcode");
  });

  it("shows why the form refused the choice", () => {
    const html = renderToStaticMarkup(
      createElement(VariantSearchPicker, {
        label: "Component variant",
        name: "componentVariantId",
        error: "A bundle can't contain itself.",
      }),
    );
    expect(html).toContain("A bundle can&#x27;t contain itself.");
  });
});
