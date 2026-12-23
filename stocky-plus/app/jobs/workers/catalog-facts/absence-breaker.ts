import {
  readCatalogCounts,
  type CatalogAdminReadClient,
} from "../../../lib/catalog-facts/admin-read";
import { getControlPlanePrisma } from "../../../sync/control-plane-db.server";
import type { TenantAuthority } from "../../../tenant/authority.server";
import type { createTenantDb } from "../../../tenant/tenant-db.server";
import {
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
};

/**
 * Lets go of what the breaker holds, once a second complete sync has missed it
 * as well and Shopify's own count agrees that it is gone. It is then asked for
 * by id like any other candidate. Until all of that is so, it stays listed and
 * the sync status says so.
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
  const firstSyncs = await prisma.syncRun.findMany({
    where: {
      id: { in: await syncsThatHold(input, db) },
      shopId,
      status: "SUCCEEDED",
      completedAt: {
        lte: new Date(sync.fenceAt.getTime() - BREAKER_SYNCS_APART_MS),
      },
    },
    select: { id: true },
  });
  if (firstSyncs.length === 0) return;

  const held = {
    ...HELD,
    absenceCandidateEpochId: { in: firstSyncs.map(({ id }) => id) },
  };
  const missing: Record<string, number> = {};
  const left: Record<string, number> = {};
  for (const descriptor of DOMAIN_FACTS[input.domain]) {
    const kind = descriptor.resourceKind;
    missing[kind] = await countFacts(db, descriptor, held);
    left[kind] = await countFacts(db, descriptor, {
      existenceState: "LIVE",
      absenceNominationState: "NONE",
    });
  }
  const inShopify = await countInShopify(input, sync);
  if (!inShopify || !isExplainedBy(missing, left, inShopify)) return;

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
        left,
        inShopify,
        firstMissedBySyncs: firstSyncs.map(({ id }) => id),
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

/**
 * Shopify's own count of each kind of the domain. It has none for stock levels:
 * there it is what the export says it holds, and an inventory item that the
 * export lacks counts as a level that Shopify still has.
 */
async function countInShopify(
  input: ReleaseInput,
  sync: {
    bulkObjectCount: string | null;
    bulkRootObjectCount: string | null;
  },
): Promise<Record<string, number> | null> {
  const counts = await readCatalogCounts(input.admin);
  if (!counts) return null;
  if (input.domain === "inventory_levels") {
    if (!sync.bulkObjectCount || !sync.bulkRootObjectCount) return null;
    const items = Number(sync.bulkRootObjectCount);
    return {
      InventoryLevel:
        Number(sync.bulkObjectCount) -
        items +
        Math.max(0, counts.variants - items),
    };
  }
  return input.domain === "locations"
    ? { Location: counts.locations }
    : {
        Product: counts.products,
        ProductVariant: counts.variants,
        // Every variant has one inventory item.
        InventoryItem: counts.variants,
      };
}

/**
 * Whether Shopify has about as many of each kind as would be left. A store goes
 * on changing between the sync and the count, so a tenth of what is missing may
 * differ.
 */
function isExplainedBy(
  missing: Record<string, number>,
  left: Record<string, number>,
  inShopify: Record<string, number>,
): boolean {
  return Object.entries(missing).every(
    ([kind, count]) =>
      count === 0 || Math.abs(inShopify[kind]! - left[kind]!) * 10 <= count,
  );
}
