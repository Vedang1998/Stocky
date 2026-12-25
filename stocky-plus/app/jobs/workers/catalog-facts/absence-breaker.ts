import {
  readCatalogCounts,
  type CatalogAdminReadClient,
} from "../../../lib/catalog-facts/admin-read";
import { getControlPlanePrisma } from "../../../sync/control-plane-db.server";
import type { TenantAuthority } from "../../../tenant/authority.server";
import type { createTenantDb } from "../../../tenant/tenant-db.server";
import {
  DEFAULT_ABSENCE_BREAKER_ABSOLUTE_COUNT,
  DOMAIN_FACTS,
  countFacts,
  loadFactPage,
  nominateFacts,
  type PresenceAuthorityDomain,
} from "./absence";

/**
 * How long after the end of the first sync the second one has to begin. Two
 * that were pressed one after the other could both fall into the same fault at
 * Shopify.
 */
export const BREAKER_SYNCS_APART_MS = 60 * 60_000;

const HELD = {
  existenceState: "LIVE",
  absenceNominationState: "CIRCUIT_BREAKER_HELD",
} as const;

type ReleaseInput = {
  authority: TenantAuthority;
  admin: CatalogAdminReadClient;
  domain: PresenceAuthorityDomain;
  epochId: string;
  fenceGeneration: bigint;
  breakerAbsoluteCount?: number;
};

/**
 * Lets go of what the breaker holds, once a second complete sync has missed it
 * as well and the counts agree that it is gone. It is then asked for
 * by id like any other candidate. Until all of that is so, it stays listed and
 * the sync status says so. When the second sync found nearly all of it again,
 * what is left is no more than the breaker lets through on any day, and the
 * counts are not needed.
 */
export async function releaseHeldAbsences(
  input: ReleaseInput,
  db: ReturnType<typeof createTenantDb>,
): Promise<void> {
  const prisma = getControlPlanePrisma();
  const { shopId } = input.authority;
  const sync = await prisma.syncRun.findFirst({
    where: { id: input.epochId, shopId, status: "SUCCEEDED" },
  });
  if (!sync?.fenceAt) return;
  const holding = await syncsThatHold(input, db);
  if (holding.length === 0) return;
  const complete = await prisma.syncRun.findMany({
    where: { id: { in: holding }, shopId, status: "SUCCEEDED" },
    select: { id: true, completedAt: true },
  });

  // A sync that stopped after it had held them is no first sync, and never will
  // be one. This one takes its place.
  const incomplete = holding.filter(
    (id) => !complete.some((first) => first.id === id),
  );
  if (incomplete.length > 0) {
    for (const descriptor of DOMAIN_FACTS[input.domain]) {
      await nominateFacts(
        db,
        descriptor,
        { ...HELD, absenceCandidateEpochId: { in: incomplete } },
        {
          absenceNominationState: "CIRCUIT_BREAKER_HELD",
          absenceCandidateEpochId: input.epochId,
          absenceCandidateGeneration: input.fenceGeneration,
        },
      );
    }
  }

  const latestEnd = sync.fenceAt.getTime() - BREAKER_SYNCS_APART_MS;
  const firstSyncs = complete
    .filter(({ completedAt }) => completedAt && +completedAt <= latestEnd)
    .map(({ id }) => id);
  if (firstSyncs.length === 0) return;

  const held = { ...HELD, absenceCandidateEpochId: { in: firstSyncs } };
  const missing: Record<string, number> = {};
  for (const descriptor of DOMAIN_FACTS[input.domain]) {
    missing[descriptor.resourceKind] = await countFacts(db, descriptor, held);
  }
  const limit =
    input.breakerAbsoluteCount ?? DEFAULT_ABSENCE_BREAKER_ABSOLUTE_COUNT;
  let counts: Counts | null = null;
  if (Object.values(missing).some((count) => count >= limit)) {
    counts =
      input.domain === "inventory_levels"
        ? await countLevels(input, db, { ...sync, fenceAt: sync.fenceAt })
        : await countResources(input, db);
    if (!counts || !isExplainedBy(missing, counts)) return;
  }

  await prisma.dataIssue.create({
    data: {
      shopId,
      syncRunId: input.epochId,
      reasonCode: "CATALOG_BULK_DELETION_RELEASED",
      severity: "WARNING",
      status: "RESOLVED",
      resolvedAt: new Date(),
      externalResourceType: input.domain,
      redactedEvidence: {
        missing,
        counts,
        firstMissedBySyncs: firstSyncs,
      },
    },
  });
  for (const descriptor of DOMAIN_FACTS[input.domain]) {
    await nominateFacts(db, descriptor, held, {
      absenceNominationState: "CANDIDATE",
      absenceCandidateEpochId: input.epochId,
      absenceCandidateGeneration: input.fenceGeneration,
    });
  }
}

