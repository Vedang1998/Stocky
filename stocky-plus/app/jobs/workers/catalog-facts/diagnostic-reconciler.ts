import type { TenantAuthority } from "../../../tenant/authority.server";
import { createTenantDb } from "../../../tenant/tenant-db.server";
import { featureFlags } from "../../../lib/feature-flags.server";
import {
  computeSyncHealth,
  type CatalogHealthEvidence,
} from "../../../sync/health.server";
import { getControlPlanePrisma } from "../../../sync/control-plane-db.server";
import type { PresenceAuthorityDomain } from "./absence";

type FactStateGroup = {
  existenceState: string;
  compatibilityProjectionState: string;
  absenceNominationState: string;
  attributeFreshnessState: string;
  existenceDiagnosticState: string | null;
  _count: { _all: number; availableQuantity?: number };
};

const FACT_STATE_COLUMNS = [
  "existenceState",
  "compatibilityProjectionState",
  "absenceNominationState",
  "attributeFreshnessState",
  "existenceDiagnosticState",
] as const;

/**
 * How many facts of a domain are in each combination of states. Every number
 * in the evidence comes out of this one read of each table, because at 750,000
 * stock levels a separate count for each number takes seconds.
 */
async function readFactStateGroups(
  db: ReturnType<typeof createTenantDb>,
  domain: PresenceAuthorityDomain,
): Promise<FactStateGroup[]> {
  const args = { by: [...FACT_STATE_COLUMNS], _count: { _all: true } };
  switch (domain) {
    case "catalog":
      return [
        ...(await db.shopifyProductFact.groupBy(args)),
        ...(await db.shopifyVariantFact.groupBy(args)),
        ...(await db.shopifyInventoryItemFact.groupBy(args)),
      ];
    case "locations":
      return db.shopifyLocationFact.groupBy(args);
    case "inventory_levels":
      return db.shopifyInventoryLevelFact.groupBy({
        ...args,
        _count: { _all: true, availableQuantity: true },
      });
  }
}

export async function readCatalogHealthEvidence(
  authority: TenantAuthority,
  domain: PresenceAuthorityDomain,
): Promise<CatalogHealthEvidence> {
  const groups = await readFactStateGroups(createTenantDb(authority), domain);
  const countWhere = (matches: (group: FactStateGroup) => boolean) =>
    groups.reduce(
      (sum, group) => (matches(group) ? sum + group._count._all : sum),
      0,
    );
  const projectionPendingCount = countWhere(
    (group) => group.compatibilityProjectionState === "PROJECTION_PENDING",
  );
  const projectionFailedCount = countWhere(
    (group) => group.compatibilityProjectionState === "DEGRADED",
  );
  const absenceCandidateCount = countWhere(
    (group) =>
      group.existenceState === "LIVE" &&
      group.absenceNominationState !== "NONE",
  );
  const freshnessDegradedCount = countWhere(
    (group) => group.attributeFreshnessState === "DEGRADED",
  );
  const diagnosticCount = countWhere(
    (group) => group.existenceDiagnosticState !== null,
  );
  const unknownAuthoritativeQuantityCount = groups.reduce(
    (sum, { existenceState, _count: { _all, availableQuantity } }) =>
      existenceState === "LIVE" && availableQuantity !== undefined
        ? sum + _all - availableQuantity
        : sum,
    0,
  );

  const control = getControlPlanePrisma();
  const latest = await control.syncRun.findFirst({
    where: { shopId: authority.shopId, syncDomain: domain },
    orderBy: { createdAt: "desc" },
    select: { status: true },
  });
  const incompleteIngestionCount =
    latest?.status === "PARTIAL_FAILURE" ||
    latest?.status === "FAILED" ||
    latest?.status === "CANCELLED"
      ? 1
      : 0;
  const flagHeld =
    latest?.status === "SUCCEEDED" && !featureFlags.pr5AbsenceTombstone()
      ? 1
      : 0;

  return {
    incompleteIngestionCount,
    unknownAuthoritativeQuantityCount,
    projectionPendingCount,
    projectionFailedCount,
    absenceCandidateCount,
    absenceUncertaintyCount: absenceCandidateCount + flagHeld,
    reconcileUncertaintyCount: freshnessDegradedCount + diagnosticCount,
  };
}

const ISSUE_MAP: Array<{
  key: keyof CatalogHealthEvidence;
  reasonCode: string;
}> = [
  {
    key: "incompleteIngestionCount",
    reasonCode: "CATALOG_INGESTION_INCOMPLETE",
  },
  {
    key: "unknownAuthoritativeQuantityCount",
    reasonCode: "CATALOG_AUTHORITATIVE_QUANTITY_UNKNOWN",
  },
  {
    key: "projectionPendingCount",
    reasonCode: "COMPATIBILITY_PROJECTION_PENDING",
  },
  {
    key: "projectionFailedCount",
    reasonCode: "COMPATIBILITY_PROJECTION_FAILED",
  },
  {
    key: "absenceUncertaintyCount",
    reasonCode: "CATALOG_ABSENCE_RECONCILIATION_UNCERTAIN",
  },
  {
    key: "reconcileUncertaintyCount",
    reasonCode: "CATALOG_RECONCILE_UNCERTAIN",
  },
];

export async function reconcileCatalogDiagnostics(
  authority: TenantAuthority,
  domain: PresenceAuthorityDomain,
): Promise<{
  evidence: CatalogHealthEvidence;
  healthState: string;
}> {
  const evidence = await readCatalogHealthEvidence(authority, domain);
  const prisma = getControlPlanePrisma();
  for (const issue of ISSUE_MAP) {
    const count = evidence[issue.key];
    const open = await prisma.dataIssue.findFirst({
      where: {
        shopId: authority.shopId,
        reasonCode: issue.reasonCode,
        externalResourceType: domain,
        status: "OPEN",
      },
      orderBy: { detectedAt: "asc" },
    });
    if (count > 0 && !open) {
      await prisma.dataIssue.create({
        data: {
          shopId: authority.shopId,
          status: "OPEN",
          severity: "ERROR",
          reasonCode: issue.reasonCode,
          externalResourceType: domain,
          redactedEvidence: { affectedFactCount: count },
        },
      });
    } else if (count > 0 && open) {
      await prisma.dataIssue.update({
        where: { id: open.id },
        data: { redactedEvidence: { affectedFactCount: count } },
      });
    } else if (count === 0) {
      await prisma.dataIssue.updateMany({
        where: {
          shopId: authority.shopId,
          reasonCode: issue.reasonCode,
          externalResourceType: domain,
          status: "OPEN",
        },
        data: { status: "RESOLVED", resolvedAt: new Date() },
      });
    }
  }
  const health = await computeSyncHealth(authority.shopId, domain, {
    catalogEvidence: evidence,
  });
  return { evidence, healthState: health.state };
}
