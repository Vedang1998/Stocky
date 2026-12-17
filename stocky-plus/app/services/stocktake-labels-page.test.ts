/**
 * The Labels page opened for a count (`/app/labels?stocktake=<id>`): what
 * its loader asks the count for, what it queues, and what the page says and
 * links to. Which labels a count asks for is covered in
 * stocktake-labels.test.ts.
 */
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { LoaderFunctionArgs } from "react-router";
import type { LabelProduct } from "./labels/label-products.server";
import type { StocktakeLabelSource } from "./stocktakes/stocktake-labels";

const ID = "clxstocktake0001abc12";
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

const SOURCE: StocktakeLabelSource = {
  stocktakeId: ID,
  open: false,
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
    countSource: null,
    ...loaderData,
  };
  return renderToStaticMarkup(createElement(labelsRoute.default));
}

beforeEach(() => {
  vi.clearAllMocks();
  products.listLabelLocations.mockResolvedValue([]);
  products.loadLabelProducts.mockResolvedValue({ products: [], missing: [] });
});

describe("Labels page opened for a count", () => {
  it("queues the items counted with one label per unit, and remembers which count they are from", async () => {
    stocktakeLabels.readStocktakeLabelRun.mockResolvedValue({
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
      get(`/app/labels?stocktake=${ID}&from=200`),
    );

    expect(stocktakeLabels.readStocktakeLabelRun).toHaveBeenCalledWith(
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
      source: null,
      countSource: SOURCE,
    });
    expect(transferLabels.readTransferLabelRun).not.toHaveBeenCalled();
  });

  it("counts the items that are no longer in the catalog instead of queueing labels for them", async () => {
    stocktakeLabels.readStocktakeLabelRun.mockResolvedValue({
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

    const data = await labelsRoute.loader(get(`/app/labels?stocktake=${ID}`));

    expect(data).toMatchObject({
      initial: [{ product: { variantGid: variant(1) }, count: 6 }],
      missing: 1,
    });
    expect(render(data)).toContain("One product from the link is");
  });

  it("queues nothing and says why when the count cannot be used", async () => {
    stocktakeLabels.readStocktakeLabelRun.mockResolvedValue({
      ok: false,
      message: "No count of this shop has those items.",
    });

    const data = await labelsRoute.loader(get("/app/labels?stocktake=nope"));

    expect(data).toMatchObject({
      initial: [],
      countSource: null,
      problem: "No count of this shop has those items.",
    });
    expect(products.loadLabelProducts).not.toHaveBeenCalled();
    const html = render(data);
    expect(html).toContain(
      "No count of this shop has those items. Add the products below instead.",
    );
    expect(html).not.toContain("Labels for a count");
  });

  it("asks no count when the link names its items itself or a transfer, or names no count", async () => {
    products.loadLabelProducts.mockResolvedValue({
      products: [product(1, "Red wine")],
      missing: [],
    });
    transferLabels.readTransferLabelRun.mockResolvedValue({
      ok: false,
      message: "No transfer of this shop has those items.",
    });

    expect(
      await labelsRoute.loader(
        get(
          `/app/labels?items=${encodeURIComponent(variant(1))}:3&stocktake=${ID}`,
        ),
      ),
    ).toMatchObject({
      initial: [{ product: { variantGid: variant(1) }, count: 3 }],
      countSource: null,
    });
    expect(
      await labelsRoute.loader(get(`/app/labels?transfer=x&stocktake=${ID}`)),
    ).toMatchObject({ source: null, countSource: null });
    expect(await labelsRoute.loader(get("/app/labels"))).toMatchObject({
      initial: [],
      countSource: null,
      problem: null,
    });
    expect(stocktakeLabels.readStocktakeLabelRun).not.toHaveBeenCalled();
  });

  it("says above the queue what was counted, and links back to the count", () => {
    const html = render({
      initial: [{ product: product(1, "Red wine"), count: 6 }],
      countSource: SOURCE,
    });

    expect(html).toContain('heading="Labels for a count"');
    expect(html).toContain(
      "One label is queued for every unit counted on this count. Change any number before printing.",
    );
    expect(html).toContain(
      `<s-link href="/app/stocktakes/${ID}">Back to the count</s-link>`,
    );
    expect(html).not.toContain("Next ");
    expect(html).not.toContain("Labels for a transfer");
    expect(html).toContain("Labels to print (6)");
    expect(html).toContain("Red wine");
  });

  it("says the labels are for what is counted so far on a count that is still open", () => {
    const html = render({ countSource: { ...SOURCE, open: true } });

    expect(html).toContain(
      "One label is queued for every unit counted on this count so far.",
    );
  });

  it("offers the next print run of a count with more counted items than one run holds", () => {
    const html = render({
      initial: [{ product: product(1, "Red wine"), count: 6 }],
      countSource: { ...SOURCE, last: 200, total: 340, next: 200 },
    });

    expect(html).toContain("This print run holds items 1 to 200 of 340.");
    expect(html).toContain(
      `<s-link href="/app/labels?stocktake=${ID}&amp;from=200">Next 140 items</s-link>`,
    );
  });

  it("shows no count banner on the page opened on its own, and names counts as a way to fill it", () => {
    const html = render({});

    expect(html).not.toContain("Labels for a count");
    expect(html).toContain(
      "open this page from a receipt, a transfer or a count to fill it in for you.",
    );
  });
});
