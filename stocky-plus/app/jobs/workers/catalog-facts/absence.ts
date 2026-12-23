import type { TenantAuthority } from "../../../tenant/authority.server";
import { createTenantDb } from "../../../tenant/tenant-db.server";
import type { CanonicalFactIdentity } from "../../../lib/catalog-facts/apply/types";
import { featureFlags } from "../../../lib/feature-flags.server";

export const DEFAULT_ABSENCE_BREAKER_ABSOLUTE_COUNT = 250;
export const DEFAULT_ABSENCE_BREAKER_PROPORTION_BPS = 200;

export type PresenceAuthorityDomain =
  "catalog" | "locations" | "inventory_levels";

export type FactDescriptor = {
  resourceKind: CanonicalFactIdentity["resourceKind"];
  delegate:
    | "shopifyProductFact"
    | "shopifyVariantFact"
    | "shopifyInventoryItemFact"
    | "shopifyLocationFact"
    | "shopifyInventoryLevelFact";
};

export const DOMAIN_FACTS: Record<PresenceAuthorityDomain, FactDescriptor[]> = {
  catalog: [
    { resourceKind: "Product", delegate: "shopifyProductFact" },
    { resourceKind: "ProductVariant", delegate: "shopifyVariantFact" },
    { resourceKind: "InventoryItem", delegate: "shopifyInventoryItemFact" },
  ],
  locations: [{ resourceKind: "Location", delegate: "shopifyLocationFact" }],
  inventory_levels: [
    {
      resourceKind: "InventoryLevel",
      delegate: "shopifyInventoryLevelFact",
    },
  ],
};

function candidateWhere(epochId: string, fenceGeneration: bigint) {
  return {
    existenceState: "LIVE" as const,
    AND: [
      {
        OR: [
          { lastSeenFullSyncRunId: null },
          { lastSeenFullSyncRunId: { not: epochId } },
        ],
      },
      {
        OR: [
          { existenceRequestGen: null },
          { existenceRequestGen: { lte: fenceGeneration } },
        ],
      },
    ],
  };
}

type FactRow = {
  id: string;
  absenceCandidateEpochId: string | null;
  shopifyGid?: string;
  inventoryItemGid?: string;
  locationGid?: string;
};

/** Columns and states of the fact tables; a stock level has no Shopify id. */
export type FactFilter = {
  id?: { in: string[] } | { gt: string };
  shopifyGid?: { in: string[] };
  inventoryItemGid?: string;
  locationGid?: string;
  existenceState?: "LIVE" | "ABSENT";
  absenceNominationState?:
    | "NONE"
    | "CANDIDATE"
    | "CIRCUIT_BREAKER_HELD"
    | { not: "NONE" | "CIRCUIT_BREAKER_HELD" };
  absenceCandidateEpochId?:
    string | null | { not: string } | { in: string[] } | { notIn: string[] };
  lastSeenFullSyncRunId?: string | null | { not: string };
  existenceRequestGen?: null | { lte: bigint } | { gt: bigint };
  OR?: FactFilter[];
  AND?: FactFilter[];
};

const FACT_ROW = { id: true, absenceCandidateEpochId: true } as const;

const FACT_PAGE_SIZE = 500;

export function countFacts(
  db: ReturnType<typeof createTenantDb>,
  descriptor: FactDescriptor,
  where: FactFilter,
): Promise<number> {
  switch (descriptor.delegate) {
    case "shopifyProductFact":
      return db.shopifyProductFact.count({ where });
    case "shopifyVariantFact":
      return db.shopifyVariantFact.count({ where });
    case "shopifyInventoryItemFact":
      return db.shopifyInventoryItemFact.count({ where });
    case "shopifyLocationFact":
      return db.shopifyLocationFact.count({ where });
    case "shopifyInventoryLevelFact":
      return db.shopifyInventoryLevelFact.count({ where });
  }
}

type Nomination = {
  absenceNominationState: "NONE" | "CANDIDATE" | "CIRCUIT_BREAKER_HELD";
  absenceCandidateEpochId: string | null;
  absenceCandidateGeneration: bigint | null;
};

const NOT_NOMINATED: Nomination = {
  absenceNominationState: "NONE",
  absenceCandidateEpochId: null,
  absenceCandidateGeneration: null,
};

/**
 * In question without a sync that asks for it. The next full sync settles it:
 * it either sees the resource or asks for it by id.
 */
export const WAITS_FOR_NEXT_SYNC: Nomination = {
  ...NOT_NOMINATED,
  absenceNominationState: "CANDIDATE",
};

/**
 * Sets the nomination of all facts that match, page by page. Each page is one
 * statement that looks at the condition again, so a fact that a webhook changed
 * meanwhile is left alone. Returns how many were set.
 */
export async function nominateFacts(
  db: ReturnType<typeof createTenantDb>,
  descriptor: FactDescriptor,
  filter: FactFilter,
  data: Nomination,
): Promise<number> {
  let nominated = 0;
  for await (const rows of factPages(db, descriptor, filter)) {
    const args = {
      where: { ...filter, id: { in: rows.map((r) => r.id) } },
      data,
    };
    const { count } = await updateFacts(db, descriptor, args);
    nominated += count;
  }
  return nominated;
}

