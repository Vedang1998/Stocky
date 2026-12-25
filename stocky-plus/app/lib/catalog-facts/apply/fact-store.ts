import type { GenerationInterval } from "./clocks";
import {
  abandonExpiredResultlessRows,
  loadActiveUnexpiredBlockersForFullSync,
  loadCompletedDirectsNotSafelyEarlierThanFence,
  loadExpiredActiveResultlessBlockers,
  lockObservationRows,
  type ObservationRow,
} from "./fencing";
import type { CanonicalApplyDb } from "./sql";
import type {
  CanonicalFactIdentity,
  CanonicalObservation,
  InventoryItemAttributes,
  InventoryLevelAttributes,
  LocationAttributes,
  ProductAttributes,
  QUANTITY_COLUMN_SPECS,
  VariantAttributes,
} from "./types";
import {
  insertFact,
  lockAndReadFact,
  markCompatibilityProjectionPending,
  updateDiagnostic,
  updateExistence,
  updateFreshnessAndDiagnostic,
  updateInventoryItemAttributes,
  updateInventoryLevelAttributes,
  updateLocationAttributes,
  updatePresenceMarker,
  updateProductAttributes,
  updateQuantity,
  updateVariantAttributes,
  type ExistenceWrite,
  type FactSnapshot,
} from "./writers";

type Freshness = "ORDERED" | "DEGRADED";

/**
 * What the applicator reads and writes while it decides on one observation.
 * The rows are locked from the first read to the end of the transaction.
 */
export type FactStore = {
  lockAndReadFact(
    identity: CanonicalFactIdentity,
  ): Promise<FactSnapshot | null>;
  lockObservationRows(identity: CanonicalFactIdentity): Promise<unknown>;
  loadExpiredActiveResultlessBlockers(
    identity: CanonicalFactIdentity,
    options: { currentToken?: string | null; maxRequestGen?: bigint | null },
  ): Promise<ObservationRow[]>;
  loadActiveUnexpiredBlockersForFullSync(
    identity: CanonicalFactIdentity,
  ): Promise<ObservationRow[]>;
  loadCompletedDirectsNotSafelyEarlierThanFence(
    identity: CanonicalFactIdentity,
    fenceGeneration: bigint,
  ): Promise<GenerationInterval[]>;
  abandonExpiredResultlessRows(
    identity: CanonicalFactIdentity,
    rows: ObservationRow[],
  ): Promise<string[]>;
  insertFact(
    observation: CanonicalObservation,
    existence: ExistenceWrite,
    attributeInterval: GenerationInterval,
    freshness: Freshness,
    presenceEpochId: string | null,
  ): Promise<string>;
  updateExistence(
    identity: CanonicalFactIdentity,
    factId: string,
    existence: ExistenceWrite,
  ): Promise<void>;
  updateDiagnostic(
    identity: CanonicalFactIdentity,
    factId: string,
    diagnostic: string | null,
  ): Promise<void>;
  updateFreshnessAndDiagnostic(
    identity: CanonicalFactIdentity,
    factId: string,
    freshness: Freshness,
    diagnostic: string | null,
  ): Promise<void>;
  updatePresenceMarker(
    identity: CanonicalFactIdentity,
    factId: string,
    epochId: string,
  ): Promise<void>;
  updateAttributes(
    identity: CanonicalFactIdentity,
    factId: string,
    attributes: NonNullable<CanonicalObservation["attributes"]>,
    shopifyUpdatedAt: Date | null,
    interval: GenerationInterval,
    freshness: Freshness,
  ): Promise<void>;
  updateQuantity(
    identity: CanonicalFactIdentity,
    factId: string,
    spec: (typeof QUANTITY_COLUMN_SPECS)[number],
    quantity: number | null,
    updatedAt: Date | null,
    interval: GenerationInterval,
  ): Promise<void>;
  markCompatibilityProjectionPending(
    identity: CanonicalFactIdentity,
    factId: string,
  ): Promise<void>;
};

/** Each read and each write is a statement of its own. */
export function createRowFactStore(db: CanonicalApplyDb): FactStore {
  return {
    lockAndReadFact: (identity) => lockAndReadFact(db, identity),
    lockObservationRows: (identity) =>
      lockObservationRows(db, identity.shopId, identity),
    loadExpiredActiveResultlessBlockers: (identity, options) =>
      loadExpiredActiveResultlessBlockers(
        db,
        identity.shopId,
        identity,
        options,
      ),
    loadActiveUnexpiredBlockersForFullSync: (identity) =>
      loadActiveUnexpiredBlockersForFullSync(db, identity.shopId, identity),
    loadCompletedDirectsNotSafelyEarlierThanFence: (identity, fence) =>
      loadCompletedDirectsNotSafelyEarlierThanFence(
        db,
        identity.shopId,
        identity,
        fence,
      ),
    abandonExpiredResultlessRows: (identity, rows) =>
      abandonExpiredResultlessRows(db, identity.shopId, rows),
    insertFact: (...args) => insertFact(db, ...args),
    updateExistence: (...args) => updateExistence(db, ...args),
    updateDiagnostic: (...args) => updateDiagnostic(db, ...args),
    updateFreshnessAndDiagnostic: (...args) =>
      updateFreshnessAndDiagnostic(db, ...args),
    updatePresenceMarker: (...args) => updatePresenceMarker(db, ...args),
    updateAttributes(identity, factId, attributes, ...clock) {
      const { shopId } = identity;
      switch (identity.resourceKind) {
        case "Product":
          return updateProductAttributes(
            db,
            shopId,
            factId,
            attributes as ProductAttributes,
            ...clock,
          );
        case "ProductVariant":
          return updateVariantAttributes(
            db,
            shopId,
            factId,
            attributes as VariantAttributes,
            ...clock,
          );
        case "InventoryItem":
          return updateInventoryItemAttributes(
            db,
            shopId,
            factId,
            attributes as InventoryItemAttributes,
            ...clock,
          );
        case "Location":
          return updateLocationAttributes(
            db,
            shopId,
            factId,
            attributes as LocationAttributes,
            ...clock,
          );
        case "InventoryLevel":
          return updateInventoryLevelAttributes(
            db,
            shopId,
            factId,
            attributes as InventoryLevelAttributes,
            ...clock,
          );
      }
    },
    updateQuantity: (identity, ...args) =>
      updateQuantity(db, identity.shopId, ...args),
    markCompatibilityProjectionPending: (...args) =>
      markCompatibilityProjectionPending(db, ...args),
  };
}
