import type { TenantAuthority } from "../../../tenant/authority.server";
import { createTenantDb } from "../../../tenant/tenant-db.server";
import {
  applyWithApplicationReceipt,
  verifyApplicationReceiptAfterRollback,
} from "../../../sync/application-receipt.server";
import {
  APPLICATION_ALREADY_APPLIED,
  APPLICATION_DIGEST_CONFLICT,
  APPLICATION_OUTCOME_UNCERTAIN,
} from "../../../sync/execution-strategy.server";
import { SyncControlPlaneError } from "../../../sync/errors";
import { getControlPlanePrisma } from "../../../sync/control-plane-db.server";
import { digestCanonicalJson } from "../../../sync/digest.server";
import {
  acquireCanonicalIdentityAdvisoryLock,
  applyCanonicalFacts,
  deriveCanonicalLockKey,
  orderCanonicalLockKeysForAcquisition,
  type CanonicalApplyDb,
} from "../../../lib/catalog-facts";
import {
  PRODUCT_VARIANTS_PER_READ,
  readInventoryItem,
  readInventoryLevelByPair,
  readLocation,
  readMayReadCatalog,
  readProduct,
  readProductVariant,
  readProductVariants,
  readShopCurrencyCode,
  type CatalogAdminReadClient,
  type InventoryItemRead,
  type InventoryLevelRead,
  type LocationRead,
  type ProductRead,
  type ProductVariantRead,
} from "../../../lib/catalog-facts/admin-read";
import type {
  CanonicalApplyObservationResult,
  CanonicalFactIdentity,
  DirectCanonicalObservation,
} from "../../../lib/catalog-facts/apply/types";
import {
  abandonDirectObservation,
  allocateDirectResponseGenerations,
  beginDirectObservations,
  type DirectObservationHandle,
} from "../../../lib/catalog-facts/ingest/direct-observation";
import {
  canonicalIdentityKeyForReceipt,
  mapDirectInventoryItem,
  mapDirectInventoryLevel,
  mapDirectLocation,
  mapDirectProduct,
  mapDirectVariant,
} from "../../../lib/catalog-facts/ingest/direct-mappers";
import { listProductVariantGids } from "../../../lib/catalog-facts/ingest/product-variant-ids";
import { featureFlags } from "../../../lib/feature-flags.server";
import { projectAppliedCanonicalFacts } from "./projection";
import { writeCanonicalFactDiagnostic } from "./fact-diagnostics";
import {
  WAITS_FOR_NEXT_SYNC,
  clearNominations,
  nominateResources,
  type PresenceAuthorityDomain,
} from "./absence";
import { reconcileCatalogDiagnostics } from "./diagnostic-reconciler";

export const CATALOG_FACT_ATOMIC_WEBHOOK_TOPICS = [
  "products/create",
  "products/update",
  "products/delete",
  "inventory_items/create",
  "inventory_items/update",
  "inventory_items/delete",
  "inventory_levels/connect",
  "inventory_levels/update",
  "inventory_levels/disconnect",
  "locations/create",
  "locations/update",
  "locations/delete",
  "locations/activate",
  "locations/deactivate",
] as const;

export type CatalogFactAtomicWebhookTopic =
  (typeof CATALOG_FACT_ATOMIC_WEBHOOK_TOPICS)[number];

export function isCatalogFactAtomicWebhookTopic(
  topic: string,
): topic is CatalogFactAtomicWebhookTopic {
  return (CATALOG_FACT_ATOMIC_WEBHOOK_TOPICS as readonly string[]).includes(
    topic,
  );
}

type RefetchDependencies = {
  readProduct: typeof readProduct;
  readVariant: typeof readProductVariant;
  readVariants: typeof readProductVariants;
  readInventoryItem: typeof readInventoryItem;
  readInventoryLevel: typeof readInventoryLevelByPair;
  readLocation: typeof readLocation;
  readCurrency: typeof readShopCurrencyCode;
  readMayReadCatalog: typeof readMayReadCatalog;
};

const DEFAULT_READS: RefetchDependencies = {
  readProduct,
  readVariant: readProductVariant,
  readVariants: readProductVariants,
  readInventoryItem,
  readInventoryLevel: readInventoryLevelByPair,
  readLocation,
  readCurrency: readShopCurrencyCode,
  readMayReadCatalog,
};

