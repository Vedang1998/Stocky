/**
 * The Labels page opened for a transfer (`/app/labels?transfer=<id>`): what
 * its loader asks the transfer for, what it queues, and what the page says
 * and links to. Which labels a transfer asks for is covered in
 * transfer-labels.test.ts.
 */
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { LoaderFunctionArgs } from "react-router";
import type { LabelProduct } from "./labels/label-products.server";
import type { TransferLabelSource } from "./transfers/transfer-labels";

const ID = "clxtransfer0001abc123";
const variant = (n: number) => `gid://shopify/ProductVariant/${n}`;

const { products, transferLabels, stocktakeLabels, context, page } = vi.hoisted(
  () => ({
    products: { listLabelLocations: vi.fn(), loadLabelProducts: vi.fn() },
    transferLabels: { readTransferLabelRun: vi.fn() },
    stocktakeLabels: { readStocktakeLabelRun: vi.fn() },
    context: { db: { tenant: "shop-a" } },
    page: { loaderData: {} as unknown },
  }),
);

vi.mock("./labels/label-products.server", () => products);
vi.mock("./transfers/transfer-labels.server", () => transferLabels);
vi.mock("./stocktakes/stocktake-labels.server", () => stocktakeLabels);
vi.mock("../tenant/require-admin-tenant.server", () => ({
  requireAdminTenant: vi.fn(async () => ({ db: context.db })),
}));
vi.mock("react-router", async () => {
  const actual =
    await vi.importActual<typeof import("react-router")>("react-router");
  return {
    ...actual,
    useLoaderData: () => page.loaderData,
    useFetcher: () => ({ data: undefined, state: "idle", load: vi.fn() }),
    Form: (props: { children?: ReactNode }) =>
      createElement("form", null, props.children),
  };
});

import * as labelsRoute from "../routes/app.labels";

const get = (path: string): LoaderFunctionArgs =>
  ({
    request: new Request(`https://app.example${path}`),
    params: {},
    context: {},
  }) as LoaderFunctionArgs;

const product = (n: number, displayName: string): LabelProduct => ({
  variantGid: variant(n),
  displayName,
  productTitle: displayName,
  variantTitle: null,
  sku: `SKU-${n}`,
  barcode: null,
  price: "$12.00",
  compareAtPrice: null,
  vendor: null,
});

const SOURCE: TransferLabelSource = {
  transferId: ID,
  draft: false,
  first: 1,
  last: 2,
  total: 2,
  next: null,
  capped: 0,
};

function render(loaderData: Record<string, unknown>) {
  page.loaderData = {
    locations: [],
    initial: [],
    missing: 0,
    problem: null,
    source: null,
    ...loaderData,
  };
  return renderToStaticMarkup(createElement(labelsRoute.default));
}

beforeEach(() => {
  vi.clearAllMocks();
  products.listLabelLocations.mockResolvedValue([]);
  products.loadLabelProducts.mockResolvedValue({ products: [], missing: [] });
});

