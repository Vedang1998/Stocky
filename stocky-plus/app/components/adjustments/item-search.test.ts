import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const fetcher = vi.hoisted(() => ({
  state: "idle" as "idle" | "loading",
  data: undefined as unknown,
  load: () => {},
}));

vi.mock("react-router", () => ({ useFetcher: () => fetcher }));

import { AdjustmentItemSearch } from "./ItemSearch";

function html(): string {
  return renderToStaticMarkup(
    createElement(AdjustmentItemSearch, {
      textareaName: "items",
      names: {},
      onPick: () => {},
    }),
  );
}

function item(n: number) {
  return {
    variantGid: `gid://shopify/ProductVariant/${n}`,
    displayName: `Wine ${n}`,
    variantTitle: "Default Title",
    sku: `W-${n}`,
    barcode: null,
    code: `W-${n}`,
  };
}

describe("the product search above the Items box", () => {
  beforeEach(() => {
    fetcher.state = "idle";
    fetcher.data = undefined;
  });

  it("always has its announcement area, empty before a search", () => {
    expect(html()).toContain('<div role="status"></div>');
  });

  it("announces that nothing matched", () => {
    fetcher.data = { items: [], truncated: false };
    expect(html()).toMatch(
      /<div role="status"><s-paragraph>No product matches/,
    );
  });

  it("announces how many products matched", () => {
    fetcher.data = { items: [item(1), item(2)], truncated: false };
    expect(html()).toMatch(/<div role="status"><s-text[^>]*>2 matches for/);
    fetcher.data = { items: [item(1)], truncated: false };
    expect(html()).toMatch(/<div role="status"><s-text[^>]*>1 match for/);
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
    expect(markup.match(/Type more to narrow it down/g)).toHaveLength(1);
  });

  it("does not announce while a search is still running", () => {
    fetcher.state = "loading";
    fetcher.data = { items: [item(1)], truncated: false };
    expect(html()).toContain('<div role="status"></div>');
  });
});