function gidFromPayload(
  payload: Record<string, unknown>,
  kind: "Product" | "ProductVariant" | "InventoryItem" | "Location",
): string {
  const supplied = payload.admin_graphql_api_id;
  if (
    typeof supplied === "string" &&
    supplied.startsWith(`gid://shopify/${kind}/`)
  ) {
    return supplied;
  }
  const id =
    kind === "InventoryItem"
      ? (payload.inventory_item_id ?? payload.id)
      : kind === "Location"
        ? (payload.location_id ?? payload.id)
        : payload.id;
  if (!(
    (typeof id === "string" && /^[0-9]+$/.test(id)) ||
    (typeof id === "number" && Number.isSafeInteger(id) && id >= 0)
  )) {
    throw new Error(`catalog_webhook_${kind}_identity_missing`);
  }
  return `gid://shopify/${kind}/${String(id)}`;
}

function inventoryLevelIdentity(
  shopId: string,
  payload: Record<string, unknown>,
): CanonicalFactIdentity {
  return {
    shopId,
    resourceKind: "InventoryLevel",
    inventoryItemGid: gidFromPayload(payload, "InventoryItem"),
    locationGid: gidFromPayload(payload, "Location"),
  };
}

export function resolveCatalogWebhookIdentity(
  shopId: string,
  topic: CatalogFactAtomicWebhookTopic,
  payload: Record<string, unknown>,
): CanonicalFactIdentity {
  if (topic.startsWith("products/")) {
    return {
      shopId,
      resourceKind: "Product",
      shopifyGid: gidFromPayload(payload, "Product"),
    };
  }
  if (topic.startsWith("inventory_items/")) {
    return {
      shopId,
      resourceKind: "InventoryItem",
      shopifyGid: gidFromPayload(payload, "InventoryItem"),
    };
  }
  if (topic.startsWith("inventory_levels/")) {
    return inventoryLevelIdentity(shopId, payload);
  }
  return {
    shopId,
    resourceKind: "Location",
    shopifyGid: gidFromPayload(payload, "Location"),
  };
}

type CatalogResourceRead =
  | ProductRead
  | ProductVariantRead
  | InventoryItemRead
  | InventoryLevelRead
  | LocationRead
  | null;

/** `unconfirmed`: Shopify did not return it, and nothing else says it is gone. */
type MappedRead = DirectCanonicalObservation | { unconfirmed: true };

type RefetchReaderInput = Pick<
  CatalogFactWebhookRefetchInput,
  | "authority"
  | "admin"
  | "durableJobId"
  | "attemptId"
  | "correlationId"
  | "leaseDurationMs"
  | "reads"
> & {
  /** The webhook that asked for the read, null when a sync did. */
  topic: CatalogFactAtomicWebhookTopic | null;
  signalReceivedAt: Date | null;
  signalDeliveryId: string | null;
};

/**
 * Reads resources from Shopify for one job. A read is recorded before
 * its request goes out, so that the applicator can tell which of two reads of
 * the same resource is the newer one. `begun` collects every read that was
 * mapped, for the caller to give back when the job fails.
 */
