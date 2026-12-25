import type { WorksheetSelection } from "./settings";

/**
 * Why a worksheet has no products. With no filter chosen, none of the shop's
 * products are in ProPo: either the first sync has not brought them yet or
 * the store has none, and the merchant can tell which from Home. With a
 * filter, the filter matched nothing.
 */
export function noProductsMessage(selection: WorksheetSelection): string {
  const filtered =
    selection.vendor !== null ||
    selection.productType !== null ||
    selection.supplierId !== null;
  return filtered
    ? "No products match this selection."
    : "ProPo has no products to plan yet. If your store has products, wait for the first sync to finish (see Home); if it has none, add active products in Shopify. Then run the forecast again.";
}
