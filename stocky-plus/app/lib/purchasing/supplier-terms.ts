import type { StoredFields } from "../shown-values";

/** What the "Edit product" form of a supplier edits, by field name. */
export function supplierTermFields(product: {
  vendorSku: string | null;
  supplierCost: string | null;
  moq: number;
  packSize: number;
  orderUnit: string | null;
  leadTimeDaysOverride: number | null;
  isPreferred: boolean;
}): StoredFields {
  return {
    vendorSku: product.vendorSku,
    supplierCost: product.supplierCost,
    moq: product.moq,
    packSize: product.packSize,
    orderUnit: product.orderUnit,
    leadTimeDaysOverride: product.leadTimeDaysOverride,
    isPreferred: product.isPreferred,
  };
}