export function createRefetchReader(
  input: RefetchReaderInput,
  begun: DirectCanonicalObservation[],
) {
  const reads = { ...DEFAULT_READS, ...input.reads };
  let currency: Promise<string | null> | undefined;

  const readValue = (
    identity: CanonicalFactIdentity,
  ): Promise<CatalogResourceRead> => {
    switch (identity.resourceKind) {
      case "Product":
        return reads.readProduct(input.admin, identity.shopifyGid);
      case "ProductVariant":
        return reads.readVariant(input.admin, identity.shopifyGid);
      case "InventoryItem":
        return reads.readInventoryItem(input.admin, identity.shopifyGid, {
          includeUnitCost: true,
        });
      case "Location":
        return reads.readLocation(input.admin, identity.shopifyGid);
      case "InventoryLevel":
        return reads.readInventoryLevel(input.admin, {
          inventoryItemGid: identity.inventoryItemGid,
          locationGid: identity.locationGid,
        });
    }
  };

  const map = async (
    handle: DirectObservationHandle,
    responseGeneration: bigint,
    value: CatalogResourceRead,
  ): Promise<DirectCanonicalObservation> => {
    const mapperBase = {
      handle,
      responseGeneration,
      observedAt: new Date(),
      sourceKind:
        input.topic === null
          ? ("RECONCILE" as const)
          : input.topic === "inventory_levels/disconnect"
            ? ("DISCONNECT_WEBHOOK" as const)
            : input.topic.endsWith("/delete")
              ? ("DELETE_WEBHOOK" as const)
              : ("INCREMENTAL_REFETCH" as const),
      durableJobId: input.durableJobId,
      signalReceivedAt: input.signalReceivedAt,
      signalTopic: input.topic,
      signalDeliveryId: input.signalDeliveryId,
    };
    switch (handle.identity.resourceKind) {
      case "Product":
        return mapDirectProduct({
          ...mapperBase,
          value: value as ProductRead | null,
        });
      case "ProductVariant": {
        currency ??= reads.readCurrency(input.admin);
        const currencyCode = await currency;
        if (!currencyCode) {
          throw new Error("shop_currency_missing");
        }
        return mapDirectVariant({
          ...mapperBase,
          value: value as ProductVariantRead | null,
          currencyCode,
        });
      }
      case "InventoryItem":
        return mapDirectInventoryItem({
          ...mapperBase,
          value: value as InventoryItemRead | null,
          unitCostAccess: "QUERY_ERROR_ISOLATED",
        });
      case "Location":
        return mapDirectLocation({
          ...mapperBase,
          value: value as LocationRead | null,
        });
      case "InventoryLevel":
        return mapDirectInventoryLevel({
          ...mapperBase,
          value: value as InventoryLevelRead | null,
        });
    }
  };

  const readTogether = async (
    identities: readonly CanonicalFactIdentity[],
    fetchValues: () => Promise<CatalogResourceRead[]>,
    reportedGone: boolean,
  ): Promise<MappedRead[]> => {
    const open = new Set(
      await beginDirectObservations(
        input.authority,
        identities.map((identity) => ({
          identity,
          leaseDurationMs: input.leaseDurationMs,
          durableJobId: input.durableJobId,
          jobAttemptId: input.attemptId,
          correlationId: input.correlationId,
        })),
      ),
    );
    try {
      const handles = [...open];
      const values = await fetchValues();
      const generations = await allocateDirectResponseGenerations(
        input.authority,
        handles.length,
      );
      const mayRemove =
        reportedGone &&
        values.some((value) => value == null) &&
        featureFlags.pr5AbsenceTombstone() &&
        (await reads.readMayReadCatalog(input.admin));
      const mapped: MappedRead[] = [];
      for (const [index, handle] of handles.entries()) {
        const value = values[index] ?? null;
        if (value == null && !mayRemove) {
          // Server-side destructive gate immediately before an ABSENT
          // observation could reach the canonical applicator.
          open.delete(handle);
          await abandonDirectObservation(input.authority, handle);
          // What a sync has in question already stays with that sync.
          await nominateResources(
            createTenantDb(input.authority),
            [handle.identity],
            { existenceState: "LIVE", absenceNominationState: "NONE" },
            WAITS_FOR_NEXT_SYNC,
          );
          mapped.push({ unconfirmed: true });
          continue;
        }
        const observation = await map(handle, generations[index]!, value);
        open.delete(handle);
        begun.push(observation);
        mapped.push(observation);
      }
      return mapped;
    } catch (error) {
      for (const handle of open) {
        // One that cannot be given back now ends with its lease.
        await abandonDirectObservation(input.authority, handle).catch(
          () => undefined,
        );
      }
      throw error;
    }
  };

  // A read that finds nothing is only taken for a deletion when something else
  // reported the resource gone as well. Otherwise one wrong or early answer
  // could remove a live product.
  return {
    async read(
      identity: CanonicalFactIdentity,
      { reportedGone = false } = {},
    ): Promise<MappedRead> {
      const [mapped] = await readTogether(
        [identity],
        async () => [await readValue(identity)],
        reportedGone,
      );
      return mapped!;
    },
    /** What Shopify says about the variants, in pages of one request each. */
    async *readVariantPages(
      gids: readonly string[],
      { reportedGone = false } = {},
    ): AsyncGenerator<DirectCanonicalObservation[]> {
      for (
        let start = 0;
        start < gids.length;
        start += PRODUCT_VARIANTS_PER_READ
      ) {
        const page = gids.slice(start, start + PRODUCT_VARIANTS_PER_READ);
        const mapped = await readTogether(
          page.map((shopifyGid) => ({
            shopId: input.authority.shopId,
            resourceKind: "ProductVariant" as const,
            shopifyGid,
          })),
          () => reads.readVariants(input.admin, page),
          reportedGone,
        );
        yield mapped.flatMap((item) => ("unconfirmed" in item ? [] : [item]));
      }
    },
  };
}

