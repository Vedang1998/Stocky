import type { TenantAuthority } from "../../../tenant/authority.server";
import { createTenantDb } from "../../../tenant/tenant-db.server";
import {
  CanonicalAdminReadError,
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
  WAITS_FOR_NEXT_SYNC,
  clearNominations,
  confirmAbsenceCandidates,
  factPages,
  identityFromRow,
  nominateFacts,
  nominateResources,
  type FactDescriptor,
  type PresenceAuthorityDomain,
} from "./absence";
import { releaseHeldAbsences } from "./absence-breaker";
import { applyCanonicalObservationBatches } from "./canonical-batch";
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
  /** As given to `nominateAbsenceCandidates` for this sync. */
  breakerAbsoluteCount?: number;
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
 * Works until the deadline and is called again when it did not finish. Each
 * page is asked for once in a sync: what could not be settled waits for the
 * next one. So every call gets further, and the last one finds nothing left.
 */
export async function settleExistence(
  input: SettleInput,
): Promise<{ finished: boolean }> {
  const db = createTenantDb(input.authority);
  const descriptors = SETTLE_ORDER.flatMap((kind) =>
    DOMAIN_FACTS[input.domain].filter((item) => item.resourceKind === kind),
  );
  let started = false;
  const outOfTime = () => started && Date.now() >= input.deadline;

  if (featureFlags.pr5AbsenceTombstone()) {
    await unlessRefused(releaseHeldAbsences(input, db));
    for (const descriptor of descriptors) {
      let lastWitness = "";
      for await (const page of candidatePages(input, db, descriptor)) {
        if (outOfTime()) return { finished: false };
        started = true;
        const witness = await findWitness(input, db, page, lastWitness);
        lastWitness = witness?.key ?? "";
        const removable = await withoutListedVariants(db, page);
        const outcome =
          witness &&
          removable.identities.length > 0 &&
          (await unlessRefused(confirmPage(input, removable, witness)));
        if (outcome === "access_withdrawn") {
          // It would be the same for every other page.
          await leaveForNextSync(input, db, descriptors);
          break;
        }
        await nominateResources(
          db,
          page.identities,
          candidatesOf(input),
          WAITS_FOR_NEXT_SYNC,
        );
      }
    }
  }
  for (const descriptor of [...descriptors].reverse()) {
    for await (const identity of wronglyRemoved(input, db, descriptor)) {
      if (outOfTime()) return { finished: false };
      started = true;
      await input.assertMayGoOn();
      await restore(input, db, identity);
    }
  }
  return { finished: true };
}

/**
 * An answer that Shopify refuses, or that cannot be read, settles nothing: what
 * it was about waits for the next sync. The same answer may come every time,
 * and it must not keep the sync from reading the stock.
 */
async function unlessRefused<T>(read: Promise<T>): Promise<T | undefined> {
  try {
    return await read;
  } catch (error) {
    if (!(error instanceof CanonicalAdminReadError)) throw error;
    console.warn("Deletions wait for the next sync:", error.message);
    return undefined;
  }
}

/** What this sync did not see and has not asked for yet. */
function candidatesOf(input: SettleInput) {
  return {
    existenceState: "LIVE",
    absenceNominationState: "CANDIDATE",
    absenceCandidateEpochId: input.epochId,
  } as const;
}

async function leaveForNextSync(
  input: SettleInput,
  db: TenantDb,
  descriptors: readonly FactDescriptor[],
): Promise<void> {
  for (const descriptor of descriptors) {
    await nominateFacts(
      db,
      descriptor,
      candidatesOf(input),
      WAITS_FOR_NEXT_SYNC,
    );
  }
}

type CandidatePage = {
  descriptor: FactDescriptor;
  identities: CanonicalFactIdentity[];
  /** For stock levels: the location that all of the page's items are at. */
  locationGid?: string;
};

