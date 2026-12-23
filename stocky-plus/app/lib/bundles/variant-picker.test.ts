/**
 * The Bundles variant picker: Enter searches without submitting the form,
 * a choice closes the results, and text too short to search says so.
 */
import { describe, expect, it, vi } from "vitest";
import {
  afterChoose,
  afterSearch,
  searchOnEnter,
  searchProblem,
  START_STATE,
} from "./variant-picker";

function key(name: string, extra: { isComposing?: boolean } = {}) {
  return {
    key: name,
    ...extra,
    preventDefault: vi.fn(),
    stopPropagation: vi.fn(),
  };
}

describe("searchOnEnter", () => {
  it("runs the search on Enter and keeps the key from submitting the form", () => {
    const search = vi.fn();
    const event = key("Enter");

    searchOnEnter(event, search);

    expect(search).toHaveBeenCalledTimes(1);
    expect(event.preventDefault).toHaveBeenCalled();
    expect(event.stopPropagation).toHaveBeenCalled();
  });

  it("ignores every other key, so typing is not interrupted", () => {
    const search = vi.fn();
    const event = key("a");

    searchOnEnter(event, search);

    expect(search).not.toHaveBeenCalled();
    expect(event.preventDefault).not.toHaveBeenCalled();
  });

  it("leaves Enter alone while a word is still being composed", () => {
    const search = vi.fn();

    searchOnEnter(key("Enter", { isComposing: true }), search);

    expect(search).not.toHaveBeenCalled();
  });
});

describe("what a choice does to the picker", () => {
  const variant = { gid: "gid://shopify/ProductVariant/20", name: "Tea tin" };

  it("starts with nothing chosen and no results", () => {
    expect(START_STATE).toEqual({ picked: null, resultsOpen: false });
  });

  it("shows results after a search and keeps an earlier choice", () => {
    const chosen = afterChoose(variant);
    expect(afterSearch(chosen)).toEqual({ picked: variant, resultsOpen: true });
  });

  it("closes the results when a variant is chosen", () => {
    const searching = afterSearch(START_STATE);
    expect(searching.resultsOpen).toBe(true);
    expect(afterChoose(variant)).toEqual({
      picked: variant,
      resultsOpen: false,
    });
  });
});

describe("searchProblem", () => {
  it("asks for text when nothing was typed", () => {
    expect(searchProblem("   ")).toBe(
      "Type a product name, SKU or barcode to search.",
    );
  });

  it("says a single letter is too short instead of saying nothing matches", () => {
    expect(searchProblem("s")).toBe("Type at least 2 characters to search.");
  });

  it("lets two or more characters through, ignoring edge spaces", () => {
    expect(searchProblem("sn")).toBeNull();
    expect(searchProblem(" snow ")).toBeNull();
  });
});