export function catalogRefetchApplicationDigest(input: {
  applyingDurableJobId: string;
  topic: string;
  shopId: string;
  resolvedIdentities: readonly CanonicalFactIdentity[];
}): string {
  return digestCanonicalJson({
    schema: "catalog-facts-refetch-application-v1",
    applyingDurableJobId: input.applyingDurableJobId,
    topic: input.topic,
    shopId: input.shopId,
    resolvedIdentities: [
      ...new Set(input.resolvedIdentities.map(canonicalIdentityKeyForReceipt)),
    ].sort(),
  });
}

function healthDomainForIdentity(
  identity: CanonicalFactIdentity,
): PresenceAuthorityDomain {
  return identity.resourceKind === "Location"
    ? "locations"
    : identity.resourceKind === "InventoryLevel"
      ? "inventory_levels"
      : "catalog";
}

const RESOURCE_KIND_APPLY_ORDER = [
  "Product",
  "ProductVariant",
  "InventoryItem",
  "Location",
  "InventoryLevel",
] as const;

/** How long a begun read keeps later reads of the same resource from applying. */
export const CATALOG_REFETCH_LEASE_MS = 60_000;

/**
 * Delay before a failed catalog webhook job runs again. The first retry is
 * quick because the usual cause is another job for the same new product still
 * running. Later retries wait out the lease of a read that a crashed job left
 * behind.
 */
export function catalogRefetchRetryDelayMs(attemptNumber: number): number {
  return attemptNumber <= 1 ? 5_000 : CATALOG_REFETCH_LEASE_MS + 15_000;
}

/**
 * What Shopify returned was not stored: an older read of the same resource is
 * still in flight, a live resource got no fact because another read finished
 * while this one was running or the response was incomplete, a deletion ran
 * into such a read, or the read took longer than its lease. Nothing is recorded as applied, so the job runs again with
 * a fresh read.
 */
export class CatalogFactNotStoredError extends Error {
  readonly code = "catalog_fact_not_stored";

  constructor(
    identity: CanonicalFactIdentity,
    readonly outcome: CanonicalApplyObservationResult["outcome"],
    readonly diagnostic: string | null,
  ) {
    super(
      `No canonical fact stored for ${canonicalIdentityKeyForReceipt(identity)}: ${outcome}${diagnostic ? ` (${diagnostic})` : ""}`,
    );
    this.name = "CatalogFactNotStoredError";
  }
}

type TenantDb = ReturnType<typeof createTenantDb>;

function parentIdentities(
  observation: DirectCanonicalObservation,
): CanonicalFactIdentity[] {
  const { identity } = observation;
  if (identity.resourceKind === "InventoryLevel") {
    return [
      {
        shopId: identity.shopId,
        resourceKind: "InventoryItem",
        shopifyGid: identity.inventoryItemGid,
      },
      {
        shopId: identity.shopId,
        resourceKind: "Location",
        shopifyGid: identity.locationGid,
      },
    ];
  }
  const attributes = (observation.attributes ?? {}) as Record<string, unknown>;
  const parentGid =
    identity.resourceKind === "InventoryItem"
      ? attributes.shopifyVariantGid
      : identity.resourceKind === "ProductVariant"
        ? attributes.shopifyProductGid
        : null;
  if (typeof parentGid !== "string" || parentGid.length === 0) return [];
  return [
    {
      shopId: identity.shopId,
      resourceKind:
        identity.resourceKind === "InventoryItem"
          ? "ProductVariant"
          : "Product",
      shopifyGid: parentGid,
    },
  ];
}

async function hasCanonicalFact(
  db: TenantDb,
  identity: CanonicalFactIdentity,
): Promise<boolean> {
  if (identity.resourceKind === "InventoryLevel") {
    throw new Error("catalog_refetch_parent_kind_invalid");
  }
  const where = { shopifyGid: identity.shopifyGid };
  const select = { id: true } as const;
  const row =
    identity.resourceKind === "Product"
      ? await db.shopifyProductFact.findFirst({ where, select })
      : identity.resourceKind === "ProductVariant"
        ? await db.shopifyVariantFact.findFirst({ where, select })
        : identity.resourceKind === "InventoryItem"
          ? await db.shopifyInventoryItemFact.findFirst({ where, select })
          : await db.shopifyLocationFact.findFirst({ where, select });
  return row != null;
}