/** The candidates in pages of one request each. */
async function* candidatePages(
  input: SettleInput,
  db: TenantDb,
  descriptor: FactDescriptor,
): AsyncGenerator<CandidatePage> {
  for await (const rows of factPages(db, descriptor, candidatesOf(input))) {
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

/**
 * The products of the page that ProPo lists no variant of any more. A variant
 * whose own page settled nothing would otherwise be left without its product.
 */
async function withoutListedVariants(
  db: TenantDb,
  page: CandidatePage,
): Promise<CandidatePage> {
  if (page.descriptor.resourceKind !== "Product") return page;
  const gidOf = (identity: CanonicalFactIdentity) =>
    "shopifyGid" in identity ? identity.shopifyGid : "";
  const listed: Array<{ shopifyProductGid: string }> =
    await db.shopifyVariantFact.findMany({
      where: {
        shopifyProductGid: { in: page.identities.map(gidOf) },
        existenceState: "LIVE",
      },
      distinct: ["shopifyProductGid"],
      select: { shopifyProductGid: true },
    });
  const kept = new Set(listed.map((variant) => variant.shopifyProductGid));
  return {
    ...page,
    identities: page.identities.filter((item) => !kept.has(gidOf(item))),
  };
}

/** Removes what Shopify no longer has, unless its answers do not count. */
async function confirmPage(
  input: SettleInput,
  page: CandidatePage,
  witness: Witness,
): Promise<"access_withdrawn" | void> {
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
    if (exists === "access_withdrawn") return exists;
    if (exists === "untrusted") return;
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
    await confirmAbsenceCandidates({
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
 * Something this sync has just seen and nothing has removed since, of the same
 * kind if there is any: when Shopify does not return it either, its answers
 * cannot be trusted. For a kind
 * that the sync saw nothing of, a location takes its place, and Shopify has to
 * say as well that it has none.
 */
async function findWitness(
  input: SettleInput,
  db: TenantDb,
  { descriptor, locationGid }: CandidatePage,
  after: string,
): Promise<Witness | null> {
  const live = {
    existenceState: "LIVE",
    absenceNominationState: "NONE",
  } as const;
  const seen = { ...live, lastSeenFullSyncRunId: input.epochId };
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
      where: live,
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
      if (row) {
        return { id: row.shopifyInventoryLevelGid!, key: row.inventoryItemGid };
      }
      // Of a location that was deleted, Shopify cannot say that it is empty.
      const deleted = await db.shopifyLocationFact.findFirst({
        where: { shopifyGid: locationGid, existenceState: "ABSENT" },
        select: { id: true },
      });
      return findLocation(deleted ? undefined : "levels");
    }
    case "shopifyLocationFact":
      return findLocation();
  }
}

/**
 * A deletion is final in Shopify, so one read is not enough to take it back:
 * the applicator asks for two, one after the other. What stays gone is not read
 * again before the next sync.
 */
async function restore(
  input: SettleInput,
  db: TenantDb,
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
    const observation = await unlessRefused(reader.read(identity));
    if (!observation || "unconfirmed" in observation) break;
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
  await clearNominations(db, [identity]);
  await nominateResources(
    db,
    [identity],
    { existenceState: "ABSENT" },
    {
      absenceNominationState: "CANDIDATE",
      absenceCandidateEpochId: input.epochId,
      absenceCandidateGeneration: input.fenceGeneration,
    },
  );
}

/**
 * Marked deleted before the sync began, seen by the sync all the same, and not
 * asked for yet.
 */
async function* wronglyRemoved(
  input: SettleInput,
  db: TenantDb,
  descriptor: FactDescriptor,
): AsyncGenerator<CanonicalFactIdentity> {
  for await (const rows of factPages(db, descriptor, {
    existenceState: "ABSENT",
    lastSeenFullSyncRunId: input.epochId,
    existenceRequestGen: { lte: input.fenceGeneration },
    OR: [
      { absenceCandidateEpochId: null },
      { absenceCandidateEpochId: { not: input.epochId } },
    ],
  })) {
    for (const row of rows) {
      yield identityFromRow(input.authority.shopId, descriptor, row);
    }
  }
}
