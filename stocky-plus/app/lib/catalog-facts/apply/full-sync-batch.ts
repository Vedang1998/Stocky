/**
 * A batch of a full sync, read and written as a whole.
 *
 * One observation takes about 15 small reads and writes, and a store with
 * 50,000 variants at 15 locations has 750,000 stock levels. Here the rows of a
 * batch are locked and read together, the applicator decides on the copies in
 * memory, and `flush` writes what it decided: one INSERT for new facts and at
 * most two UPDATEs for known ones, for each table.
 *
 * A direct read that starts while a batch runs is not seen by it. It was asked
 * for after the sync's fence and is stored after the batch, so it still wins.
 */
import { Prisma } from "@prisma/client";
import type { GenerationInterval } from "./clocks";
import { CanonicalApplyQuantityDomainError } from "./errors";
import type { FactStore } from "./fact-store";
import { abandonExpiredResultlessRows, type ObservationRow } from "./fencing";
import { isCanonicalInt32, validateFirstLiveAttributes } from "./first-live";
import { assertFrozenNumericColumn, frozenNumericTextOrNull } from "./money";
import {
  asBigInt,
  asBigIntOrNull,
  asBool,
  asDate,
  newFactId,
  queryRows,
  throwIfUniqueViolation,
  type CanonicalApplyDb,
} from "./sql";
import {
  identityKey,
  QUANTITY_COLUMN_SPECS,
  type CanonicalFactIdentity,
  type CanonicalGidIdentity,
  type CanonicalLevelIdentity,
  type CanonicalObservation,
  type FullSyncCanonicalObservation,
  type InventoryItemAttributes,
  type InventoryLevelAttributes,
  type LocationAttributes,
  type ProductAttributes,
  type VariantAttributes,
} from "./types";
import { mapSnapshot, type ExistenceWrite } from "./writers";

type ResourceKind = CanonicalFactIdentity["resourceKind"];
type FactRow = Record<string, unknown>;

const ATTRIBUTE_COLUMNS: Record<ResourceKind, readonly string[]> = {
  Product: [
    "title",
    "handle",
    "vendor",
    "productType",
    "tags",
    "status",
    "featuredMediaUrl",
  ],
  ProductVariant: [
    "shopifyProductGid",
    "title",
    "displayName",
    "selectedOptions",
    "sku",
    "barcode",
    "priceAmount",
    "compareAtPriceAmount",
    "currencyCode",
    "position",
  ],
  InventoryItem: [
    "shopifyVariantGid",
    "sku",
    "tracked",
    "requiresShipping",
    "weightValue",
    "weightUnit",
    "unitCostAmount",
    "unitCostCurrencyCode",
    "unitCostAccess",
  ],
  Location: [
    "name",
    "isActive",
    "deactivatedAt",
    "fulfillsOnlineOrders",
    "shipsInventory",
    "isFulfillmentService",
    "hasActiveInventory",
    "address1",
    "city",
    "provinceCode",
    "countryCode",
    "zip",
  ],
  InventoryLevel: ["shopifyInventoryLevelGid", "isActive"],
};

const ATTRIBUTE_CLOCK_COLUMNS = [
  "shopifyUpdatedAt",
  "attributeRequestGen",
  "attributeResponseGen",
  "attributeFreshnessState",
] as const;

const STATE_COLUMNS = [
  "existenceState",
  "existenceKind",
  "existenceObservedAt",
  "existenceRequestGen",
  "existenceResponseGen",
  "existenceDiagnosticState",
  "deletedAt",
  "deletionSource",
  "attributeFreshnessState",
  "lastSeenFullSyncRunId",
  "compatibilityProjectionState",
] as const;

const QUANTITY_COLUMNS = QUANTITY_COLUMN_SPECS.flatMap((spec) => [
  spec.value,
  spec.updatedAt,
  spec.requestGen,
  spec.responseGen,
]);

const identityColumns = (kind: ResourceKind): string[] =>
  kind === "InventoryLevel"
    ? ["inventoryItemGid", "locationGid"]
    : ["shopifyGid"];

