/**
 * Kill switches for unsafe inventory / cost writes (Phase 0).
 *
 * Defaults are OFF unless explicitly enabled for development testing.
 * Release gates in docs/product/06_ROADMAP_AND_RELEASE_GATES.md must pass
 * before enabling outside controlled test shops.
 */

function envFlag(name: string, defaultEnabled = false): boolean {
  const raw = process.env[name];
  if (raw === undefined) return defaultEnabled;
  // Anything that is not clearly "on" is off, also a blank or a typing error.
  return ["1", "true", "yes", "on"].includes(raw.toLowerCase());
}

export const featureFlags = {
  /** Stocktake completion may call inventoryAdjustQuantities */
  stocktakeInventoryWrites: () => envFlag("FEATURE_STOCKTAKE_INVENTORY_WRITES"),
  /** Manual adjustment mutations (future module; gate now) */
  adjustmentWrites: () => envFlag("FEATURE_ADJUSTMENT_WRITES"),
  /** PO receive may call inventoryAdjustQuantities */
  receiptWrites: () => envFlag("FEATURE_RECEIPT_WRITES"),
  /** Sync average/landed cost into Shopify InventoryItem.cost */
  costSync: () => envFlag("FEATURE_COST_SYNC"),
  /** Transfer create/ship/complete mutations against Shopify */
  transferWrites: () => envFlag("FEATURE_TRANSFER_WRITES"),
  /**
   * What was deleted in Shopify may leave ProPo's lists. Writes nothing to
   * Shopify.
   */
  pr5AbsenceTombstone: () => envFlag("FEATURE_PR5_ABSENCE_TOMBSTONE"),
  /** "Cancel plan" in Billing and the save offer, whose credits cost money */
  saveOffer: () => envFlag("FEATURE_SAVE_OFFER"),
} as const;

export type InventoryWriteCapability =
  | "stocktakeInventoryWrites"
  | "adjustmentWrites"
  | "receiptWrites"
  | "costSync"
  | "transferWrites";

const WRITE_SWITCH: Record<InventoryWriteCapability, string> = {
  stocktakeInventoryWrites: "FEATURE_STOCKTAKE_INVENTORY_WRITES",
  adjustmentWrites: "FEATURE_ADJUSTMENT_WRITES",
  receiptWrites: "FEATURE_RECEIPT_WRITES",
  costSync: "FEATURE_COST_SYNC",
  transferWrites: "FEATURE_TRANSFER_WRITES",
};

const WRITE_DESCRIPTION: Record<InventoryWriteCapability, string> = {
  stocktakeInventoryWrites: "Applying stocktake counts to Shopify inventory",
  adjustmentWrites: "Adjusting Shopify inventory",
  receiptWrites: "Adding received stock to Shopify inventory",
  costSync: "Updating product costs in Shopify",
  transferWrites: "Moving Shopify inventory for transfers",
};

/**
 * The thrown message is shown to merchants, so it says what is unavailable
 * and nothing about configuration. The switches are set for the whole app,
 * not per shop, and the message says so: nothing the merchant changes in
 * their store turns one on. The switch name goes to the server log.
 */
export function assertInventoryWriteEnabled(
  capability: InventoryWriteCapability,
): void {
  if (!featureFlags[capability]()) {
    console.warn(
      `Refused an inventory write: ${WRITE_SWITCH[capability]} is not enabled`,
    );
    throw new Error(
      `${WRITE_DESCRIPTION[capability]} is switched off in this app for now.`,
    );
  }
}

export function isInventoryWriteEnabled(
  capability: InventoryWriteCapability,
): boolean {
  return featureFlags[capability]();
}