/** Sets the nomination of those of the resources that match. */
export async function nominateResources(
  db: ReturnType<typeof createTenantDb>,
  identities: readonly CanonicalFactIdentity[],
  filter: FactFilter,
  data: Nomination,
): Promise<void> {
  for (const descriptor of Object.values(DOMAIN_FACTS).flat()) {
    const gids: string[] = [];
    const levels: FactFilter[] = [];
    for (const identity of identities) {
      if (identity.resourceKind !== descriptor.resourceKind) continue;
      if (identity.resourceKind === "InventoryLevel") {
        const { inventoryItemGid, locationGid } = identity;
        levels.push({ inventoryItemGid, locationGid });
      } else {
        gids.push(identity.shopifyGid);
      }
    }
    for (let i = 0; i < gids.length + levels.length; i += FACT_PAGE_SIZE) {
      const page: FactFilter =
        levels.length > 0
          ? { OR: levels.slice(i, i + FACT_PAGE_SIZE) }
          : { shopifyGid: { in: gids.slice(i, i + FACT_PAGE_SIZE) } };
      await updateFacts(db, descriptor, {
        where: { AND: [filter, page] },
        data,
      });
    }
  }
}

/** What was just read as live is no longer in question. */
export function clearNominations(
  db: ReturnType<typeof createTenantDb>,
  identities: readonly CanonicalFactIdentity[],
): Promise<void> {
  return nominateResources(
    db,
    identities,
    { existenceState: "LIVE", absenceNominationState: { not: "NONE" } },
    NOT_NOMINATED,
  );
}

function updateFacts(
  db: ReturnType<typeof createTenantDb>,
  descriptor: FactDescriptor,
  args: { where: FactFilter; data: Nomination },
): Promise<{ count: number }> {
  switch (descriptor.delegate) {
    case "shopifyProductFact":
      return db.shopifyProductFact.updateMany(args);
    case "shopifyVariantFact":
      return db.shopifyVariantFact.updateMany(args);
    case "shopifyInventoryItemFact":
      return db.shopifyInventoryItemFact.updateMany(args);
    case "shopifyLocationFact":
      return db.shopifyLocationFact.updateMany(args);
    case "shopifyInventoryLevelFact":
      return db.shopifyInventoryLevelFact.updateMany(args);
  }
}

/** Pages through the facts of one kind that match, by id. */
export async function* factPages(
  db: ReturnType<typeof createTenantDb>,
  descriptor: FactDescriptor,
  filter: FactFilter,
): AsyncGenerator<FactRow[]> {
  let rows: FactRow[] = [];
  do {
    const cursor = rows.at(-1)?.id;
    rows = await loadFactPage(db, descriptor, {
      ...filter,
      ...(cursor && { id: { gt: cursor } }),
    });
    if (rows.length > 0) yield rows;
  } while (rows.length === FACT_PAGE_SIZE);
}

export function loadFactPage(
  db: ReturnType<typeof createTenantDb>,
  descriptor: FactDescriptor,
  where: FactFilter,
  take = FACT_PAGE_SIZE,
): Promise<FactRow[]> {
  const args = {
    where,
    orderBy: { id: "asc" as const },
    take,
    select: { ...FACT_ROW, shopifyGid: true },
  };
  switch (descriptor.delegate) {
    case "shopifyProductFact":
      return db.shopifyProductFact.findMany(args);
    case "shopifyVariantFact":
      return db.shopifyVariantFact.findMany(args);
    case "shopifyInventoryItemFact":
      return db.shopifyInventoryItemFact.findMany(args);
    case "shopifyLocationFact":
      return db.shopifyLocationFact.findMany(args);
    case "shopifyInventoryLevelFact":
      return db.shopifyInventoryLevelFact.findMany({
        ...args,
        select: { ...FACT_ROW, inventoryItemGid: true, locationGid: true },
      });
  }
}

export function identityFromRow(
  shopId: string,
  descriptor: FactDescriptor,
  row: {
    shopifyGid?: string;
    inventoryItemGid?: string;
    locationGid?: string;
  },
): CanonicalFactIdentity {
  if (descriptor.resourceKind === "InventoryLevel") {
    if (!row.inventoryItemGid || !row.locationGid) {
      throw new Error("absence_inventory_level_identity_missing");
    }
    return {
      shopId,
      resourceKind: "InventoryLevel",
      inventoryItemGid: row.inventoryItemGid,
      locationGid: row.locationGid,
    };
  }
  if (!row.shopifyGid) {
    throw new Error("absence_gid_identity_missing");
  }
  return {
    shopId,
    resourceKind: descriptor.resourceKind,
    shopifyGid: row.shopifyGid,
  } as CanonicalFactIdentity;
}

function validateBreaker(input: {
  absoluteCount: number;
  proportionBps: number;
}): void {
  if (!Number.isSafeInteger(input.absoluteCount) || input.absoluteCount < 1) {
    throw new Error("absence_breaker_absolute_invalid");
  }
  if (
    !Number.isSafeInteger(input.proportionBps) ||
    input.proportionBps < 1 ||
    input.proportionBps > 10_000
  ) {
    throw new Error("absence_breaker_proportion_invalid");
  }
}