/**
 * Shopify does not order the webhooks of a new product. inventory_items/create
 * and inventory_levels/connect regularly arrive before products/create has
 * been applied, and any of them can be lost. A level cannot be stored without
 * its item and location, an item without its variant, or a variant without its
 * product, so the facts that are missing are read here and applied by the same
 * job.
 */
async function readMissingParents(
  db: TenantDb,
  observations: readonly DirectCanonicalObservation[],
  read: (identity: CanonicalFactIdentity) => Promise<MappedRead>,
): Promise<DirectCanonicalObservation[]> {
  const queued = new Set(
    observations.map((item) => canonicalIdentityKeyForReceipt(item.identity)),
  );
  const parents: DirectCanonicalObservation[] = [];
  const pending = [...observations];
  for (let child = pending.shift(); child; child = pending.shift()) {
    if (child.existenceKind !== "LIVE_REFETCH") continue;
    for (const parent of parentIdentities(child)) {
      const key = canonicalIdentityKeyForReceipt(parent);
      if (queued.has(key)) continue;
      queued.add(key);
      if (await hasCanonicalFact(db, parent)) continue;
      const mapped = await read(parent);
      if ("unconfirmed" in mapped) continue;
      parents.push(mapped);
      pending.push(mapped);
    }
  }
  return RESOURCE_KIND_APPLY_ORDER.flatMap((kind) =>
    parents.filter((item) => item.identity.resourceKind === kind),
  );
}

/**
 * A read that was begun and never applied blocks later reads of the same
 * resource until its lease expires, so a failed attempt gives its reads back.
 * Reads that were applied are already closed and are skipped.
 */
async function abandonUnfinishedObservations(
  authority: TenantAuthority,
  begun: readonly DirectCanonicalObservation[],
): Promise<void> {
  for (const item of begun) {
    await abandonDirectObservation(authority, {
      token: item.observationToken,
      requestGeneration: item.observationRequestGen,
      identity: item.identity,
      leaseExpiresAt: new Date(0),
    }).catch(() => undefined);
  }
}

type AppliedChunk =
  | { status: "applied"; results: CanonicalApplyObservationResult[] }
  | { status: "already_applied"; results: [] };

/** Whether ProPo now has all that Shopify said about the resource. */
export function isStoredInFull(
  row: Pick<CanonicalApplyObservationResult, "outcome" | "diagnosticState">,
): boolean {
  return (
    (row.outcome === "applied" || row.outcome === "noop") &&
    row.diagnosticState == null
  );
}

