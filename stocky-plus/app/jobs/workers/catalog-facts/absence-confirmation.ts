import type { TenantAuthority } from "../../../tenant/authority.server";
import { createTenantDb } from "../../../tenant/tenant-db.server";
import {
  EXISTENCE_IDS_PER_READ,
  readExistence,
  type CatalogAdminReadClient,
  type ExistenceRequest,
} from "../../../lib/catalog-facts/admin-read";
import type { CanonicalFactIdentity } from "../../../lib/catalog-facts/apply/types";
import { identityKey } from "../../../lib/catalog-facts/apply/types";
import { mapConfirmedAbsence } from "../../../lib/catalog-facts/ingest/direct-mappers";
import {
  abandonDirectObservation,
  allocateDirectResponseGenerations,
  beginDirectObservations,
} from "../../../lib/catalog-facts/ingest/direct-observation";
import { featureFlags } from "../../../lib/feature-flags.server";
import {
  DOMAIN_FACTS,
  confirmAbsenceCandidates,
  factPages,
  identityFromRow,
  type FactDescriptor,
  type PresenceAuthorityDomain,
} from "./absence";
import { releaseHeldAbsences } from "./absence-breaker";
import { applyCanonicalObservationBatches } from "./canonical-batch";
import { writeCanonicalFactMetadata } from "./fact-diagnostics";
import {
  CATALOG_REFETCH_LEASE_MS,
  createRefetchReader,
} from "./resource-refetch";

type TenantDb = ReturnType<typeof createTenantDb>;

export type SettleInput = {
  authority: TenantAuthority;
  admin: CatalogAdminReadClient;
  domain: PresenceAuthorityDomain;
  /** The complete sync that did, or did not, see the facts. */
  epochId: string;
  fenceGeneration: bigint;
  durableJobId: string;
  correlationId: string;
  canonicalBatchSize: number;
  canonicalConcurrency: number;
  assertMayGoOn: () => Promise<void>;
  deadline: number;
};

/**
 * A variant is removed before its product and comes back after it, because its
 * row on the lists needs the product.
 */
const SETTLE_ORDER = [
  "Location",
  "ProductVariant",
  "Product",
  "InventoryItem",
  "InventoryLevel",
] as const;

/**
 * Settles where a complete sync and ProPo disagree about what exists: what the
 * sync did not see is asked for by id and removed when Shopify no longer has
 * it, and what ProPo had marked deleted but the sync did see is read again.
 *
 * Works until the deadline and is called again when it did not finish. What is
 * settled is no longer found, so the next call goes on with the rest. A call
 * that settled nothing is the last one: what is left then waits for the next
 * sync.
 */
export async function settleExistence(
  input: SettleInput,
): Promise<{ finished: boolean }> {
  const db = createTenantDb(input.authority);
  const descriptors = SETTLE_ORDER.flatMap((kind) =>
    DOMAIN_FACTS[input.domain].filter((item) => item.resourceKind === kind),
  );
  let settled = 0;
  const outOfTime = () => Date.now() >= input.deadline && settled > 0;

  if (featureFlags.pr5AbsenceTombstone()) {
    await releaseHeldAbsences(input, db);
    for (const descriptor of descriptors) {
      let lastWitness = "";
      for await (const page of candidatePages(input, db, descriptor)) {
        if (outOfTime()) return { finished: false };
        const witness = await findWitness(input, db, page, lastWitness);
        if (!witness) continue;
        lastWitness = witness.key;
        settled += await confirmPage(input, page, witness);
      }
    }
  }
  for (const descriptor of [...descriptors].reverse()) {
    for await (const identity of wronglyRemoved(input, db, descriptor)) {
      if (outOfTime()) return { finished: false };
      await input.assertMayGoOn();
      await restore(input, identity);
      settled += 1;
    }
  }
  return { finished: true };
}

type CandidatePage = {
  descriptor: FactDescriptor;
  identities: CanonicalFactIdentity[];
  /** For stock levels: the location that all of the page's items are at. */
  locationGid?: string;
};

