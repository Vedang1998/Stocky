export {
  CANONICAL_HEALTH_DECISION,
  CANONICAL_PROJECTION_STATE_WRITE,
  COMPATIBILITY_PROJECTION_DEFAULT_BATCH_SIZE,
  COMPATIBILITY_PROJECTION_MAX_BATCH_SIZE,
  LEGACY_VARIANT_TITLE_SEPARATOR,
  LEGACY_WEIGHT_DECIMAL_PLACES,
} from "./constants";
export { normalizeRebuildCursor } from "./cursor";
export {
  classifyProjectionFailure,
  CompatibilityProjectionError,
  RETRYABLE_PRISMA_ERROR_CODES,
} from "./errors";
export { createTenantDbLegacyWriter } from "./legacy-writer";
export { projectInventoryLevelPage, projectVariantPage } from "./page";
export type { ProjectedPage } from "./page";
export {
  mapLegacyVariantTitle,
  mapLegacyWeight,
  mapVariantToLegacyCache,
  requireKnownInventoryLevel,
  selectLiveInventoryItem,
} from "./mapping";
export {
  coerceCanonicalInventoryItem,
  coerceCanonicalVariant,
  projectCompatibilityFromCanonicalFacts,
} from "./project";
export type {
  CompatibilityProjectionIdentity,
  CompatibilityProjectionRequest,
  CompatibilityProjectionResult,
  CompatibilityProjectionStatus,
  LegacyCompatibilityWriter,
  PoisonHaltDisposition,
  ShopRebuildCursor,
  VariantProjectionPlan,
} from "./types";
