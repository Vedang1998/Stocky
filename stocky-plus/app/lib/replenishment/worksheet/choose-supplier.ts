/**
 * Choosing a supplier for one saved worksheet row whose variant has several
 * suppliers and no preferred one. The choice can be changed again.
 *
 * The row is rebuilt with `buildWorksheetLine` from its own stored figures,
 * the worksheet's saved run settings and the chosen supplier's terms as they
 * were saved with the row, so the result is the row the worksheet would have
 * made had that supplier been preferred. Only the figures a supplier can
 * change are taken from the rebuild.
 */
import { ZERO } from "../../analytics/money";
import type { LocalDate } from "../local-date";
import type { WorksheetSummary } from "./generate.server";
import { buildWorksheetLine, type WorksheetLineRecord } from "./line";
import type { WorksheetSettings } from "./settings";
import type { SupplierTerms } from "./sources";
import type { WorksheetLine } from "./store.server";

export type ChooseSupplierRefusal =
  | "ALREADY_ORDERED"
  | "HAS_SUPPLIER"
  | "SUPPLIER_NOT_ON_ROW"
  | "SUPPLIER_ARCHIVED"
  | "SAVED_BEFORE_CHOICE"
  | "ROW_CHANGED";

export const CHOOSE_SUPPLIER_REFUSALS: Record<ChooseSupplierRefusal, string> = {
  ALREADY_ORDERED:
    "This row is already on a purchase order. Change the supplier on the purchase order instead.",
  HAS_SUPPLIER:
    "This row's supplier was set when the worksheet was made. To order it from another one, change the preferred supplier and make a new worksheet.",
  SUPPLIER_NOT_ON_ROW:
    "That supplier was not set up for this product when the worksheet was made. Refresh the page and choose again.",
  SUPPLIER_ARCHIVED:
    "That supplier is archived. Restore it, or choose another supplier for this row.",
  SAVED_BEFORE_CHOICE:
    "This worksheet was made before a supplier could be chosen on a row. Make a new worksheet to choose one here.",
  ROW_CHANGED:
    "This row changed while you were choosing, for example its quantity was edited. Check it and choose again.",
};

/**
 * Whether the row's supplier can be chosen on the worksheet: several
 * suppliers saved with it and none preferred. "SAVED_BEFORE_CHOICE" for such
 * a row on a worksheet made before their lead-time sources were saved.
 */
export function supplierChoice(
  line: Pick<WorksheetLine, "detail" | "purchaseOrderId" | "supplierId">,
): "AVAILABLE" | "SAVED_BEFORE_CHOICE" | "NONE" {
  const { suppliers, beforeChoice } = line.detail;
  if (line.purchaseOrderId || suppliers.length < 2) return "NONE";
  if (suppliers.some((terms) => terms.isPreferred)) return "NONE";
  // A supplier set by the run itself (for example a worksheet made for one
  // supplier) is kept; only a supplier chosen here can change.
  if (line.supplierId && !beforeChoice) return "NONE";
  return suppliers.every((terms) => "leadTimeSource" in terms) ? "AVAILABLE" : "SAVED_BEFORE_CHOICE";
}

/** The row's figures that depend on its supplier, as stored. */
export type SupplierDependentFields = Pick<
  WorksheetLineRecord,
  | "supplierId"
  | "supplierName"
  | "supplierCostAmount"
  | "supplierCostCurrencyCode"
  | "vendorSku"
  | "minimumOrderQuantity"
  | "packSize"
  | "stockStatus"
  | "daysOfStock"
  | "depletionDate"
  | "leadTimeDays"
  | "leadTimeSource"
  | "reorderPoint"
  | "reorderPointSource"
  | "forecastDemand"
  | "parityQuantity"
  | "suggestedQuantity"
  | "orderQuantity"
  | "warningCodes"
  | "detail"
>;

export type ChooseSupplierResult =
  | { ok: true; fields: SupplierDependentFields }
  | { ok: false; reason: ChooseSupplierRefusal };

/**
 * The row rebuilt with `supplierId`, or why it cannot be. `settings` and
 * `summary` are the worksheet's own; the caller refuses a worksheet whose
 * settings or summary cannot be read.
 */