/** What this sync did not see, in pages of one request each. */
async function* candidatePages(
  input: SettleInput,
  db: TenantDb,
  descriptor: FactDescriptor,
): AsyncGenerator<CandidatePage> {
  for await (const rows of factPages(db, descriptor, {
    existenceState: "LIVE",
    absenceNominationState: "CANDIDATE",
    absenceCandidateEpochId: input.epochId,
  })) {
    const byLocation = new Map<string | undefined, CanonicalFactIdentity[]>();
    for (const row of rows) {
      const group = byLocation.get(row.locationGid) ?? [];
      group.push(identityFromRow(input.authority.shopId, descriptor, row));
      byLocation.set(row.locationGid, group);
    }
    for (const [locationGid, identities] of byLocation) {
      for (let i = 0; i < identities.length; i += EXISTENCE_IDS_PER_READ) {
        yield {
          descriptor,
          locationGid,
          identities: identities.slice(i, i + EXISTENCE_IDS_PER_READ),
        };
      }
    }
  }
}

/** Returns how many facts of the page are settled, either way. */
async function confirmPage(
  input: SettleInput,
  page: CandidatePage,
  witness: Witness,
): Promise<number> {
  const { authority } = input;
  await input.assertMayGoOn();
  const handles = await beginDirectObservations(
    authority,
    page.identities.map((identity) => ({
      identity,
      leaseDurationMs: CATALOG_REFETCH_LEASE_MS,
      durableJobId: input.durableJobId,
      correlationId: input.correlationId,
    })),
  );
  const open = new Map(
    handles.map((handle) => [identityKey(handle.identity), handle]),
  );
  try {
    const exists = await readExistence(input.admin, {
      ids: page.identities.map((identity) =>
        identity.resourceKind === "InventoryLevel"
          ? identity.inventoryItemGid
          : identity.shopifyGid,
      ),
      locationId: page.locationGid,
      witnessId: witness.id,
      noneSeen: witness.noneSeen,
    });
    if (!exists) return 0;
    const generations = await allocateDirectResponseGenerations(
      authority,
      handles.length,
    );
    const answers = new Map(
      handles.map((handle, index) => [
        identityKey(handle.identity),
        { exists: exists[index]!, responseGeneration: generations[index]! },
      ]),
    );
    const result = await confirmAbsenceCandidates({
      authority,
      identities: page.identities,
      confirm: async (identity) =>
        answers.get(identityKey(identity))!.exists ? "LIVE" : "ABSENT",
      applyConfirmedAbsence: async (absent) => {
        const observedAt = new Date();
        const applied = await applyCanonicalObservationBatches({
          authority,
          observations: absent.map((identity) => {
            const key = identityKey(identity);
            return mapConfirmedAbsence({
              handle: open.get(key)!,
              responseGeneration: answers.get(key)!.responseGeneration,
              observedAt,
              sourceKind: "RECONCILE",
              durableJobId: input.durableJobId,
            });
          }),
          batchSize: input.canonicalBatchSize,
          configuredWorstCaseConcurrentCanonicalTransactions:
            input.canonicalConcurrency,
          assertProcessingEnabled: input.assertMayGoOn,
          project: false,
        });
        for (const identity of absent) open.delete(identityKey(identity));
        return applied.filter(
          ({ outcome }) => outcome === "applied" || outcome === "noop",
        ).length;
      },
    });
    return result.live + result.tombstoned;
  } finally {
    for (const handle of open.values()) {
      // One that cannot be given back now ends with its lease.
      await abandonDirectObservation(authority, handle).catch(() => undefined);
    }
  }
}

type Witness = {
  id: string;
  /** Where to look for the next one, so that pages have different ones. */
  key: string;
  noneSeen?: ExistenceRequest["noneSeen"];
};

/**
 * Something this sync has just seen, of the same kind if there is any: when
 * Shopify does not return it either, its answers cannot be trusted. For a kind
 * that the sync saw nothing of, a location takes its place, and Shopify has to
 * say as well that it has none.
 */