export async function nominateAbsenceCandidates(input: {
  authority: TenantAuthority;
  domain: PresenceAuthorityDomain;
  epochId: string;
  fenceGeneration: bigint;
  breakerAbsoluteCount?: number;
  breakerProportionBps?: number;
}): Promise<{
  candidateCount: number;
  nominatedCount: number;
  circuitBreakerHeldCount: number;
  deletionReconciliationHealthy: false;
}> {
  const breaker = {
    absoluteCount:
      input.breakerAbsoluteCount ?? DEFAULT_ABSENCE_BREAKER_ABSOLUTE_COUNT,
    proportionBps:
      input.breakerProportionBps ?? DEFAULT_ABSENCE_BREAKER_PROPORTION_BPS,
  };
  validateBreaker(breaker);
  const db = createTenantDb(input.authority);
  const descriptors = DOMAIN_FACTS[input.domain];
  const missing = candidateWhere(input.epochId, input.fenceGeneration);
  let candidateCount = 0;
  let nominatedCount = 0;
  let circuitBreakerHeldCount = 0;

  // One kind that is missing in bulk holds the others of the domain too, so
  // that no product goes while its variants wait. What an earlier sync held and
  // this one did not see either has the same effect, however little it is: only
  // releaseHeldAbsences lets go of it.
  let held = false;
  for (const descriptor of descriptors) {
    // What was seen again is no longer in question. A fact that was removed
    // keeps its nomination: it says which sync found out.
    await nominateFacts(
      db,
      descriptor,
      {
        existenceState: "LIVE",
        absenceNominationState: { not: "NONE" },
        OR: [
          { lastSeenFullSyncRunId: input.epochId },
          { existenceRequestGen: { gt: input.fenceGeneration } },
        ],
      },
      NOT_NOMINATED,
    );
    const liveCount = await countFacts(db, descriptor, {
      existenceState: "LIVE",
    });
    const count = await countFacts(db, descriptor, missing);
    candidateCount += count;
    held ||=
      (count >= breaker.absoluteCount &&
        Math.floor((count * 10_000) / liveCount) >= breaker.proportionBps) ||
      (await countFacts(db, descriptor, {
        ...missing,
        absenceNominationState: "CIRCUIT_BREAKER_HELD",
      })) > 0;
  }

  const thisSync = {
    absenceCandidateEpochId: input.epochId,
    absenceCandidateGeneration: input.fenceGeneration,
  };
  for (const descriptor of descriptors) {
    if (!held) {
      nominatedCount += await nominateFacts(db, descriptor, missing, {
        ...thisSync,
        absenceNominationState: "CANDIDATE",
      });
      continue;
    }
    // What is held already keeps the sync that first missed it.
    await nominateFacts(
      db,
      descriptor,
      { ...missing, absenceNominationState: { not: "CIRCUIT_BREAKER_HELD" } },
      { ...thisSync, absenceNominationState: "CIRCUIT_BREAKER_HELD" },
    );
    circuitBreakerHeldCount += await countFacts(db, descriptor, missing);
  }

  return {
    candidateCount,
    nominatedCount,
    circuitBreakerHeldCount,
    // The flag is default off, so nomination alone never certifies deletion
    // reconciliation as healthy.
    deletionReconciliationHealthy: false,
  };
}

export async function confirmAbsenceCandidates(input: {
  authority: TenantAuthority;
  identities: readonly CanonicalFactIdentity[];
  confirm: (
    identity: CanonicalFactIdentity,
  ) => Promise<"LIVE" | "ABSENT" | "FAILED">;
  /** Returns how many were stored, if not all. The others stay candidates. */
  applyConfirmedAbsence: (
    identities: readonly CanonicalFactIdentity[],
  ) => Promise<number | void>;
  tombstoneGate?: () => boolean;
}): Promise<{
  live: number;
  tombstoned: number;
  failed: number;
  heldByFlag: number;
}> {
  const gate = input.tombstoneGate ?? featureFlags.pr5AbsenceTombstone;
  const output = { live: 0, tombstoned: 0, failed: 0, heldByFlag: 0 };
  const live: CanonicalFactIdentity[] = [];
  const absent: CanonicalFactIdentity[] = [];
  for (const identity of input.identities) {
    const result = await input.confirm(identity);
    if (result === "FAILED") output.failed += 1;
    else (result === "LIVE" ? live : absent).push(identity);
  }
  await clearNominations(createTenantDb(input.authority), live);
  output.live = live.length;
  if (absent.length === 0) return output;
  // Required server-side check immediately before the destructive canonical
  // transition. The default implementation reads the runtime kill switch.
  if (!gate()) return { ...output, heldByFlag: absent.length };
  const stored = await input.applyConfirmedAbsence(absent);
  output.tombstoned = stored ?? absent.length;
  output.failed += absent.length - output.tombstoned;
  return output;
}
