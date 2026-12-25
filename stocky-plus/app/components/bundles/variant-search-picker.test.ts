import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const fetcher = vi.hoisted(() => ({
  state: "idle" as "idle" | "loading",
  data: undefined as unknown,
  load: () => {},
}));

vi.mock("react-router", () => ({ useFetcher: () => fetcher }));
// Start with the results open, as they are after a search was sent.
vi.mock("../../lib/bundles/variant-picker", async (importOriginal) => {
  const real =
    await importOriginal<typeof import("../../lib/bundles/variant-picker")>();
  return { ...real, START_STATE: { picked: null, resultsOpen: true } };
});

import { VariantSearchPicker } from "./VariantSearchPicker";

function html(): string {
  return renderToStaticMarkup(
    createElement(VariantSearchPicker, { label: "Bundle", name: "bundle" }),
  );
}

function item(n: number) {
  return {
    variantGid: `gid://shopify/ProductVariant/${n}`,
    displayName: `Wine ${n}`,
    sku: `W-${n}`,
    barcode: null,
  };
}

describe("the variant search in the bundle form", () => {
  beforeEach(() => {
    fetcher.state = "idle";
    fetcher.data = undefined;
  });

  it("announces how many variants matched", () => {
    fetcher.data = { items: [item(1), item(2)], truncated: false };
    expect(html()).toMatch(/<div role="status"><s-text[^>]*>2 matches for/);
  });

  it("says the list is cut when there are more matches than shown", () => {
    fetcher.data = {
      items: Array.from({ length: 20 }, (_, n) => item(n + 1)),
      truncated: true,
    };
    const markup = html();
    expect(markup).toMatch(
      /<div role="status"><s-text[^>]*>Showing the first 20 matches for/,
    );
    expect(markup).not.toContain(">20 matches for");
  });
});
