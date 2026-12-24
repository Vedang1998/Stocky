import type { SupplierProductInput } from "../../services/purchasing/suppliers.server";
import type { WireDecimals } from "../decimal-wire.server";
import type { StoredFields } from "../shown-values";

/** What the "Edit product" form of a supplier edits. */
export function supplierTermFields(
  product: WireDecimals<Omit<SupplierProductInput, "variantGid">>,
): StoredFields {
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