async function applyChunkWithReceipt(
  input: CatalogFactWebhookRefetchInput,
  db: TenantDb,
  chunk: readonly DirectCanonicalObservation[],
  applicationKey: string,
): Promise<AppliedChunk> {
  const payloadDigest = catalogRefetchApplicationDigest({
    applyingDurableJobId: input.durableJobId,
    topic: input.topic,
    shopId: input.authority.shopId,
    resolvedIdentities: chunk.map((item) => item.identity),
  });
  let applied: AppliedChunk;
  try {
    const outcome = await db.$transaction((tx) =>
      applyWithApplicationReceipt(
        tx,
        {
          applicationKey,
          sourceJobType: `webhook:${input.topic}`,
          rootDurableJobId: input.rootDurableJobId,
          applyingDurableJobId: input.durableJobId,
          payloadDigest,
        },
        async (tenantTx) => {
          const canonicalDb = tenantTx as unknown as CanonicalApplyDb;
          const lockIdentities = chunk.map((item) =>
            item.identity.resourceKind === "InventoryLevel"
              ? {
                  shopId: item.identity.shopId,
                  resourceKind: "InventoryLevel" as const,
                  inventoryItemGid: item.identity.inventoryItemGid,
                  locationGid: item.identity.locationGid,
                }
              : {
                  shopId: item.identity.shopId,
                  resourceKind: item.identity.resourceKind,
                  shopifyGid: item.identity.shopifyGid,
                },
          );
          const ordered = orderCanonicalLockKeysForAcquisition(
            lockIdentities.map(deriveCanonicalLockKey),
          );
          const acquired = new Set<string>();
          for (const key of ordered) {
            const lockKey = `${key.key1}:${key.key2}`;
            if (acquired.has(lockKey)) continue;
            const match = lockIdentities.find((candidate) => {
              const derived = deriveCanonicalLockKey(candidate);
              return derived.key1 === key.key1 && derived.key2 === key.key2;
            });
            if (!match)
              throw new Error("catalog_refetch_lock_identity_missing");
            await acquireCanonicalIdentityAdvisoryLock(canonicalDb, match);
            acquired.add(lockKey);
          }

          const results: CanonicalApplyObservationResult[] = [];
          for (const kind of RESOURCE_KIND_APPLY_ORDER) {
            for (const item of chunk.filter(
              (candidate) => candidate.identity.resourceKind === kind,
            )) {
              const result = await applyCanonicalFacts(canonicalDb, {
                shopId: input.authority.shopId,
                observations: [item],
                requestedCanonicalIdentitiesPerTransaction: 1,
                configuredWorstCaseConcurrentCanonicalTransactions:
                  input.configuredWorstCaseConcurrentCanonicalTransactions,
              });
              for (const row of result.results) {
                // Throwing rolls the receipt back with the rest, so the retry
                // is a real second attempt and not an "already applied" no-op.
                if (
                  row.outcome === "blocked" ||
                  row.outcome === "lease_invalid" ||
                  (item.existenceKind === "LIVE_REFETCH"
                    ? row.factId == null
                    : row.outcome === "conflict" && row.factId != null)
                ) {
                  throw new CatalogFactNotStoredError(
                    item.identity,
                    row.outcome,
                    row.diagnosticState,
                  );
                }
              }
              results.push(...result.results);
            }
          }
          return results;
        },
      ),
    );
    applied =
      outcome.status === "applied"
        ? { status: "applied", results: outcome.result }
        : { status: "already_applied", results: [] };
  } catch (error) {
    if (!(
      error instanceof SyncControlPlaneError &&
      (error.code === APPLICATION_ALREADY_APPLIED ||
        error.code === APPLICATION_DIGEST_CONFLICT ||
        error.code === APPLICATION_OUTCOME_UNCERTAIN)
    )) {
      throw error;
    }
    const verified = await verifyApplicationReceiptAfterRollback(db, {
      applicationKey,
      expectedPayloadDigest: payloadDigest,
    });
    if (verified.status !== "verified") throw error;
    applied = { status: "already_applied", results: [] };
  }
  if (applied.status === "already_applied") {
    for (const item of chunk) {
      await abandonDirectObservation(input.authority, {
        token: item.observationToken,
        requestGeneration: item.observationRequestGen,
        identity: item.identity,
        leaseExpiresAt: new Date(0),
      });
    }
  }
  return applied;
}

export type CatalogFactWebhookRefetchInput = {
  authority: TenantAuthority;
  admin: CatalogAdminReadClient;
  topic: CatalogFactAtomicWebhookTopic;
  payload: Record<string, unknown>;
  durableJobId: string;
  rootDurableJobId: string;
  attemptId: string | null;
  correlationId: string;
  signalDeliveryId: string;
  signalReceivedAt: Date;
  applicationKey: string;
  applicationPayloadDigest?: string;
  leaseDurationMs: number;
  canonicalBatchSize: number;
  configuredWorstCaseConcurrentCanonicalTransactions: number;
  reads?: Partial<RefetchDependencies>;
  /** Brings the stored sync health up to date after the change was applied. */
  refreshDiagnostics?: (
    authority: TenantAuthority,
    domain: PresenceAuthorityDomain,
  ) => unknown;
};

export type CatalogFactWebhookRefetchResult = {
  applicationStatus:
    "applied" | "already_applied" | "tombstone_held" | "covered_by_later_read";
  canonicalOutcome?: string;
  /** Kept with the job's attempt; read by isCoveredByLaterRead. */
  coversEarlierChanges?: boolean;
};

export async function applyCatalogFactWebhookRefetch(
  input: CatalogFactWebhookRefetchInput,
): Promise<CatalogFactWebhookRefetchResult> {
  const begun: DirectCanonicalObservation[] = [];
  try {
    return await refetchAndApply(input, begun);
  } catch (error) {
    await abandonUnfinishedObservations(input.authority, begun);
    throw error;
  }
}

