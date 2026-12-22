/**
 * Phase 1 PR 2 — approved merchant-owned and bootstrap model inventories.
 * Do not silently expand these lists.
 */

/** Pre-PR6-A inventories. PR6-A tests must derive 20+4 / 6+5 / 26+9. */
export const PRE_PR6_A_DIRECT_MERCHANT_MODEL_COUNT = 20;
export const PRE_PR6_A_CHILD_MERCHANT_MODEL_COUNT = 6;

export const PR6_A_DIRECT_MERCHANT_MODELS = [
  "ShopifyOrderFact",
  "ShopifyOrderLineFact",
  "ShopifyOrderRefundFact",
  "OrderFactObservationInFlight",
] as const;

export const PR6_A_CHILD_MERCHANT_MODELS = [
  "ShopifyOrderRefundLineFact",
  "ShopifyOrderAdjustmentFact",
  "ShopifyOrderAgreementFact",
  "ShopifyOrderAgreementSaleFact",
  "ShopifyOrderRefundTransactionFact",
] as const;

/**
 * Inventory-control operation ledger (app-initiated Shopify inventory writes).
 * Both tables are shopId-only direct models; lines carry a composite FK to
 * their operation.
 */
export const INVENTORY_OPERATION_DIRECT_MERCHANT_MODELS = [
  "InventoryOperation",
  "InventoryOperationLine",
] as const;

/** Purchasing ledger tables (suppliers / purchase orders lane). */
export const PURCHASING_DIRECT_MERCHANT_MODELS = [
  "PurchasingEvent",
  "PurchaseOrderCharge",
  "PurchaseOrderReceipt",
  "PurchaseOrderReceiptLine",
] as const;

/** Replenishment planning inputs (Stocky Parity worksheet). */
export const REPLENISHMENT_DIRECT_MERCHANT_MODELS = [
  "ReplenishmentSettings",
  "ReplenishmentVariantRule",
  "ReplenishmentLevelChange",
  "ReplenishmentWorksheet",
  "ReplenishmentWorksheetLine",
] as const;

/** Daily stock history: one capture per shop-local day and its stock levels. */
export const STOCK_HISTORY_DIRECT_MERCHANT_MODELS = [
  "DailyStockSnapshot",
  "DailyStockLevel",
] as const;

/** Count history: every recount asked for, done or taken back. */
export const STOCKTAKE_HISTORY_DIRECT_MERCHANT_MODELS = [
  "StocktakeRecountEvent",
] as const;

/** Adjustment reason library: the reasons a shop adds to the built-in list. */
export const ADJUSTMENT_REASON_DIRECT_MERCHANT_MODELS = [
  "AdjustmentReason",
] as const;

/** Average unit cost (Q-005): each variant's current average and its history. */
export const AVERAGE_COST_DIRECT_MERCHANT_MODELS = [
  "VariantAverageCost",
  "AverageCostEvent",
] as const;

export const DIRECT_MERCHANT_MODELS = [
  "Supplier",
  "PurchaseOrder",
  "ShopifyVariantCache",
  "InventorySnapshot",
  "VariantAbcClass",
  "ForecastOverride",
  "SalesDailyAggregate",
  "ShopSettings",
  "TransferOrder",
  "Stocktake",
  "BomComponent",
  "LowStockAlert",
  "SyncApplicationReceipt",
  "ShopifyProductFact",
  "ShopifyProductCollectionMembership",
  "ShopifyVariantFact",
  "ShopifyInventoryItemFact",
  "ShopifyLocationFact",
  "ShopifyInventoryLevelFact",
  "CatalogObservationInFlight",
  ...PR6_A_DIRECT_MERCHANT_MODELS,
  ...INVENTORY_OPERATION_DIRECT_MERCHANT_MODELS,
  ...PURCHASING_DIRECT_MERCHANT_MODELS,
  ...REPLENISHMENT_DIRECT_MERCHANT_MODELS,
  ...STOCK_HISTORY_DIRECT_MERCHANT_MODELS,
  ...STOCKTAKE_HISTORY_DIRECT_MERCHANT_MODELS,
  ...ADJUSTMENT_REASON_DIRECT_MERCHANT_MODELS,
  ...AVERAGE_COST_DIRECT_MERCHANT_MODELS,
] as const;

export const CHILD_MERCHANT_MODELS = [
  "SupplierSkuMapping",
  "VolumePriceTier",
  "LeadTimeSnapshot",
  "POLineItem",
  "TransferLineItem",
  "StocktakeLineItem",
  ...PR6_A_CHILD_MERCHANT_MODELS,
] as const;

export const MERCHANT_OWNED_MODELS = [
  ...DIRECT_MERCHANT_MODELS,
  ...CHILD_MERCHANT_MODELS,
] as const;

export type DirectMerchantModel = (typeof DIRECT_MERCHANT_MODELS)[number];
export type ChildMerchantModel = (typeof CHILD_MERCHANT_MODELS)[number];
export type MerchantOwnedModel = (typeof MERCHANT_OWNED_MODELS)[number];

export const BOOTSTRAP_MODELS = ["Session", "Shop"] as const;
export type BootstrapModel = (typeof BOOTSTRAP_MODELS)[number];