const stateColumns = (kind: ResourceKind): string[] => [
  ...STATE_COLUMNS,
  ...(kind === "InventoryLevel" ? QUANTITY_COLUMNS : []),
];

const attributeColumns = (kind: ResourceKind): string[] => [
  ...ATTRIBUTE_COLUMNS[kind],
  ...ATTRIBUTE_CLOCK_COLUMNS,
];

const insertColumns = (kind: ResourceKind): string[] => [
  ...new Set([
    "id",
    "shopId",
    ...identityColumns(kind),
    ...attributeColumns(kind),
    ...stateColumns(kind),
    "shopifyCreatedAt",
    "ingestBatchId",
    "sourceKind",
    "shopifyLegacyResourceId",
  ]),
];

function factTable(kind: ResourceKind): Prisma.Sql {
  switch (kind) {
    case "Product":
      return Prisma.sql`"ShopifyProductFact"`;
    case "ProductVariant":
      return Prisma.sql`"ShopifyVariantFact"`;
    case "InventoryItem":
      return Prisma.sql`"ShopifyInventoryItemFact"`;
    case "Location":
      return Prisma.sql`"ShopifyLocationFact"`;
    case "InventoryLevel":
      return Prisma.sql`"ShopifyInventoryLevelFact"`;
  }
}

/** Names from the constant lists above, never from data. */
const columnList = (names: readonly string[], prefix = ""): Prisma.Sql =>
  Prisma.raw(names.map((name) => `${prefix}"${name}"`).join(", "));

const assignments = (names: readonly string[]): Prisma.Sql =>
  Prisma.raw(names.map((name) => `"${name}" = r."${name}"`).join(", "));

function matchesIdentities(
  kind: ResourceKind,
  identities: readonly CanonicalFactIdentity[],
): Prisma.Sql {
  if (kind === "InventoryLevel") {
    const levels = identities as readonly CanonicalLevelIdentity[];
    return Prisma.sql`("inventoryItemGid", "locationGid") IN (
      SELECT * FROM unnest(
        ${levels.map((level) => level.inventoryItemGid)}::text[],
        ${levels.map((level) => level.locationGid)}::text[]
      )
    )`;
  }
  const gids = (identities as readonly CanonicalGidIdentity[]).map(
    (identity) => identity.shopifyGid,
  );
  return Prisma.sql`"shopifyGid" = ANY(${gids}::text[])`;
}

function identityOfRow(
  shopId: string,
  resourceKind: ResourceKind,
  row: FactRow,
): CanonicalFactIdentity {
  return resourceKind === "InventoryLevel"
    ? {
        shopId,
        resourceKind,
        inventoryItemGid: String(row.inventoryItemGid),
        locationGid: String(row.locationGid),
      }
    : { shopId, resourceKind, shopifyGid: String(row.shopifyGid) };
}

function toRecordset(rows: readonly FactRow[]): string {
  return JSON.stringify(rows, (_key, value: unknown) =>
    typeof value === "bigint" ? value.toString() : value,
  );
}

const pick = (row: FactRow, names: readonly string[]): FactRow =>
  Object.fromEntries(names.map((name) => [name, row[name] ?? null]));

/** The attribute columns as they are stored, with exact money text. */
function attributeValues(
  kind: ResourceKind,
  attributes: NonNullable<CanonicalObservation["attributes"]>,
): FactRow {
  switch (kind) {
    case "Product":
      return { ...(attributes as ProductAttributes) };
    case "ProductVariant": {
      const variant = attributes as VariantAttributes;
      return {
        ...variant,
        priceAmount: assertFrozenNumericColumn(
          variant.priceAmount,
          "priceAmount",
        ),
        compareAtPriceAmount: frozenNumericTextOrNull(
          variant.compareAtPriceAmount,
          "compareAtPriceAmount",
        ),
      };
    }
    case "InventoryItem": {
      const item = attributes as InventoryItemAttributes;
      return {
        ...item,
        weightValue: frozenNumericTextOrNull(item.weightValue, "weightValue"),
        unitCostAmount: frozenNumericTextOrNull(
          item.unitCostAmount,
          "unitCostAmount",
        ),
      };
    }
    case "Location":
      return { ...(attributes as LocationAttributes) };
    case "InventoryLevel": {
      const { shopifyInventoryLevelGid, isActive } =
        attributes as InventoryLevelAttributes;
      return { shopifyInventoryLevelGid, isActive };
    }
  }
}

