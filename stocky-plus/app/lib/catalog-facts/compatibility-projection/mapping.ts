import { Prisma } from "@prisma/client";
import {
  LEGACY_VARIANT_TITLE_SEPARATOR,
  LEGACY_WEIGHT_DECIMAL_PLACES,
  LEGACY_WEIGHT_MAX_ABS,
} from "./constants";
import { CompatibilityProjectionError } from "./errors";
import type {
  CanonicalInventoryItemRead,
  CanonicalInventoryLevelRead,
  CanonicalProductRead,
  CanonicalVariantRead,
  LegacyVariantCacheFields,
  VariantProjectionPlan,
} from "./types";

export function mapLegacyVariantTitle(
  variantTitle: string,
  product: CanonicalProductRead | null,
): string {
  if (product?.existenceState === "LIVE" && product.title.length > 0) {
    return `${product.title}${LEGACY_VARIANT_TITLE_SEPARATOR}${variantTitle}`;
  }
  return variantTitle;
}

/**
 * Resolve the single LIVE InventoryItem for a ProductVariant.
 *
 * 0 LIVE items: return null (existing zero-live-item behavior).
 * 1 LIVE item: return it.
 * >1 LIVE items: fail closed. The frozen schema permits this graph; F2C must
 * not pick a lexicographic GID or produce a Shopify write target from it.
 */
export function selectLiveInventoryItem(
  items: CanonicalInventoryItemRead[],
  variantGid: string,
): CanonicalInventoryItemRead | null {
  const live = items.filter((item) => item.existenceState === "LIVE");
  if (live.length === 0) return null;
  if (live.length > 1) {
    throw new CompatibilityProjectionError(
      "canonical_multiple_live_inventory_items",
      `Canonical ProductVariant ${variantGid} has ${live.length} LIVE InventoryItems; F2C will not select either GID`,
      {
        retryable: false,
        identity: { kind: "ProductVariant", shopifyGid: variantGid },
      },
    );
  }
  return live[0] ?? null;
}

export function mapLegacyWeight(
  value: Prisma.Decimal | null,
  identity?: { kind: "ProductVariant"; shopifyGid: string },
): Prisma.Decimal | null {
  if (value == null) return null;
  const quantized = new Prisma.Decimal(value).toDecimalPlaces(
    LEGACY_WEIGHT_DECIMAL_PLACES,
    Prisma.Decimal.ROUND_HALF_UP,
  );
  if (quantized.abs().gte(LEGACY_WEIGHT_MAX_ABS)) {
    throw new CompatibilityProjectionError(
      "legacy_weight_overflow",
      `Canonical weight ${value.toString()} exceeds ShopifyVariantCache DECIMAL(10, 4)`,
      { retryable: false, identity },
    );
  }
  return quantized;
}

/**
 * LIVE variants require a LIVE product relation for title/image.
 *
 * Approved PR5 brief §10.3 product-delete can tombstone Product before linked
 * variants complete refetch/absence. That parent-ABSENT / variant-LIVE graph
 * is a retryable canonical lag, not permanent poison: fail closed, preserve
 * the existing cache row, do not fabricate title/image, and do not emit
 * poisonHalt / quarantine-resume authority. If the inconsistency persists,
 * later worker bounded retry + DEGRADED health owns liveness.
 */
function requireLiveProduct(
  variant: CanonicalVariantRead,
): CanonicalProductRead {
  if (variant.product == null || variant.product.existenceState !== "LIVE") {
    throw new CompatibilityProjectionError(
      "canonical_product_not_live",
      `Canonical ProductVariant ${variant.shopifyGid} cannot project title/image because its Product relation is missing or not LIVE; F2C will not overwrite a legacy cache row with degraded values`,
      {
        retryable: true,
        identity: { kind: "ProductVariant", shopifyGid: variant.shopifyGid },
      },
    );
  }
  return variant.product;
}

export function mapVariantToLegacyCache(
  variant: CanonicalVariantRead,
): VariantProjectionPlan {
  if (variant.existenceState !== "LIVE") {
    return { action: "tombstone", shopifyVariantId: variant.shopifyGid };
  }

  const liveItem = selectLiveInventoryItem(
    variant.inventoryItems,
    variant.shopifyGid,
  );
  const product = requireLiveProduct(variant);

  const fields: LegacyVariantCacheFields = {
    shopifyVariantId: variant.shopifyGid,
    shopifyProductId: variant.shopifyProductGid,
    title: mapLegacyVariantTitle(variant.title, product),
    sku: variant.sku,
    barcode: variant.barcode,
    imageUrl: product.featuredMediaUrl ?? null,
    inventoryItemId: liveItem?.shopifyGid ?? null,
    weight: mapLegacyWeight(liveItem?.weightValue ?? null, {
      kind: "ProductVariant",
      shopifyGid: variant.shopifyGid,
    }),
    weightUnit: liveItem?.weightUnit ?? null,
  };

  return { action: "upsert", fields };
}

function inventoryLevelIdentity(level: CanonicalInventoryLevelRead) {
  return {
    kind: "InventoryLevel" as const,
    inventoryItemGid: level.inventoryItemGid,
    locationGid: level.locationGid,
  };
}

function failUnknownLiveInventory(
  level: CanonicalInventoryLevelRead,
  code: string,
  message: string,
): never {
  throw new CompatibilityProjectionError(code, message, {
    retryable: true,
    identity: inventoryLevelIdentity(level),
  });
}

function hasExplicitNonLiveEvidence(
  level: CanonicalInventoryLevelRead,
): boolean {
  return (
    level.existenceState === "ABSENT" ||
    level.inventoryItem?.existenceState === "ABSENT" ||
    level.location?.existenceState === "ABSENT" ||
    level.variantExistenceState === "ABSENT"
  );
}

function requireKnownVariantGid(level: CanonicalInventoryLevelRead): void {
  if (!level.inventoryItem?.shopifyVariantGid) {
    throw new CompatibilityProjectionError(
      "canonical_variant_link_missing",
      "Canonical InventoryItem has no known shopifyVariantGid; F2C cannot invent a variant relationship from SKU, barcode, title, or legacy cache",
      {
        retryable: true,
        identity: inventoryLevelIdentity(level),
      },
    );
  }
}

/**
 * Throws when a LIVE stock level cannot be relied on yet: its variant, its
 * location or its available quantity is unknown. Unknown is not zero.
 *
 * Nothing is copied for a level. Screens and reports read the canonical row;
 * this only decides whether the sync status may call it up to date.
 */
export function requireKnownInventoryLevel(
  level: CanonicalInventoryLevelRead,
): void {
  requireKnownVariantGid(level);
  if (hasExplicitNonLiveEvidence(level)) return;

  if (level.location?.existenceState !== "LIVE") {
    failUnknownLiveInventory(
      level,
      "canonical_location_state_missing",
      "Canonical InventoryLevel is LIVE but Location existence is unknown rather than explicitly ABSENT",
    );
  }
  if (level.variantExistenceState !== "LIVE") {
    failUnknownLiveInventory(
      level,
      "canonical_variant_state_missing",
      "Canonical InventoryLevel is LIVE but ProductVariant existence is unknown rather than explicitly ABSENT",
    );
  }
  if (!Number.isInteger(level.availableQuantity)) {
    failUnknownLiveInventory(
      level,
      "canonical_available_quantity_missing",
      "Canonical InventoryLevel is LIVE but availableQuantity is unknown; null is not Shopify zero",
    );
  }
}