export const PRIVILEGED_MAINTENANCE_MODELS = [
  "TenantBackfillRun",
  "TenantBackfillCheckpoint",
  "TenantOwnershipIssue",
  "TenantOwnershipIssueDetection",
] as const;

/** Prisma client delegate property names for merchant models. */
export const MERCHANT_DELEGATE_NAMES = {
  Supplier: "supplier",
  PurchaseOrder: "purchaseOrder",
  ShopifyVariantCache: "shopifyVariantCache",
  InventorySnapshot: "inventorySnapshot",
  VariantAbcClass: "variantAbcClass",
  ForecastOverride: "forecastOverride",
  SalesDailyAggregate: "salesDailyAggregate",
  ShopSettings: "shopSettings",
  TransferOrder: "transferOrder",
  Stocktake: "stocktake",
  BomComponent: "bomComponent",
  LowStockAlert: "lowStockAlert",
  SyncApplicationReceipt: "syncApplicationReceipt",
  ShopifyProductFact: "shopifyProductFact",
  ShopifyProductCollectionMembership: "shopifyProductCollectionMembership",
  ShopifyVariantFact: "shopifyVariantFact",
  ShopifyInventoryItemFact: "shopifyInventoryItemFact",
  ShopifyLocationFact: "shopifyLocationFact",
  ShopifyInventoryLevelFact: "shopifyInventoryLevelFact",
  CatalogObservationInFlight: "catalogObservationInFlight",
  ShopifyOrderFact: "shopifyOrderFact",
  ShopifyOrderLineFact: "shopifyOrderLineFact",
  ShopifyOrderRefundFact: "shopifyOrderRefundFact",
  OrderFactObservationInFlight: "orderFactObservationInFlight",
  InventoryOperation: "inventoryOperation",
  InventoryOperationLine: "inventoryOperationLine",
  ReplenishmentSettings: "replenishmentSettings",
  ReplenishmentVariantRule: "replenishmentVariantRule",
  ReplenishmentLevelChange: "replenishmentLevelChange",
  ReplenishmentWorksheet: "replenishmentWorksheet",
  ReplenishmentWorksheetLine: "replenishmentWorksheetLine",
  DailyStockSnapshot: "dailyStockSnapshot",
  DailyStockLevel: "dailyStockLevel",
  StocktakeRecountEvent: "stocktakeRecountEvent",
  AdjustmentReason: "adjustmentReason",
  SupplierSkuMapping: "supplierSkuMapping",
  ShopifyOrderRefundLineFact: "shopifyOrderRefundLineFact",
  ShopifyOrderAdjustmentFact: "shopifyOrderAdjustmentFact",
  ShopifyOrderAgreementFact: "shopifyOrderAgreementFact",
  ShopifyOrderAgreementSaleFact: "shopifyOrderAgreementSaleFact",
  ShopifyOrderRefundTransactionFact: "shopifyOrderRefundTransactionFact",
  VolumePriceTier: "volumePriceTier",
  LeadTimeSnapshot: "leadTimeSnapshot",
  POLineItem: "pOLineItem",
  TransferLineItem: "transferLineItem",
  StocktakeLineItem: "stocktakeLineItem",
  PurchasingEvent: "purchasingEvent",
  PurchaseOrderCharge: "purchaseOrderCharge",
  PurchaseOrderReceipt: "purchaseOrderReceipt",
  PurchaseOrderReceiptLine: "purchaseOrderReceiptLine",
  VariantAverageCost: "variantAverageCost",
  AverageCostEvent: "averageCostEvent",
} as const satisfies Record<MerchantOwnedModel, string>;

export const DIRECT_MODEL_SET = new Set<string>(DIRECT_MERCHANT_MODELS);
export const CHILD_MODEL_SET = new Set<string>(CHILD_MERCHANT_MODELS);
export const MERCHANT_MODEL_SET = new Set<string>(MERCHANT_OWNED_MODELS);

/** Child/cross-domain parent foreign keys that must be same-tenant before PR 3. */
export const PARENT_OWNERSHIP_RULES: Record<
  string,
  { parentModel: MerchantOwnedModel; foreignKey: string }
> = {
  SupplierSkuMapping: { parentModel: "Supplier", foreignKey: "supplierId" },
  VolumePriceTier: { parentModel: "Supplier", foreignKey: "supplierId" },
  LeadTimeSnapshot: { parentModel: "Supplier", foreignKey: "supplierId" },
  POLineItem: { parentModel: "PurchaseOrder", foreignKey: "purchaseOrderId" },
  TransferLineItem: {
    parentModel: "TransferOrder",
    foreignKey: "transferOrderId",
  },
  StocktakeLineItem: { parentModel: "Stocktake", foreignKey: "stocktakeId" },
  PurchaseOrder: { parentModel: "Supplier", foreignKey: "supplierId" },
  PurchaseOrderCharge: {
    parentModel: "PurchaseOrder",
    foreignKey: "purchaseOrderId",
  },
  PurchaseOrderReceipt: {
    parentModel: "PurchaseOrder",
    foreignKey: "purchaseOrderId",
  },
  PurchaseOrderReceiptLine: {
    parentModel: "PurchaseOrderReceipt",
    foreignKey: "receiptId",
  },
};