/** Whether the webhook itself says that the resource no longer exists. */
function isReportedGone(topic: CatalogFactAtomicWebhookTopic): boolean {
  return topic.endsWith("/delete") || topic === "inventory_levels/disconnect";
}

/** The variants of a product that ProPo still lists. */
async function liveVariantGids(
  db: TenantDb,
  product: CanonicalFactIdentity,
): Promise<string[]> {
  if (product.resourceKind !== "Product") return [];
  const variants: Array<{ shopifyGid: string }> =
    await db.shopifyVariantFact.findMany({
      where: { shopifyProductGid: product.shopifyGid, existenceState: "LIVE" },
      select: { shopifyGid: true },
      orderBy: { shopifyGid: "asc" },
    });
  return variants.map((variant) => variant.shopifyGid);
}

/** Allows for clocks of two servers that are not quite the same. */
const LATER_READ_MARGIN_MS = 5_000;

/**
 * Shopify sends one webhook per change, and a job reads the resource as it is
 * now, not as it was at the change. So when webhooks of one product have piled
 * up, the first job to run brings in all of the changes, and the others have
 * nothing left to do: true when a job of the same kind began to read the
 * resource after this webhook had arrived, and stored all that it read. Deletes
 * and disconnects always run, because they also record what the signal said.
 */
async function isCoveredByLaterRead(
  input: CatalogFactWebhookRefetchInput,
  db: TenantDb,
  identity: CanonicalFactIdentity,
): Promise<boolean> {
  if (isReportedGone(input.topic)) return false;
  const [resource] = input.topic.split("/");
  const later = await db.catalogObservationInFlight.findFirst({
    where: {
      ...identity,
      lifecycleState: "COMPLETED",
      createdAt: {
        gt: new Date(input.signalReceivedAt.getTime() + LATER_READ_MARGIN_MS),
      },
      durableJobId: { not: null },
    },
    orderBy: { createdAt: "desc" },
    select: { durableJobId: true },
  });
  if (!later) return false;
  const attempt = await getControlPlanePrisma().jobAttempt.findFirst({
    where: {
      durableJobId: later.durableJobId,
      shopId: input.authority.shopId,
      outcome: "SUCCEEDED",
      resultMetadata: { path: ["coversEarlierChanges"], equals: true },
      // A job of another kind may have read the product without its variants.
      durableJob: { jobType: { startsWith: `webhook:${resource}/` } },
    },
    select: { id: true },
  });
  return attempt != null;
}