async function findWitness(
  input: SettleInput,
  db: TenantDb,
  { descriptor, locationGid }: CandidatePage,
  after: string,
): Promise<Witness | null> {
  const seen = { lastSeenFullSyncRunId: input.epochId };
  const byGid = {
    orderBy: { shopifyGid: "asc" as const },
    select: { shopifyGid: true },
  };
  type Row = { shopifyGid: string } | null;
  const next = async (
    find: (where: object) => Promise<Row>,
    noneSeen: ExistenceRequest["noneSeen"],
  ): Promise<Witness | null> => {
    const row =
      (await find({ ...seen, shopifyGid: { gt: after } })) ??
      (await find(seen));
    return row
      ? { id: row.shopifyGid, key: row.shopifyGid }
      : findLocation(noneSeen);
  };
  const findLocation = async (
    noneSeen?: ExistenceRequest["noneSeen"],
  ): Promise<Witness | null> => {
    const row = await db.shopifyLocationFact.findFirst({
      where: { existenceState: "LIVE", absenceNominationState: "NONE" },
      select: { shopifyGid: true },
    });
    return row && { id: row.shopifyGid, key: "", noneSeen };
  };
  switch (descriptor.delegate) {
    case "shopifyProductFact":
      return next(
        (where) => db.shopifyProductFact.findFirst({ where, ...byGid }),
        "products",
      );
    case "shopifyVariantFact":
      return next(
        (where) => db.shopifyVariantFact.findFirst({ where, ...byGid }),
        "variants",
      );
    case "shopifyInventoryItemFact":
      // Every inventory item belongs to a variant.
      return next(
        (where) => db.shopifyInventoryItemFact.findFirst({ where, ...byGid }),
        "variants",
      );
    case "shopifyInventoryLevelFact": {
      const find = (item: object) =>
        db.shopifyInventoryLevelFact.findFirst({
          where: {
            ...seen,
            ...item,
            locationGid,
            shopifyInventoryLevelGid: { not: null },
          },
          orderBy: { inventoryItemGid: "asc" },
          select: { shopifyInventoryLevelGid: true, inventoryItemGid: true },
        });
      const row =
        (await find({ inventoryItemGid: { gt: after } })) ?? (await find({}));
      return row
        ? { id: row.shopifyInventoryLevelGid!, key: row.inventoryItemGid }
        : findLocation("levels");
    }
    case "shopifyLocationFact":
      return findLocation();
  }
}

/**
 * A deletion is final in Shopify, so one read is not enough to take it back:
 * the applicator asks for two, one after the other.
 */
async function restore(
  input: SettleInput,
  identity: CanonicalFactIdentity,
): Promise<void> {
  const reader = createRefetchReader(
    {
      authority: input.authority,
      admin: input.admin,
      topic: null,
      signalReceivedAt: null,
      signalDeliveryId: null,
      durableJobId: input.durableJobId,
      attemptId: null,
      correlationId: input.correlationId,
      leaseDurationMs: CATALOG_REFETCH_LEASE_MS,
    },
    [],
  );
  for (let confirmation = 1; confirmation <= 2; confirmation += 1) {
    const observation = await reader.read(identity);
    if ("unconfirmed" in observation) return;
    await applyCanonicalObservationBatches({
      authority: input.authority,
      observations: [observation],
      batchSize: 1,
      configuredWorstCaseConcurrentCanonicalTransactions:
        input.canonicalConcurrency,
      assertProcessingEnabled: input.assertMayGoOn,
      project: false,
    });
  }
  await writeCanonicalFactMetadata(input.authority, {
    identity,
    absenceState: "NONE",
    epochId: null,
    candidateGeneration: null,
  });
}

/** Marked deleted before the sync began, and seen by the sync all the same. */
async function* wronglyRemoved(
  input: SettleInput,
  db: TenantDb,
  descriptor: FactDescriptor,
): AsyncGenerator<CanonicalFactIdentity> {
  for await (const rows of factPages(db, descriptor, {
    existenceState: "ABSENT",
    lastSeenFullSyncRunId: input.epochId,
    existenceRequestGen: { lte: input.fenceGeneration },
  })) {
    for (const row of rows) {
      yield identityFromRow(input.authority.shopId, descriptor, row);
    }
  }
}