export function rowWithChosenSupplier(
  worksheet: { asOfLocalDate: string; settings: WorksheetSettings; summary: WorksheetSummary },
  line: WorksheetLine,
  supplierId: string,
): ChooseSupplierResult {
  if (line.purchaseOrderId) return { ok: false, reason: "ALREADY_ORDERED" };
  const choice = supplierChoice(line);
  if (choice === "SAVED_BEFORE_CHOICE") return { ok: false, reason: "SAVED_BEFORE_CHOICE" };
  // A row with a supplier from the run (preferred, the only one, or the
  // worksheet's own supplier) keeps it; a supplier chosen here can change.
  if (choice === "NONE") return { ok: false, reason: "HAS_SUPPLIER" };
  const before = line.detail.beforeChoice;
  const saved = line.detail.suppliers.find((terms) => terms.supplierId === supplierId);
  if (!saved) return { ok: false, reason: "SUPPLIER_NOT_ON_ROW" };

  const supplier: SupplierTerms = {
    supplierId: saved.supplierId,
    supplierName: saved.supplierName,
    currency: saved.currency,
    vendorSku: saved.vendorSku,
    moq: saved.moq,
    packSize: saved.packSize,
    supplierCost: saved.supplierCost,
    isPreferred: saved.isPreferred,
    leadTimeDays: saved.leadTimeDays,
    leadTimeSource: saved.leadTimeSource ?? null,
  };
  // Before any supplier, the row's lead time came from the variant's own
  // setting or the store default (or neither), so both are recoverable.
  const unchosen = before ?? {
    leadTimeDays: line.leadTimeDays,
    leadTimeSource: line.leadTimeSource,
  };
  const ruleLeadTime =
    unchosen.leadTimeSource === "VARIANT_RULE" ? unchosen.leadTimeDays : null;
  const shopLeadTime =
    unchosen.leadTimeSource === "SHOP_DEFAULT" ? unchosen.leadTimeDays : null;
  const { levels } = line.detail;

  const rebuilt = buildWorksheetLine(
    {
      params: worksheet.settings.params,
      salesWindow: worksheet.summary.salesWindow,
      coverage: worksheet.summary.coverage,
      asOf: worksheet.asOfLocalDate as LocalDate,
      incomingSource: worksheet.settings.incomingSource,
      rounding: worksheet.settings.rounding,
      shopLeadTimeDays: shopLeadTime,
    },
    {
      variant: {
        variantGid: line.variantGid,
        productGid: line.productGid,
        productTitle: line.productTitle,
        variantTitle: line.variantTitle,
        sku: line.sku,
        barcode: line.barcode,
        vendor: line.vendor,
        productType: line.productType,
        priceAmount: null,
        priceCurrencyCode: null,
        unitCost: null,
        unitCostCurrencyCode: null,
        tracked: line.tracked,
      },
      imageUrl: line.imageUrl,
      stock: {
        available: line.availableQuantity,
        onHand: line.onHandQuantity,
        committed: line.committedQuantity,
        incoming: line.incomingQuantity,
      },
      // The stored incoming figure is already the one the run's source gave;
      // offering it to every source gives the same figure back.
      appIncoming: line.incomingQuantity,
      sales:
        line.netUnits == null
          ? null
          : { netUnits: line.netUnits, distinctOrders: line.distinctOrders ?? 0, revenue: ZERO },
      abcClass: line.abcClass,
      rule: {
        minimumQuantity: levels.minimumQuantity,
        shelfLimitQuantity: levels.shelfLimitQuantity,
        safetyStockQuantity: levels.safetyStockQuantity,
        reorderPointQuantity: levels.reorderPointQuantity,
        leadTimeDays: ruleLeadTime,
        leadTimeFromShopScope: false,
      },
      supplier,
      suppliers: line.detail.suppliers.map((terms) => ({
        ...terms,
        leadTimeSource: terms.leadTimeSource ?? null,
      })),
    },
  );

  return {
    ok: true,
    fields: {
      supplierId: rebuilt.supplierId,
      supplierName: rebuilt.supplierName,
      supplierCostAmount: rebuilt.supplierCostAmount,
      supplierCostCurrencyCode: rebuilt.supplierCostCurrencyCode,
      vendorSku: rebuilt.vendorSku,
      minimumOrderQuantity: rebuilt.minimumOrderQuantity,
      packSize: rebuilt.packSize,
      stockStatus: rebuilt.stockStatus,
      daysOfStock: rebuilt.daysOfStock,
      depletionDate: rebuilt.depletionDate,
      leadTimeDays: rebuilt.leadTimeDays,
      leadTimeSource: rebuilt.leadTimeSource,
      reorderPoint: rebuilt.reorderPoint,
      reorderPointSource: rebuilt.reorderPointSource,
      forecastDemand: rebuilt.forecastDemand,
      parityQuantity: rebuilt.parityQuantity,
      suggestedQuantity: rebuilt.suggestedQuantity,
      // A quantity the merchant typed stays; otherwise the new suggestion.
      orderQuantity: line.finalQuantity ?? rebuilt.suggestedQuantity ?? 0,
      warningCodes: rebuilt.warningCodes,
      detail: { ...rebuilt.detail, beforeChoice: unchosen },
    },
  };
}