function existenceValues(existence: ExistenceWrite): FactRow {
  const interval =
    existence.kind === "LIVE_FULL_SYNC_PRESENT" ? null : existence.interval;
  return {
    existenceState: existence.state,
    existenceKind: existence.kind,
    existenceObservedAt: existence.observedAt,
    existenceRequestGen: interval?.requestGen ?? null,
    existenceResponseGen: interval?.responseGen ?? null,
    existenceDiagnosticState: existence.diagnostic,
    deletedAt: existence.state === "ABSENT" ? existence.observedAt : null,
    deletionSource: existence.deletionSource,
  };
}

const attributeClockValues = (
  shopifyUpdatedAt: Date | null,
  interval: GenerationInterval,
  freshness: "ORDERED" | "DEGRADED",
): FactRow => ({
  shopifyUpdatedAt,
  attributeRequestGen: interval.requestGen,
  attributeResponseGen: interval.responseGen,
  attributeFreshnessState: freshness,
});

type BatchFact = {
  row: FactRow;
  isNew: boolean;
  stateChanged: boolean;
  attributesChanged: boolean;
  /** Existence or attributes were applied, so `appliedAt` moves. */
  applied: boolean;
};

type BatchObservationRow = ObservationRow & { expired: boolean };

/** Null when the batch holds anything but full-sync observations of one kind. */
export async function loadFullSyncBatch(
  db: CanonicalApplyDb,
  shopId: string,
  observations: readonly CanonicalObservation[],
): Promise<{ store: FactStore; flush: () => Promise<void> } | null> {
  const kind = observations[0]?.identity.resourceKind;
  if (
    !kind ||
    !observations.every(
      (item): item is FullSyncCanonicalObservation =>
        item.observationKind === "full_sync" &&
        item.identity.resourceKind === kind,
    )
  ) {
    return null;
  }
  const identities = observations.map((item) => item.identity);
  const table = factTable(kind);
  const which = matchesIdentities(kind, identities);

  // Frozen order: the canonical rows are locked before the observation rows.
  // The row locks hold back what works without the advisory locks: the copies
  // for the rest of the app, and what ends expired reads.
  const facts = new Map<string, BatchFact>();
  for (const row of await queryRows(db)`SELECT * FROM ${table}
      WHERE "shopId" = ${shopId} AND ${which}
      ORDER BY id
      FOR UPDATE`) {
    facts.set(identityKey(identityOfRow(shopId, kind, row)), {
      row,
      isNew: false,
      stateChanged: false,
      attributesChanged: false,
      applied: false,
    });
  }
  const inFlight = await loadObservationRows(
    db,
    shopId,
    kind,
    which,
    observations,
  );

  const factOf = (identity: CanonicalFactIdentity): BatchFact => {
    const fact = facts.get(identityKey(identity));
    if (!fact) throw new Error("full_sync_batch_fact_missing");
    return fact;
  };
  const changeState = (identity: CanonicalFactIdentity, values: FactRow) => {
    const fact = factOf(identity);
    Object.assign(fact.row, values);
    fact.stateChanged = true;
    return fact;
  };
  const observationRows = (
    identity: CanonicalFactIdentity,
    matches: (row: BatchObservationRow) => boolean,
  ) => (inFlight.get(identityKey(identity)) ?? []).filter(matches);
  const isResultless = (row: BatchObservationRow) =>
    row.lifecycleState === "ACTIVE" && row.observationResponseGen == null;

  const store: FactStore = {
    async lockAndReadFact(identity) {
      const fact = facts.get(identityKey(identity));
      return fact ? mapSnapshot(fact.row) : null;
    },
    async lockObservationRows() {},
    async loadExpiredActiveResultlessBlockers(identity) {
      return observationRows(
        identity,
        (row) => isResultless(row) && row.expired,
      );
    },
    async loadActiveUnexpiredBlockersForFullSync(identity) {
      return observationRows(
        identity,
        (row) => isResultless(row) && !row.expired,
      );
    },
    async loadCompletedDirectsNotSafelyEarlierThanFence(identity, fence) {
      return observationRows(
        identity,
        (row) =>
          row.lifecycleState === "COMPLETED" &&
          row.observationResponseGen != null &&
          row.observationResponseGen >= fence,
      ).map((row) => ({
        requestGen: row.observationRequestGen,
        responseGen: row.observationResponseGen!,
      }));
    },
    async abandonExpiredResultlessRows(identity, rows) {
      const abandoned = await abandonExpiredResultlessRows(db, shopId, rows);
      for (const row of observationRows(identity, isResultless)) {
        if (abandoned.includes(row.id)) row.lifecycleState = "ABANDONED";
      }
      return abandoned;
    },
    async insertFact(observation, existence, interval, freshness, epochId) {
      const { identity } = observation;
      const firstLive = validateFirstLiveAttributes(observation);
      if (!firstLive.ok) throw firstLive.error;
      const id = newFactId();
      facts.set(identityKey(identity), {
        row: {
          id,
          ...pick({ ...identity }, ["shopId", ...identityColumns(kind)]),
          ...attributeValues(kind, observation.attributes!),
          ...attributeClockValues(
            observation.shopifyUpdatedAt ?? null,
            interval,
            freshness,
          ),
          ...existenceValues(existence),
          shopifyCreatedAt: observation.shopifyCreatedAt ?? null,
          compatibilityProjectionState: "PROJECTION_PENDING",
          lastSeenFullSyncRunId: epochId,
          ingestBatchId: observation.ingestBatchId ?? null,
          sourceKind: observation.sourceKind,
          shopifyLegacyResourceId: observation.shopifyLegacyResourceId ?? null,
        },
        isNew: true,
        stateChanged: false,
        attributesChanged: false,
        applied: true,
      });
      return id;
    },
    async updateExistence(identity, _factId, existence) {
      changeState(identity, existenceValues(existence)).applied = true;
    },
    async updateDiagnostic(identity, _factId, diagnostic) {
      changeState(identity, { existenceDiagnosticState: diagnostic });
    },
    async updateFreshnessAndDiagnostic(
      identity,
      _factId,
      freshness,
      diagnostic,
    ) {
      changeState(identity, {
        attributeFreshnessState: freshness,
        existenceDiagnosticState: diagnostic,
      });
    },
    async updatePresenceMarker(identity, _factId, epochId) {
      changeState(identity, { lastSeenFullSyncRunId: epochId });
    },
    async updateAttributes(
      identity,
      _factId,
      attributes,
      shopifyUpdatedAt,
      interval,
      freshness,
    ) {
      const fact = factOf(identity);
      Object.assign(
        fact.row,
        attributeValues(kind, attributes),
        attributeClockValues(shopifyUpdatedAt, interval, freshness),
      );
      fact.attributesChanged = true;
      fact.applied = true;
    },
    async updateQuantity(
      identity,
      _factId,
      spec,
      quantity,
      updatedAt,
      interval,
    ) {
      if (quantity != null && !isCanonicalInt32(quantity)) {
        throw new CanonicalApplyQuantityDomainError(spec.name, quantity);
      }
      changeState(identity, {
        [spec.value]: quantity,
        [spec.updatedAt]: updatedAt,
        [spec.requestGen]: interval.requestGen,
        [spec.responseGen]: interval.responseGen,
      });
    },
    async markCompatibilityProjectionPending(identity) {
      changeState(identity, {
        compatibilityProjectionState: "PROJECTION_PENDING",
      });
    },
  };

  return {
    store,
    flush: () => writeFacts(db, shopId, kind, [...facts.values()]),
  };
}

