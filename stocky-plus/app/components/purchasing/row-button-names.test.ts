/** A button that stands in every row of a table says which row it is for. */
import { createElement } from "react";
import { describe, expect, it } from "vitest";
import type {
  SupplierProductView,
  SupplierView,
} from "../../services/purchasing/supplier-view.server";
import type { PurchaseOrderView } from "../../services/purchasing/purchase-order-view.server";
import { renderRoute } from "../../test-utils/render-route";
import { AddProducts } from "./AddProducts";
import {
  AddSupplierProducts,
  editLinkId,
  SupplierProductEditor,
  SupplierProducts,
} from "./SupplierProducts";

const product: SupplierProductView = {
  id: "mapping-1",
  variantGid: "gid://shopify/ProductVariant/1",
  name: "Candle - Red",
  sku: "C-RED",
  barcode: null,
  missing: false,
  vendorSku: null,
  moq: 1,
  packSize: 1,
  supplierCost: "2.50",
  leadTimeDaysOverride: null,
  orderUnit: null,
  isPreferred: false,
  priceTiers: [{ id: "tier-1", minQty: 10, maxQty: null, unitCost: "2.00" }],
};
const supplier = {
  id: "supplier-1",
  currency: "USD",
  products: [product],
  productCount: 1,
  productPage: 1,
  hasNextProductPage: false,
} as unknown as SupplierView;
const found = { ...product, linked: false, onOrder: true };

describe("buttons in rows", () => {
  it("names the product on a supplier's Edit link, which can be found again after Done", async () => {
    const html = await renderRoute(
      () =>
        createElement(SupplierProducts, {
          supplier,
          editable: true,
          editProductId: null,
        }),
      {},
    );
    expect(html).toContain(`id="${editLinkId("mapping-1")}"`);
    expect(html).toContain('accessibilityLabel="Edit Candle - Red"');
  });

  it("names the quantities on Remove of a price", async () => {
    const html = await renderRoute(
      () =>
        createElement(SupplierProductEditor, {
          supplier,
          product,
          fieldErrors: {},
          tierErrors: {},
        }),
      {},
    );
    expect(html).toContain(
      'accessibilityLabel="Remove the price for 10 or more"',
    );
  });

  it("names the product on Add, for a supplier and for an order", async () => {
    const search = { query: "candle", results: [found], hasMore: false };
    const forSupplier = await renderRoute(
      () =>
        createElement(AddSupplierProducts, {
          supplierId: "supplier-1",
          search,
          vendors: [],
          fieldErrors: {},
          importRefusal: null,
        }),
      {},
    );
    expect(forSupplier).toContain('accessibilityLabel="Add Candle - Red"');

    const forOrder = await renderRoute(
      () =>
        createElement(AddProducts, {
          order: { version: 1, currency: "USD" } as PurchaseOrderView,
          search,
        }),
      {},
    );
    expect(forOrder).toContain('accessibilityLabel="Add more Candle - Red"');
  });
});
