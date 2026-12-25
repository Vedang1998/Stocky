import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { buildSetupGuide } from "../lib/setup-guide";

vi.mock("react-router", () => ({
  Form: (props: { children?: unknown }) =>
    createElement("form", null, props.children as never),
}));

import { SetupGuide } from "./SetupGuide";

const guide = buildSetupGuide({
  catalogSynced: false,
  locationNames: [],
  supplierCount: 0,
  orderPlaced: false,
  draftOrderId: null,
} as unknown as Parameters<typeof buildSetupGuide>[0]);

function html(props: { inProgress?: boolean; emptyStore?: boolean }): string {
  return renderToStaticMarkup(
    createElement(SetupGuide, {
      guide,
      syncing: false,
      locked: false,
      ...props,
    }),
  );
}

describe("the setup guide on Home", () => {
  it("offers a catalog sync before one has run", () => {
    const markup = html({});
    expect(markup).toContain("Sync catalog");
    expect(markup).not.toMatch(/<s-button type="submit"[^>]*disabled/);
  });

  it("does not offer a second sync while one is running, like the sync card", () => {
    const markup = html({ inProgress: true });
    expect(markup).toMatch(
      /<s-button type="submit"[^>]*disabled[^>]*>Sync in progress/,
    );
  });

  it("tells a store without products to add them in Shopify, with no sync button", () => {
    const markup = html({ emptyStore: true });
    expect(markup).toContain("Your store has no products yet.");
    expect(markup).toContain('href="shopify://admin/products/new"');
    expect(markup).not.toContain('value="syncCatalog"');
  });

  it("keeps each step's mark beside its title with a two-column grid", () => {
    expect(html({})).toContain('<s-grid gridTemplateColumns="auto 1fr"');
  });
});