describe("Labels page opened for a transfer", () => {
  it("queues the transfer's items with one label per unit, and remembers which transfer they are from", async () => {
    transferLabels.readTransferLabelRun.mockResolvedValue({
      ok: true,
      source: SOURCE,
      items: [
        { variantId: variant(1), count: 6 },
        { variantId: variant(2), count: 4 },
      ],
    });
    products.loadLabelProducts.mockResolvedValue({
      products: [product(1, "Red wine"), product(2, "White wine")],
      missing: [],
    });

    const data = await labelsRoute.loader(
      get(`/app/labels?transfer=${ID}&from=200`),
    );

    expect(transferLabels.readTransferLabelRun).toHaveBeenCalledWith(
      context.db,
      ID,
      "200",
    );
    expect(products.loadLabelProducts).toHaveBeenCalledWith(context.db, [
      variant(1),
      variant(2),
    ]);
    expect(data).toMatchObject({
      initial: [
        { product: { variantGid: variant(1) }, count: 6 },
        { product: { variantGid: variant(2) }, count: 4 },
      ],
      missing: 0,
      problem: null,
      source: SOURCE,
    });
    expect(stocktakeLabels.readStocktakeLabelRun).not.toHaveBeenCalled();
  });

  it("counts the items that are no longer in the catalog instead of queueing labels for them", async () => {
    transferLabels.readTransferLabelRun.mockResolvedValue({
      ok: true,
      source: SOURCE,
      items: [
        { variantId: variant(1), count: 6 },
        { variantId: variant(2), count: 4 },
      ],
    });
    products.loadLabelProducts.mockResolvedValue({
      products: [product(1, "Red wine")],
      missing: [variant(2)],
    });

    expect(
      await labelsRoute.loader(get(`/app/labels?transfer=${ID}`)),
    ).toMatchObject({
      initial: [{ product: { variantGid: variant(1) }, count: 6 }],
      missing: 1,
    });
  });

  it("queues nothing and says why when the transfer cannot be used", async () => {
    transferLabels.readTransferLabelRun.mockResolvedValue({
      ok: false,
      message: "No transfer of this shop has those items.",
    });

    const data = await labelsRoute.loader(get("/app/labels?transfer=nope"));

    expect(data).toMatchObject({
      initial: [],
      source: null,
      problem: "No transfer of this shop has those items.",
    });
    expect(products.loadLabelProducts).not.toHaveBeenCalled();
    expect(render(data)).toContain(
      "No transfer of this shop has those items. Add the products below instead.",
    );
  });

  it("asks no transfer when the link names its items itself, or names no transfer", async () => {
    products.loadLabelProducts.mockResolvedValue({
      products: [product(1, "Red wine")],
      missing: [],
    });

    expect(
      await labelsRoute.loader(
        get(
          `/app/labels?items=${encodeURIComponent(variant(1))}:3&transfer=${ID}`,
        ),
      ),
    ).toMatchObject({
      initial: [{ product: { variantGid: variant(1) }, count: 3 }],
      source: null,
    });
    expect(await labelsRoute.loader(get("/app/labels"))).toMatchObject({
      initial: [],
      source: null,
      problem: null,
    });
    expect(transferLabels.readTransferLabelRun).not.toHaveBeenCalled();
  });

  it("says above the queue what was counted, and links back to the transfer", () => {
    const html = render({
      initial: [{ product: product(1, "Red wine"), count: 6 }],
      source: SOURCE,
    });

    expect(html).toContain('heading="Labels for a transfer"');
    expect(html).toContain(
      "One label is queued for every unit this transfer has shipped. Change any number before printing.",
    );
    expect(html).toContain(
      `<s-link href="/app/transfers/${ID}">Back to the transfer</s-link>`,
    );
    expect(html).not.toContain("Next ");
    expect(html).toContain("Labels to print (6)");
    expect(html).toContain("Red wine");
  });

  it("offers the next print run of a transfer with more items than one run holds", () => {
    const html = render({
      initial: [{ product: product(1, "Red wine"), count: 6 }],
      source: { ...SOURCE, last: 200, total: 340, next: 200 },
    });

    expect(html).toContain("This print run holds items 1 to 200 of 340.");
    expect(html).toContain(
      `<s-link href="/app/labels?transfer=${ID}&amp;from=200">Next 140 items</s-link>`,
    );
  });

  it("shows no transfer banner on the page opened on its own, and names transfers as a way to fill it", () => {
    const html = render({});

    expect(html).not.toContain("Labels for a transfer");
    expect(html).toContain(
      "open this page from a receipt, a transfer or a count to fill it in for you.",
    );
  });

  // Shopify's components take checked="false" as ticked.
  it("ticks only the fields that are on the label in the page the server sends", () => {
    const html = render({});

    const ticked = [...html.matchAll(/<s-checkbox([^>]*)>/g)]
      .filter(([, attributes]) => /\bchecked\b/.test(attributes))
      .map(([, attributes]) => attributes.match(/label="([^"]*)"/)![1]);
    expect(ticked).toEqual(["Product name", "Variant", "Barcode", "Price"]);
  });
});