/** The observation rows a full-sync decision can depend on, locked. */
async function loadObservationRows(
  db: CanonicalApplyDb,
  shopId: string,
  kind: ResourceKind,
  which: Prisma.Sql,
  observations: readonly FullSyncCanonicalObservation[],
): Promise<Map<string, BatchObservationRow[]>> {
  const earliestFence = observations.reduce(
    (earliest, { fenceGeneration }) =>
      fenceGeneration < earliest ? fenceGeneration : earliest,
    observations[0]!.fenceGeneration,
  );
  const rows = await queryRows(db)`
    SELECT id, "shopifyGid", "inventoryItemGid", "locationGid",
           "lifecycleState", "observationRequestGen", "observationResponseGen",
           "leaseExpiresAt",
           (clock_timestamp() >= "leaseExpiresAt") AS "expired"
    FROM "CatalogObservationInFlight"
    WHERE "shopId" = ${shopId}
      AND "resourceKind" = ${kind}::"CatalogResourceKind"
      AND ${which}
      AND (
        "lifecycleState" = 'ACTIVE'
        OR ("lifecycleState" = 'COMPLETED'
            AND "observationResponseGen" >= ${earliestFence.toString()}::bigint)
      )
    ORDER BY "observationRequestGen" ASC, id ASC
    FOR UPDATE`;
  const byIdentity = new Map<string, BatchObservationRow[]>();
  for (const row of rows) {
    const key = identityKey(identityOfRow(shopId, kind, row));
    const list = byIdentity.get(key) ?? [];
    list.push({
      id: String(row.id),
      lifecycleState: String(row.lifecycleState),
      observationRequestGen: asBigInt(
        row.observationRequestGen,
        "observationRequestGen",
      ),
      observationResponseGen: asBigIntOrNull(
        row.observationResponseGen,
        "observationResponseGen",
      ),
      leaseExpiresAt: asDate(row.leaseExpiresAt) ?? new Date(0),
      expired: asBool(row.expired),
    });
    byIdentity.set(key, list);
  }
  return byIdentity;
}