async function refetchAndApply(
  input: CatalogFactWebhookRefetchInput,
  begun: DirectCanonicalObservation[],
): Promise<CatalogFactWebhookRefetchResult> {
  const shop = await getControlPlanePrisma().shop.findUnique({
    where: { id: input.authority.shopId },
    select: { myshopifyDomain: true, processingEnabled: true },
  });
  if (
    !shop?.processingEnabled ||
    shop.myshopifyDomain !== input.authority.myshopifyDomain
  ) {
    throw new Error("shop_processing_disabled");
  }

  const identity = resolveCatalogWebhookIdentity(
    input.authority.shopId,
    input.topic,
    input.payload,
  );
  const refreshDiagnostics =
    input.refreshDiagnostics ?? reconcileCatalogDiagnostics;
  const db = createTenantDb(input.authority);
  if (await isCoveredByLaterRead(input, db, identity)) {
    return { applicationStatus: "covered_by_later_read" };
  }
  const reader = createRefetchReader(input, begun);
  if (
    !Number.isSafeInteger(input.canonicalBatchSize) ||
    input.canonicalBatchSize < 1
  ) {
    throw new Error("catalog_refetch_batch_size_invalid");
  }
  const stored: CanonicalFactIdentity[] = [];
  let coversEarlierChanges = true;
  const apply = async (
    chunk: readonly DirectCanonicalObservation[],
    applicationKey: string,
  ): Promise<AppliedChunk> => {
    const applied = await applyChunkWithReceipt(
      input,
      db,
      chunk,
      `${input.applicationKey}:catalog-facts:${applicationKey}`,
    );
    if (applied.status === "already_applied") {
      stored.push(...chunk.map((item) => item.identity));
      // How the earlier attempt ended for these is not known here.
      coversEarlierChanges = false;
    } else {
      for (const row of applied.results) {
        if (row.factId != null) stored.push(row.identity);
        coversEarlierChanges &&= isStoredInFull(row);
      }
    }
    return applied;
  };

  /** Brings the lists and the sync health up to date with what was stored. */
  const finish = async () => {
    await clearNominations(db, stored);
    await projectAppliedCanonicalFacts({
      authority: input.authority,
      canonicalIdentities: stored,
    });
    await refreshDiagnostics(
      input.authority,
      healthDomainForIdentity(identity),
    );
  };

  // A chunk is keyed by the variants in it: a retry may find others in the
  // product.
  const applyVariants = async (
    gids: readonly string[],
    options?: { reportedGone: boolean },
  ): Promise<boolean> => {
    let changed = false;
    for await (const page of reader.readVariantPages(gids, options)) {
      for (
        let start = 0;
        start < page.length;
        start += input.canonicalBatchSize
      ) {
        const chunk = page.slice(start, start + input.canonicalBatchSize);
        const { status } = await apply(
          chunk,
          `${options?.reportedGone ? "gone-variants" : "variants"}:${digestCanonicalJson(chunk.map((item) => canonicalIdentityKeyForReceipt(item.identity)))}`,
        );
        changed ||= status === "applied";
      }
    }
    return changed;
  };

  // Shopify sends no webhook for a variant. The variants of a deleted product
  // go first, so that none is left behind without its product.
  if (input.topic === "products/delete") {
    await applyVariants(await liveVariantGids(db, identity), {
      reportedGone: true,
    });
  }
  const observation = await reader.read(identity, {
    reportedGone: isReportedGone(input.topic),
  });

  if ("unconfirmed" in observation) {
    await db.$transaction((tx) =>
      applyWithApplicationReceipt(
        tx,
        {
          applicationKey: input.applicationKey,
          sourceJobType: `webhook:${input.topic}`,
          rootDurableJobId: input.rootDurableJobId,
          applyingDurableJobId: input.durableJobId,
          payloadDigest:
            input.applicationPayloadDigest ??
            catalogRefetchApplicationDigest({
              applyingDurableJobId: input.durableJobId,
              topic: input.topic,
              shopId: input.authority.shopId,
              resolvedIdentities: [identity],
            }),
        },
        async () => ({ unconfirmed: true as const }),
      ),
    );
    // Its variants may have been removed all the same.
    await finish();
    return { applicationStatus: "tombstone_held" };
  }

  // Each parent has its own receipt, keyed by what it is rather than by its
  // position, because a retry may find some of them already in place.
  for (const parent of await readMissingParents(
    db,
    [observation],
    reader.read,
  )) {
    await apply(
      [parent],
      `parent:${canonicalIdentityKeyForReceipt(parent.identity)}`,
    );
  }
  const applied = await apply([observation], "resource");
  let applicationStatus = applied.status;

  if (
    identity.resourceKind === "Product" &&
    observation.existenceKind === "LIVE_REFETCH"
  ) {
    // Webhook bodies include at most 100 variant GIDs and are never the
    // complete identity set. Paginate authoritative variant IDs, then refetch.
    // A page is stored before the next one is read: a product can have
    // thousands of variants, and a read has to be applied within its lease.
    const variantGids = await listProductVariantGids(
      input.admin,
      identity.shopifyGid,
    );
    if (await applyVariants(variantGids)) applicationStatus = "applied";
    // The list is complete, so a variant that ProPo has and Shopify does not
    // list was removed from the product.
    const listed = new Set(variantGids);
    const removed = (await liveVariantGids(db, identity)).filter(
      (gid) => !listed.has(gid),
    );
    if (await applyVariants(removed, { reportedGone: true })) {
      applicationStatus = "applied";
    }
  }

  if (
    observation.existenceKind === "LIVE_REFETCH" &&
    isReportedGone(input.topic)
  ) {
    await writeCanonicalFactDiagnostic(input.authority, {
      identity,
      diagnostic:
        input.topic === "inventory_levels/disconnect"
          ? "STALE_DISCONNECT_SIGNAL"
          : "STALE_DELETE_SIGNAL",
    });
  }

  await finish();
  return {
    applicationStatus,
    canonicalOutcome: applied.results[0]?.outcome,
    coversEarlierChanges,
  };
}
