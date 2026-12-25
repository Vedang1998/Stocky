import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("react-router", () => ({
  Form: ({ children }: { children: unknown }) =>
    createElement("form", null, children as never),
  useFetcher: () => ({ state: "idle", data: undefined, load: () => {} }),
  useNavigation: () => ({ state: "idle" }),
}));

import { AddSupplierProducts } from "./SupplierProducts";

function html(fieldErrors: Record<string, string>): string {
  return renderToStaticMarkup(
    createElement(AddSupplierProducts, {
      supplierId: "s1",
      search: { query: "", results: [], hasMore: false },
      vendors: [],
      fieldErrors,
      importRefusal: null,
    }),
  );
}

describe("the catalog file field on the supplier page", () => {
  it("is tied to the refusal that follows it", () => {
    const out = html({ catalogFile: "The file is larger than 1 MB." });
    const input = /<input[^>]*name="catalogFile"[^>]*>/.exec(out)?.[0] ?? "";
    expect(input).toContain('aria-invalid="true"');
    expect(input).toContain('aria-describedby="catalog-file-error"');
    expect(out).toMatch(
      /<span id="catalog-file-error"><s-text tone="critical">The file is larger than 1 MB\.<\/s-text><\/span>/,
    );
  });

  it("carries no error marks when the file was fine", () => {
    const input =
      /<input[^>]*name="catalogFile"[^>]*>/.exec(html({}))?.[0] ?? "";
    expect(input).not.toContain("aria-invalid");
    expect(input).not.toContain("aria-describedby");
  });
});