async function writeFacts(
  db: CanonicalApplyDb,
  shopId: string,
  kind: ResourceKind,
  facts: readonly BatchFact[],
): Promise<void> {
  const table = factTable(kind);
  const added = facts.filter((fact) => fact.isNew);
  if (added.length > 0) {
    const columns = insertColumns(kind);
    const records = toRecordset(added.map((fact) => pick(fact.row, columns)));
    try {
      await queryRows(db)`
        INSERT INTO ${table} (
          ${columnList(columns)},
          "appliedAt", "lastRefreshedAt", "createdAt", "updatedAt"
        )
        SELECT ${columnList(columns, "r.")},
          clock_timestamp(), clock_timestamp(), clock_timestamp(), clock_timestamp()
        FROM jsonb_populate_recordset(NULL::${table}, ${records}::jsonb) AS r`;
    } catch (error) {
      throwIfUniqueViolation(error);
    }
  }

  const known = facts.filter((fact) => !fact.isNew);
  const state = known.filter((fact) => fact.stateChanged);
  if (state.length > 0) {
    const columns = stateColumns(kind);
    const records = toRecordset(
      state.map((fact) => ({
        ...pick(fact.row, ["id", ...columns]),
        // Only says whether it moves; the time comes from the database.
        appliedAt: fact.applied ? new Date() : null,
      })),
    );
    await queryRows(db)`
      UPDATE ${table} AS f
      SET ${assignments(columns)},
          "appliedAt" = CASE WHEN r."appliedAt" IS NULL
            THEN f."appliedAt" ELSE clock_timestamp() END,
          "updatedAt" = clock_timestamp()
      FROM jsonb_populate_recordset(NULL::${table}, ${records}::jsonb) AS r
      WHERE f."shopId" = ${shopId} AND f.id = r.id`;
  }
  const attributes = known.filter((fact) => fact.attributesChanged);
  if (attributes.length > 0) {
    const columns = attributeColumns(kind);
    const records = toRecordset(
      attributes.map((fact) => pick(fact.row, ["id", ...columns])),
    );
    await queryRows(db)`
      UPDATE ${table} AS f
      SET ${assignments(columns)},
          "appliedAt" = clock_timestamp(),
          "lastRefreshedAt" = clock_timestamp(),
          "updatedAt" = clock_timestamp()
      FROM jsonb_populate_recordset(NULL::${table}, ${records}::jsonb) AS r
      WHERE f."shopId" = ${shopId} AND f.id = r.id`;
  }
}