/** The syncs before this one that first missed what is held. */
async function syncsThatHold(
  input: ReleaseInput,
  db: ReturnType<typeof createTenantDb>,
): Promise<string[]> {
  const found = new Set<string>();
  for (const descriptor of DOMAIN_FACTS[input.domain]) {
    for (;;) {
      const [row] = await loadFactPage(
        db,
        descriptor,
        {
          ...HELD,
          absenceCandidateEpochId: { notIn: [input.epochId, ...found] },
        },
        1,
      );
      if (!row?.absenceCandidateEpochId) break;
      found.add(row.absenceCandidateEpochId);
    }
  }
  return [...found];
}

/** What ProPo would be left with of a kind, beside what Shopify has of it. */
type Counts = Record<string, { inProPo: number; inShopify: number }>;

/** Products, variants, items or locations, beside Shopify's own counts. */
async function countResources(
  input: ReleaseInput,
  db: ReturnType<typeof createTenantDb>,
): Promise<Counts | null> {
  const shopify = await readCatalogCounts(input.admin);
  if (!shopify) return null;
  const inShopify: Record<string, number> = {
    Location: shopify.locations,
    Product: shopify.products,
    ProductVariant: shopify.variants,
    // Every variant has one inventory item.
    InventoryItem: shopify.variants,
  };
  const counts: Counts = {};
  for (const descriptor of DOMAIN_FACTS[input.domain]) {
    counts[descriptor.resourceKind] = {
      inProPo: await countFacts(db, descriptor, {
        existenceState: "LIVE",
        absenceNominationState: "NONE",
      }),
      inShopify: inShopify[descriptor.resourceKind]!,
    };
  }
  return counts;
}

/**
 * Shopify does not count stock levels, so nothing independent of the export can
 * say how many there are. What can be checked is that the export had every
 * inventory item, by Shopify's count of variants, and that ProPo took in every
 * level the export had. The export is hours old by now on a large store, so
 * only what it saw is compared with it, and items created since are left out.
 * That a level is gone is decided by the read by id that follows.
 */
async function countLevels(
  input: ReleaseInput,
  db: ReturnType<typeof createTenantDb>,
  sync: {
    fenceAt: Date;
    bulkObjectCount: string | null;
    bulkRootObjectCount: string | null;
  },
): Promise<Counts | null> {
  const shopify = await readCatalogCounts(input.admin);
  if (!shopify || !sync.bulkObjectCount || !sync.bulkRootObjectCount) {
    return null;
  }
  const itemsExported = Number(sync.bulkRootObjectCount);
  const itemsSince = await db.shopifyInventoryItemFact.count({
    where: {
      existenceState: "LIVE",
      shopifyCreatedAt: { gte: sync.fenceAt },
    },
  });
  return {
    InventoryItem: {
      inProPo: itemsExported,
      // Fewer than the export had is what was deleted since.
      inShopify: Math.max(itemsExported, shopify.variants - itemsSince),
    },
    InventoryLevel: {
      inProPo: await db.shopifyInventoryLevelFact.count({
        where: { lastSeenFullSyncRunId: input.epochId },
      }),
      inShopify: Number(sync.bulkObjectCount) - itemsExported,
    },
  };
}

/**
 * Whether Shopify has about as many of each kind as would be left. A store goes
 * on changing between the sync and the count, so a tenth of what is missing may
 * differ. An item that the export lacks counts as one missing level.
 */
function isExplainedBy(
  missing: Record<string, number>,
  counts: Counts,
): boolean {
  return Object.entries(counts).every(([kind, { inProPo, inShopify }]) => {
    const count = missing[kind] ?? missing.InventoryLevel!;
    return count === 0 || Math.abs(inShopify - inProPo) * 10 <= count;
  });
}
