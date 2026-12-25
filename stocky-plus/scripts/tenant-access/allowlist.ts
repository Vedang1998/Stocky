/**
 * Exact-file approved exceptions for Phase 1 PR 2 tenant-access architecture audit.
 * Directory-wide and wildcard paths are rejected by the scanner.
 */

export type ExceptionCategory =
  | "raw_prisma_construction"
  | "restricted_bootstrap"
  | "tenant_bound_access"
  | "pr1_maintenance_backfill"
  | "pr1_compatibility_indexes"
  | "pr3_database_enforcement"
  | "pr4_sync_control_plane"
  | "migration_tests"
  | "dev_seed";

export type AccessException = {
  id: string;
  /** Exact relative path — never a directory glob. */
  path: string;
  category: ExceptionCategory;
  reason: string;
  permittedModelsOrOperations: string[];
  productionRuntime: "yes" | "no" | "maintenance_only";
  owner: string;
  expirationPhaseOrRemovalCondition: string;
};

const BACKFILL_FILES = [
  "scripts/tenant-backfill/apply-lock.ts",
  "scripts/tenant-backfill/boundaries.ts",
  "scripts/tenant-backfill/checksum.ts",
  "scripts/tenant-backfill/cli.ts",
  "scripts/tenant-backfill/diagnose.ts",
  "scripts/tenant-backfill/engine.ts",
  "scripts/tenant-backfill/evidence-budget.ts",
  "scripts/tenant-backfill/reason-codes.ts",
  "scripts/tenant-backfill/starting-snapshot.ts",
  "scripts/tenant-backfill/status.ts",
  "scripts/tenant-backfill/subject-evidence.ts",
  "scripts/tenant-backfill/subject-manifest.ts",
  "scripts/tenant-backfill/tables.ts",
  "scripts/tenant-backfill/tests/helpers.ts",
  "scripts/tenant-backfill/tests/affected-row-concurrency.migration.test.ts",
  "scripts/tenant-backfill/tests/allowlist.migration.test.ts",
  "scripts/tenant-backfill/tests/apply-lock.migration.test.ts",
  "scripts/tenant-backfill/tests/batch-atomicity.migration.test.ts",
  "scripts/tenant-backfill/tests/cross-domain-blocking.migration.test.ts",
  "scripts/tenant-backfill/tests/dataset-boundaries.migration.test.ts",
  "scripts/tenant-backfill/tests/detection-history.migration.test.ts",
  "scripts/tenant-backfill/tests/domain-evidence.migration.test.ts",
  "scripts/tenant-backfill/tests/domain-normalization.unit.test.ts",
  "scripts/tenant-backfill/tests/dry-run-apply-equivalence.migration.test.ts",
  "scripts/tenant-backfill/tests/engine-races.migration.test.ts",
  "scripts/tenant-backfill/tests/issue-reopen-counts.migration.test.ts",
  "scripts/tenant-backfill/tests/resume-before-counts.migration.test.ts",
  "scripts/tenant-backfill/tests/snapshot-readonly.migration.test.ts",
  "scripts/tenant-backfill/tests/snapshot-timeout.unit.test.ts",
  "scripts/tenant-backfill/tests/subject-evidence.migration.test.ts",
  "scripts/tenant-backfill/tests/subject-memory.migration.test.ts",
  "scripts/tenant-backfill/tests/tenant-expansion.migration.test.ts",
] as const;

const INDEX_FILES = [
  "scripts/tenant-indexes/apply.ts",
  "scripts/tenant-indexes/classify.ts",
  "scripts/tenant-indexes/cli.ts",
  "scripts/tenant-indexes/connection.ts",
  "scripts/tenant-indexes/drift-lib.ts",
  "scripts/tenant-indexes/drift.ts",
  "scripts/tenant-indexes/inspect.ts",
  "scripts/tenant-indexes/manifest.ts",
  "scripts/tenant-indexes/plan.ts",
  "scripts/tenant-indexes/timeouts.ts",
  "scripts/tenant-indexes/verify.ts",
  "scripts/tenant-indexes/tests/classify.unit.test.ts",
  "scripts/tenant-indexes/tests/drift-redaction.unit.test.ts",
  "scripts/tenant-indexes/tests/indexes.migration.test.ts",
  "scripts/tenant-indexes/tests/maintenance-url.unit.test.ts",
  "scripts/tenant-indexes/tests/schema-drift.migration.test.ts",
  "scripts/tenant-indexes/tests/timeouts.unit.test.ts",
] as const;

const TEST_FILES = [
  "app/tenant/__tests__/helpers.ts",
  "app/tenant/__tests__/authority.test.ts",
  "app/tenant/__tests__/bootstrap.test.ts",
  "app/tenant/__tests__/job-envelope.test.ts",
  "app/tenant/__tests__/tenant-db.test.ts",
  "app/tenant/__tests__/nullable-ownership.test.ts",
  "app/tenant/__tests__/relation-isolation.test.ts",
  "app/tenant/__tests__/nested-writes.test.ts",
  "app/tenant/__tests__/nested-selector-auth.test.ts",
  "app/tenant/__tests__/legacy-normalization.test.ts",
  "app/tenant/__tests__/partial-select-update.test.ts",
  "app/tenant/__tests__/write-atomicity.test.ts",
  "app/tenant/__tests__/client-hints.test.ts",
  "app/tenant/__tests__/large-payload-hints.test.ts",
  "app/tenant/__tests__/queue-redis.test.ts",
  "app/tenant/__tests__/top-level-unique-selectors.test.ts",
  "app/tenant/__tests__/tenant-scope-scale.test.ts",
  "app/tenant/__tests__/mixed-relation-ownership.test.ts",
  "app/tenant/__tests__/connect-or-create-merge.test.ts",
  "app/tenant/__tests__/normalization-consistency.test.ts",
  "app/tenant/__tests__/lead-time-partial-select.test.ts",
  "app/tenant/__tests__/client-hint-byte-limits.test.ts",
  "app/tenant/__tests__/legacy-evidence-overflow.test.ts",
  "app/tenant/__tests__/tenant-bearing-unique-selectors.test.ts",
  "app/tenant/__tests__/legacy-normalization-equivalence.test.ts",
  "app/tenant/__tests__/legacy-normalization-bulk-mutations.test.ts",
  "app/tenant/__tests__/legacy-normalization-relations.test.ts",
  "app/tenant/__tests__/legacy-unique-selector-resolution.test.ts",
  "app/tenant/__tests__/legacy-normalization-candidate-superset.test.ts",
  "app/tenant/__tests__/legacy-overflow-operation-matrix.test.ts",
  "app/tenant/__tests__/db-isolation/helpers.ts",
  "app/tenant/__tests__/db-isolation/isolation.test.ts",
  "app/tenant/__tests__/db-isolation/worker-surfaces.test.ts",
  "scripts/tenant-access/__tests__/authority-issuer-scanner.test.ts",
  "app/tenant/__tests__/pr5-f2c-compatibility-projection.test.ts",
  "app/tenant/__tests__/compound-shopid-upsert.test.ts",
  "app/tenant/__tests__/pos-tenant.test.ts",
  "app/tenant/__tests__/admin-inventory-lookup.test.ts",
  "app/tenant/__tests__/sync-status-reader.test.ts",
  "app/tenant/__tests__/label-products.test.ts",
  "app/tenant/__tests__/db-isolation/replenishment-planning.test.ts",
  "app/tenant/__tests__/db-isolation/analytics-sales.test.ts",
  "app/tenant/__tests__/db-isolation/report-reads.test.ts",
  "app/tenant/__tests__/db-isolation/purchasing-ledger.test.ts",
  "app/tenant/__tests__/db-isolation/pos-receiving.test.ts",
  "app/tenant/__tests__/db-isolation/purchasing-receiving.test.ts",
  "app/tenant/__tests__/db-isolation/purchasing-screens.test.ts",
  "app/tenant/__tests__/db-isolation/purchasing-supplier-screens.test.ts",
  "app/tenant/__tests__/db-isolation/replenishment-worksheet.test.ts",
  "app/tenant/__tests__/db-isolation/daily-stock-snapshots.test.ts",
  "app/tenant/__tests__/db-isolation/daily-stock-history-changes.test.ts",
  "app/tenant/__tests__/db-isolation/first-install-race.test.ts",
  "app/tenant/__tests__/db-isolation/plan-limits.test.ts",
  "app/tenant/__tests__/db-isolation/stocky-import.test.ts",
  "app/tenant/__tests__/where-relation-filters.test.ts",
] as const;

const ENFORCEMENT_FILES = [
  "scripts/tenant-enforcement/apply.ts",
  "scripts/tenant-enforcement/cli.ts",
  "scripts/tenant-enforcement/connection.ts",
  "scripts/tenant-enforcement/inventory-check.ts",
  "scripts/tenant-enforcement/inventory.ts",
  "scripts/tenant-enforcement/manifest.ts",
  "scripts/tenant-enforcement/preflight.ts",
  "scripts/tenant-enforcement/roles.ts",
  "scripts/tenant-enforcement/sql.ts",
  "scripts/tenant-enforcement/timeouts.ts",
  "scripts/tenant-enforcement/verify.ts",
  "scripts/tenant-enforcement/tests/enforcement.migration.test.ts",
  // PR 3 correction adversarial suites (exact-file exceptions; disposable fixtures only)
  "scripts/tenant-enforcement/tests/helpers.ts",
  "scripts/tenant-enforcement/tests/partial-apply-recovery.test.ts",
  "scripts/tenant-enforcement/tests/write-once-runtime-privileges.test.ts",
  "scripts/tenant-enforcement/tests/populated-concurrency.test.ts",
  "scripts/tenant-enforcement/tests/connected-identity.test.ts",
  "scripts/tenant-enforcement/tests/role-membership.test.ts",
  "scripts/tenant-enforcement/tests/definition-drift.test.ts",
  "scripts/tenant-enforcement/tests/composite-definition-drift.test.ts",
  "scripts/tenant-enforcement/tests/immutability-trigger-drift.test.ts",
  "scripts/tenant-enforcement/tests/exact-privilege-allowlist.test.ts",
  "scripts/tenant-enforcement/tests/runtime-connected-identity-app.test.ts",
  "scripts/tenant-enforcement/tests/default-privilege-drift.test.ts",
  "scripts/tenant-enforcement/tests/verifier-readonly.test.ts",
  "scripts/tenant-enforcement/tests/deadlock-timeout-recovery.test.ts",
  "scripts/tenant-enforcement/tests/sequence-privilege.test.ts",
  "scripts/tenant-enforcement/tests/exact-privilege-complete-matrix.test.ts",
  "scripts/tenant-enforcement/tests/resume-preflight-drift.test.ts",
  "scripts/tenant-enforcement/tests/catalog-qualification.test.ts",
  "scripts/tenant-enforcement/tests/advisory-unlock-failure.test.ts",
  "scripts/tenant-enforcement/tests/pr5-f3-test-helpers.ts",
  "scripts/tenant-enforcement/tests/pr5-f3-absence-confirmation.test.ts",
  "scripts/tenant-enforcement/tests/pr5-f3-inventory-reconcile.test.ts",
  "scripts/tenant-enforcement/tests/pr5-f3-jsonl-checkpoint.test.ts",
  "scripts/tenant-enforcement/tests/pr5-f3-lock-capacity-aw.test.ts",
  "scripts/tenant-enforcement/tests/pr5-f3-new-product-webhooks.test.ts",
  "scripts/tenant-enforcement/tests/pr5-f3-overlap-races.test.ts",
  "scripts/tenant-enforcement/tests/pr5-f3-projection-health.test.ts",
  "scripts/tenant-enforcement/tests/pr5-f3-scale-completeness.test.ts",
  "scripts/tenant-enforcement/tests/pr5-f3-webhook-refetch.test.ts",
  "scripts/tenant-enforcement/tests/large-store-projection.test.ts",
  "scripts/tenant-enforcement/tests/large-store-sync.test.ts",
  "scripts/tenant-enforcement/tests/deleted-products.test.ts",
  "scripts/tenant-enforcement/tests/pr6-a-order-fact-foundation.test.ts",
  "scripts/tenant-enforcement/tests/pr6-d-observation-wait.test.ts",
  "scripts/tenant-enforcement/tests/inventory-operation-ledger.test.ts",
  "scripts/tenant-enforcement/tests/stocktake-transfer-ledger.test.ts",
  "scripts/tenant-enforcement/tests/adjustment-ledger.test.ts",
  "scripts/tenant-enforcement/tests/pos-stocktake-count.test.ts",
  "scripts/tenant-enforcement/tests/stocktake-workflow.test.ts",
  "scripts/tenant-enforcement/tests/pos-transfer-receive.test.ts",
  "scripts/tenant-enforcement/tests/transfer-workflow.test.ts",
  "scripts/tenant-enforcement/tests/stocktake-transfer-ledger-race.test.ts",
  "scripts/tenant-enforcement/tests/transfer-suggestions.test.ts",
  "scripts/tenant-enforcement/tests/unfinished-stock-changes.test.ts",
] as const;

function backfillExceptions(): AccessException[] {
  return BACKFILL_FILES.map((path, i) => ({
    id: `EX-BF-${String(i + 1).padStart(3, "0")}`,
    path,
    category: "pr1_maintenance_backfill" as const,
    reason: "PR 1 ownership backfill / diagnose / status tooling (exact file)",
    permittedModelsOrOperations: [
      "Merchant models for backfill only",
      "TenantBackfill*",
      "Shop",
      "PrismaClient construction / raw SQL in maintenance tooling",
    ],
    productionRuntime: "maintenance_only" as const,
    owner: "phase-1-tenant-ownership",
    expirationPhaseOrRemovalCondition:
      "Retire after operational backfill complete and PR 3 enforcement live (Phase 1 PR 3+)",
  }));
}

function indexExceptions(): AccessException[] {
  return INDEX_FILES.map((path, i) => ({
    id: `EX-IDX-${String(i + 1).padStart(3, "0")}`,
    path,
    category: "pr1_compatibility_indexes" as const,
    reason: "PR 1 compatibility index apply/verify/drift tooling (exact file)",
    permittedModelsOrOperations: [
      "pg Client DDL/inspect",
      "PrismaClient in migration tests",
    ],
    productionRuntime: "maintenance_only" as const,
    owner: "phase-1-tenant-ownership",
    expirationPhaseOrRemovalCondition:
      "Retained as ops tooling until superseded; review at PR 3 RLS cutover",
  }));
}

function enforcementExceptions(): AccessException[] {
  return ENFORCEMENT_FILES.map((path, i) => ({
    id: `EX-ENF-${String(i + 1).padStart(3, "0")}`,
    path,
    category: "pr3_database_enforcement" as const,
    reason:
      "PR 3 database enforcement preflight/roles/RLS/apply/verify tooling (exact file)",
    permittedModelsOrOperations: [
      "pg Client DDL/DCL/inspect",
      "PrismaClient in enforcement migration tests",
      "merchant table catalog metadata only",
    ],
    productionRuntime: "maintenance_only" as const,
    owner: "phase-1-pr3-database-enforcement",
    expirationPhaseOrRemovalCondition:
      "Retained as enforcement ops tooling; production apply remains separately authorized",
  }));
}

function testExceptions(): AccessException[] {
  return TEST_FILES.map((path, i) => ({
    id: `EX-TEST-${String(i + 1).padStart(3, "0")}`,
    path,
    category: "migration_tests" as const,
    reason:
      "PR 2 tenant-access PostgreSQL/Redis integration harness (exact file)",
    permittedModelsOrOperations: [
      "PrismaClient construction for test DB lifecycle",
      "Shop / Session fixture setup",
      "TenantDb exercise of merchant models",
    ],
    productionRuntime: "no" as const,
    owner: "phase-1-pr2-tenant-access",
    expirationPhaseOrRemovalCondition:
      "Retain while PR 2/3 isolation tests require disposable PostgreSQL fixtures",
  }));
}

function syncControlPlaneExceptions(): AccessException[] {
  const files = [
    "app/sync/control-plane-db.server.ts",
    "app/sync/intake.server.ts",
    "app/sync/lifecycle.server.ts",
    "app/sync/replay.server.ts",
    "app/sync/uninstall.server.ts",
    "app/sync/dispatcher.server.ts",
    "app/sync/fair-claim-query.server.ts",
    "app/lib/catalog-facts/ingest/checkpoint.ts",
  ] as const;
  return files.map((path, i) => ({
    id: `EX-SYNC-${String(i + 1).padStart(3, "0")}`,
    path,
    category: "pr4_sync_control_plane" as const,
    reason:
      "Phase 1 PR 4 durable sync control-plane uses dedicated control-plane Prisma + $transaction (not merchant TenantDb)",
    permittedModelsOrOperations: [
      "WebhookDelivery",
      "DurableJob",
      "JobAttempt",
      "DeadLetter",
      "JobReplay",
      "SyncRun",
      "SyncCursor",
      "ReconciliationRun",
      "DataIssue",
      "SyncHealth",
      "Shop lifecycle fields",
      "PrismaClient via DATABASE_CONTROL_PLANE_URL only",
    ],
    productionRuntime: "yes" as const,
    owner: "phase-1-pr4-sync-control-plane",
    expirationPhaseOrRemovalCondition:
      "Retained while durable sync control-plane remains the DB system of record for intake/dispatch",
  }));
}

export const ACCESS_EXCEPTIONS: AccessException[] = [
  {
    id: "EX-RAW-002",
    path: "app/db/runtime-identity.server.ts",
    category: "raw_prisma_construction",
    reason:
      "Shared runtime connected-identity verification (F-PR3C-01); constructs verified Prisma clients and runs catalog identity queries before merchant processing",
    permittedModelsOrOperations: [
      "PrismaClient construction for verified runtime init",
      "Catalog-only $queryRawUnsafe for role/identity assertions (no merchant row access)",
    ],
    productionRuntime: "yes",
    owner: "platform-db",
    expirationPhaseOrRemovalCondition:
      "Retained while application runtime must fail closed on privileged connected identity",
  },
  {
    id: "EX-BOOT-001",
    path: "app/tenant/bootstrap.server.ts",
    category: "restricted_bootstrap",
    reason: "Session + Shop bootstrap and session-storage adapter",
    permittedModelsOrOperations: ["Session", "Shop", "PrismaSessionStorage"],
    productionRuntime: "yes",
    owner: "phase-1-pr2-tenant-access",
    expirationPhaseOrRemovalCondition:
      "Review if bootstrap needs expansion; must never gain merchant delegates",
  },
  {
    id: "EX-TDB-001",
    path: "app/tenant/tenant-db.server.ts",
    category: "tenant_bound_access",
    reason: "Tenant-bound DB contract wraps raw client; never returns it to callers",
    permittedModelsOrOperations: [
      "All 49 merchant-owned models via scoped delegates",
    ],
    productionRuntime: "yes",
    owner: "phase-1-pr2-tenant-access",
    expirationPhaseOrRemovalCondition:
      "Core PR 2 contract — retained until superseded by equivalent enforcement",
  },
  {
    id: "EX-TDB-002",
    path: "app/tenant/db-context.server.ts",
    category: "tenant_bound_access",
    reason:
      "Transaction-local tenant context setter (set_config is_local=true) for RLS",
    permittedModelsOrOperations: [
      "set_config / current_setting on transaction client only",
      "No merchant-table DML",
    ],
    productionRuntime: "yes",
    owner: "phase-1-pr3-database-enforcement",
    expirationPhaseOrRemovalCondition:
      "Core PR 3 context contract — retained with TenantDb",
  },
  {
    id: "EX-SEED-001",
    path: "prisma/seed.ts",
    category: "dev_seed",
    reason: "Development seed creates Shop/ShopSettings/Supplier for local demos",
    permittedModelsOrOperations: ["Shop", "ShopSettings", "Supplier"],
    productionRuntime: "no",
    owner: "devex",
    expirationPhaseOrRemovalCondition:
      "Replace with tenant-bound seed helper before any shared staging seed",
  },
  {
    id: "EX-SYNC-TEST-001",
    path: "app/sync/__tests__/sync-control-plane.integration.test.ts",
    category: "migration_tests",
    reason:
      "PR 4 sync control-plane disposable PostgreSQL/Redis integration harness",
    permittedModelsOrOperations: [
      "PrismaClient construction for test DB lifecycle",
      "Shop / Session fixture setup",
      "Control-plane table exercise",
      "Restricted-role grant verification via raw SQL",
    ],
    productionRuntime: "no",
    owner: "phase-1-pr4-sync-control-plane",
    expirationPhaseOrRemovalCondition:
      "Retain while PR 4 sync-integration suite requires disposable fixtures",
  },
  {
    id: "EX-SYNC-TEST-002",
    path: "app/sync/__tests__/sync-exactly-once.test.ts",
    category: "migration_tests",
    reason: "PR 4 D-043 F-PR4-01 exactly-once disposable harness",
    permittedModelsOrOperations: [
      "PrismaClient construction for test DB lifecycle",
      "SyncApplicationReceipt / SalesDailyAggregate fixture assertions",
      "TRUNCATE via raw SQL in beforeEach",
    ],
    productionRuntime: "no",
    owner: "phase-1-pr4-sync-control-plane",
    expirationPhaseOrRemovalCondition:
      "Retain while PR 4 correction suite requires disposable fixtures",
  },
  {
    id: "EX-SYNC-TEST-003",
    path: "app/sync/__tests__/sync-dispatch-recovery.test.ts",
    category: "migration_tests",
    reason: "PR 4 D-043 F-PR4-02 dispatch recovery disposable harness",
    permittedModelsOrOperations: [
      "PrismaClient construction for test DB lifecycle",
      "TRUNCATE via raw SQL in beforeEach",
    ],
    productionRuntime: "no",
    owner: "phase-1-pr4-sync-control-plane",
    expirationPhaseOrRemovalCondition:
      "Retain while PR 4 correction suite requires disposable fixtures",
  },
  {
    id: "EX-SYNC-TEST-004",
    path: "app/sync/__tests__/sync-uninstall.test.ts",
    category: "migration_tests",
    reason: "PR 4 D-043 F-PR4-03 uninstall disposable harness",
    permittedModelsOrOperations: [
      "PrismaClient construction for test DB lifecycle",
      "TRUNCATE via raw SQL in beforeEach",
    ],
    productionRuntime: "no",
    owner: "phase-1-pr4-sync-control-plane",
    expirationPhaseOrRemovalCondition:
      "Retain while PR 4 correction suite requires disposable fixtures",
  },
  {
    id: "EX-SYNC-TEST-RETIRED-ABC-JOBS-001",
    path: "app/sync/__tests__/retired-abc-jobs.test.ts",
    category: "migration_tests",
    reason:
      "Seeds DurableJob rows of the retired ABC type for two-role assertions on the disposable PostgreSQL harness",
    permittedModelsOrOperations: [
      "PrismaClient construction for test DB lifecycle",
      "TRUNCATE via raw SQL in beforeEach",
    ],
    productionRuntime: "no",
    owner: "phase-1-pr4-sync-control-plane",
    expirationPhaseOrRemovalCondition:
      "Remove together with cancelRetiredAbcJobs",
  },
  {
    id: "EX-SYNC-TEST-REINSTALL-FIRST-REQUEST-001",
    path: "app/sync/__tests__/reinstall-first-request.test.ts",
    category: "migration_tests",
    reason:
      "Issue #123 reinstall first-request regression test on the disposable PostgreSQL harness with row-level security",
    permittedModelsOrOperations: [
      "PrismaClient construction for test DB lifecycle",
      "Shop, ShopSettings and Supplier fixtures for one test shop",
    ],
    productionRuntime: "no",
    owner: "phase-1-pr4-sync-control-plane",
    expirationPhaseOrRemovalCondition:
      "Retain while the sync-integration suite requires disposable fixtures",
  },
  {
    id: "EX-SYNC-TEST-REINSTALL-PLAN-SNAPSHOT-001",
    path: "app/sync/__tests__/reinstall-plan-snapshot.test.ts",
    category: "migration_tests",
    reason:
      "Security round 8 regression test: a stored plan snapshot must not survive uninstall and reinstall, on the disposable PostgreSQL harness with row-level security",
    permittedModelsOrOperations: [
      "PrismaClient construction for test DB lifecycle",
      "Shop, ShopSettings, Session and WebhookDelivery fixtures for one test shop",
    ],
    productionRuntime: "no",
    owner: "phase-1-pr4-sync-control-plane",
    expirationPhaseOrRemovalCondition:
      "Retain while the sync-integration suite requires disposable fixtures",
  },
  {
    id: "EX-SYNC-TEST-SUBSCRIPTION-WEBHOOK-PLAN-001",
    path: "app/sync/__tests__/subscription-webhook-plan.test.ts",
    category: "migration_tests",
    reason:
      "BIL-02 regression test: an app_subscriptions/update delivery must rewrite the stored plan from Shopify, on the disposable PostgreSQL harness with row-level security",
    permittedModelsOrOperations: [
      "PrismaClient construction for test DB lifecycle",
      "Shop and ShopSettings fixtures for one test shop",
    ],
    productionRuntime: "no",
    owner: "phase-1-pr4-sync-control-plane",
    expirationPhaseOrRemovalCondition:
      "Retain while the sync-integration suite requires disposable fixtures",
  },
  {
    id: "EX-SYNC-TEST-DISPATCH-ACK-RACE-001",
    path: "app/sync/__tests__/dispatch-ack-race.test.ts",
    category: "migration_tests",
    reason:
      "Issue #122 early-delivery and stranded-job regression test on the disposable PostgreSQL/Redis harness",
    permittedModelsOrOperations: [
      "PrismaClient construction for test DB lifecycle",
      "TRUNCATE via raw SQL in beforeEach",
    ],
    productionRuntime: "no",
    owner: "phase-1-pr4-sync-control-plane",
    expirationPhaseOrRemovalCondition:
      "Retain while the sync-integration suite requires disposable fixtures",
  },
  {
    id: "EX-SYNC-TEST-LONG-RUNNING-001",
    path: "app/sync/__tests__/sync-long-running-jobs.test.ts",
    category: "migration_tests",
    reason:
      "Issue #352 attempt-budget, abandoned-worker and give-up regression test on the disposable PostgreSQL harness",
    permittedModelsOrOperations: [
      "PrismaClient construction for test DB lifecycle",
      "TRUNCATE via raw SQL in beforeEach",
    ],
    productionRuntime: "no",
    owner: "phase-1-pr4-sync-control-plane",
    expirationPhaseOrRemovalCondition:
      "Retain while the sync-integration suite requires disposable fixtures",
  },
  {
    id: "EX-SYNC-TEST-WEBHOOK-BACKLOG-001",
    path: "app/sync/__tests__/webhook-backlog.test.ts",
    category: "migration_tests",
    reason:
      "Issue #363 webhook backlog dispatch and claim plan regression test on the disposable PostgreSQL harness",
    permittedModelsOrOperations: [
      "PrismaClient construction for test DB lifecycle",
      "TRUNCATE via raw SQL in beforeEach",
      "ANALYZE and EXPLAIN of the fair-claim statement via raw SQL",
    ],
    productionRuntime: "no",
    owner: "phase-1-pr4-sync-control-plane",
    expirationPhaseOrRemovalCondition:
      "Retain while the sync-integration suite requires disposable fixtures",
  },
  {
    id: "EX-SYNC-TEST-REDELIVERY-001",
    path: "app/sync/__tests__/durable-job-redelivery.test.ts",
    category: "migration_tests",
    reason:
      "Issue #94 re-delivery regression test on the disposable PostgreSQL/Redis harness",
    permittedModelsOrOperations: [
      "PrismaClient construction for test DB lifecycle",
      "TRUNCATE via raw SQL in beforeEach",
      "CatalogObservationInFlight count assertion",
    ],
    productionRuntime: "no",
    owner: "phase-1-pr4-sync-control-plane",
    expirationPhaseOrRemovalCondition:
      "Retain while the sync-integration suite requires disposable fixtures",
  },
  {
    id: "EX-SYNC-TEST-005",
    path: "app/sync/__tests__/sync-attempt-recovery.test.ts",
    category: "migration_tests",
    reason: "PR 4 D-043 F-PR4-04 attempt recovery disposable harness",
    permittedModelsOrOperations: [
      "PrismaClient construction for test DB lifecycle",
      "TRUNCATE via raw SQL in beforeEach",
    ],
    productionRuntime: "no",
    owner: "phase-1-pr4-sync-control-plane",
    expirationPhaseOrRemovalCondition:
      "Retain while PR 4 correction suite requires disposable fixtures",
  },
  {
    id: "EX-SYNC-TEST-006",
    path: "app/sync/__tests__/sync-intake-corrections.test.ts",
    category: "migration_tests",
    reason: "PR 4 D-043 intake correction disposable harness",
    permittedModelsOrOperations: [
      "PrismaClient construction for test DB lifecycle",
      "TRUNCATE via raw SQL in beforeEach",
    ],
    productionRuntime: "no",
    owner: "phase-1-pr4-sync-control-plane",
    expirationPhaseOrRemovalCondition:
      "Retain while PR 4 correction suite requires disposable fixtures",
  },
  {
    id: "EX-SYNC-TEST-007",
    path: "app/sync/__tests__/sync-performance.test.ts",
    category: "migration_tests",
    reason: "PR 4 D-043 F-PR4-11/13 performance disposable harness",
    permittedModelsOrOperations: [
      "PrismaClient construction for test DB lifecycle",
      "Bulk seed / EXPLAIN via raw SQL",
    ],
    productionRuntime: "no",
    owner: "phase-1-pr4-sync-control-plane",
    expirationPhaseOrRemovalCondition:
      "Retain while PR 4 correction suite requires disposable fixtures",
  },
  {
    id: "EX-SYNC-TEST-008",
    path: "app/sync/__tests__/test-state-helpers.ts",
    category: "migration_tests",
    reason: "PR 4 D-043 legal DurableJob transition helpers for tests",
    permittedModelsOrOperations: ["PrismaClient updates / raw SQL transitions"],
    productionRuntime: "no",
    owner: "phase-1-pr4-sync-control-plane",
    expirationPhaseOrRemovalCondition:
      "Retain while PR 4 correction suite requires disposable fixtures",
  },
  {
    id: "EX-SYNC-TEST-009",
    path: "scripts/sync-control-plane/tests/sync-role-isolation.test.ts",
    category: "migration_tests",
    reason: "PR 4 D-043 F-PR4-06 role isolation disposable harness",
    permittedModelsOrOperations: [
      "PrismaClient construction for RLS/trigger assertions",
    ],
    productionRuntime: "no",
    owner: "phase-1-pr4-sync-control-plane",
    expirationPhaseOrRemovalCondition:
      "Retain while PR 4 correction suite requires disposable fixtures",
  },
  {
    id: "EX-SYNC-TEST-010",
    path: "scripts/sync-control-plane/tests/sync-inventory-audit.test.ts",
    category: "migration_tests",
    reason: "PR 4 D-043 F-PR4-07 inventory scanner negative fixtures",
    permittedModelsOrOperations: ["Planted scanner fixtures"],
    productionRuntime: "no",
    owner: "phase-1-pr4-sync-control-plane",
    expirationPhaseOrRemovalCondition:
      "Retain while PR 4 correction suite requires disposable fixtures",
  },
  {
    id: "EX-SYNC-TEST-011",
    path: "app/sync/__tests__/sync-envelope-fail-closed.test.ts",
    category: "migration_tests",
    reason: "PR 4 D-044 NEW-PR4-C04 envelope fail-closed disposable harness",
    permittedModelsOrOperations: [
      "PrismaClient construction for test DB lifecycle",
      "SyncApplicationReceipt / SalesDailyAggregate fixture assertions",
      "TRUNCATE via raw SQL in beforeEach",
    ],
    productionRuntime: "no",
    owner: "phase-1-pr4-sync-control-plane",
    expirationPhaseOrRemovalCondition:
      "Retain while PR 4 second-correction suite requires disposable fixtures",
  },
  {
    id: "EX-SYNC-TEST-012",
    path: "app/sync/__tests__/sync-final-correction.test.ts",
    category: "migration_tests",
    reason: "PR 4 D-045 NEW-PR4-SC02…SC08 final-correction disposable harness",
    permittedModelsOrOperations: [
      "PrismaClient construction for test DB lifecycle",
      "BullMQ Queue construct/obliterate for presence and stranded tests",
      "TRUNCATE via raw SQL in beforeEach",
      "DurableJob / JobAttempt / DataIssue / SyncHealth fixture assertions",
    ],
    productionRuntime: "no",
    owner: "phase-1-pr4-sync-control-plane",
    expirationPhaseOrRemovalCondition:
      "Retain while PR 4 final-correction suite requires disposable fixtures",
  },
  {
    id: "EX-SYNC-TEST-013",
    path: "app/sync/__tests__/sync-d046-worker-finalize.test.ts",
    category: "migration_tests",
    reason:
      "PR 4 D-046 NEW-CLAUDE-D045-02 genuine v2/v3 processWebhookJob catch-path disposable harness",
    permittedModelsOrOperations: [
      "PrismaClient construction for test DB lifecycle",
      "TRUNCATE via raw SQL in beforeEach",
      "createTenantDb test-local owner shim forwarding transaction options",
      "SyncApplicationReceipt / SalesDailyAggregate / DurableJob / JobAttempt / DeadLetter fixture assertions",
      "JobDispatch fixture for v3 envelope identity",
    ],
    productionRuntime: "no",
    owner: "phase-1-pr4-sync-control-plane",
    expirationPhaseOrRemovalCondition:
      "Retain while PR 4 D-046 worker-finalize suite requires disposable fixtures",
  },
  {
    id: "EX-SYNC-TEST-014",
    path: "app/sync/__tests__/dispatch-ready-shop.test.ts",
    category: "migration_tests",
    reason:
      "PR 4 D-048 DispatchReadyShop readiness lifecycle disposable harness",
    permittedModelsOrOperations: [
      "PrismaClient construction for test DB lifecycle",
      "TRUNCATE via raw SQL in beforeEach",
      "DispatchReadyShop / DurableJob readiness trigger assertions via raw SQL",
    ],
    productionRuntime: "no",
    owner: "phase-1-pr4-sync-control-plane",
    expirationPhaseOrRemovalCondition:
      "Retain while PR 4 D-048 readiness suite requires disposable fixtures",
  },
  {
    id: "EX-SYNC-TEST-015",
    path: "app/sync/__tests__/d049-readiness-corrections.test.ts",
    category: "migration_tests",
    reason:
      "PR 4 D-049 readiness concurrency / heal / immutability / deadlock disposable harness",
    permittedModelsOrOperations: [
      "PrismaClient construction for test DB lifecycle",
      "TRUNCATE via raw SQL in beforeEach",
      "DispatchReadyShop / DurableJob readiness race and heal assertions via raw SQL",
      "pg Client multi-writer deadlock probe (disposable)",
    ],
    productionRuntime: "no",
    owner: "phase-1-pr4-sync-control-plane",
    expirationPhaseOrRemovalCondition:
      "Retain while PR 4 D-049 readiness suite requires disposable fixtures",
  },
  {
    id: "EX-SYNC-TEST-016",
    path: "app/sync/__tests__/d050-corrections.test.ts",
    category: "migration_tests",
    reason:
      "PR 4 D-050 split claim/reconcile, statement-trigger, expired-lease, fairness disposable harness",
    permittedModelsOrOperations: [
      "PrismaClient construction for test DB lifecycle",
      "TRUNCATE via raw SQL in beforeEach",
      "DispatchReadyShop / DurableJob claim-vs-insert race and reconcile assertions via raw SQL",
      "pg Client multi-writer / processingEnabled bulk deadlock probe (disposable)",
      "Production fair-claim SQL builders exercised under disposable fixtures",
    ],
    productionRuntime: "no",
    owner: "phase-1-pr4-sync-control-plane",
    expirationPhaseOrRemovalCondition:
      "Retain while PR 4 D-050 correction suite requires disposable fixtures",
  },
  {
    id: "EX-SYNC-TEST-017",
    path: "app/sync/__tests__/d051-corrections.test.ts",
    category: "migration_tests",
    reason:
      "PR 4 D-051 per-shop readiness lock, cross-shop non-blocking, opposite-order, and convoy disposable harness",
    permittedModelsOrOperations: [
      "PrismaClient construction for test DB lifecycle",
      "TRUNCATE via raw SQL in beforeEach",
      "DispatchReadyShop / DurableJob per-shop advisory lock assertions via raw SQL",
      "pg Client multi-connection non-blocking / serialization / opposite-order probes (disposable)",
      "Production expired-lease recovery SQL exercised under disposable fixtures",
    ],
    productionRuntime: "no",
    owner: "phase-1-pr4-sync-control-plane",
    expirationPhaseOrRemovalCondition:
      "Retain while PR 4 D-051 correction suite requires disposable fixtures",
  },
  {
    id: "EX-PRIVACY-001",
    path: "app/privacy/erasure.server.ts",
    category: "pr4_sync_control_plane",
    reason:
      "Shop data erasure runs on the control-plane client: leases PrivacyRequest rows in a transaction and calls stocky_privacy_erase_shop_batch",
    permittedModelsOrOperations: [
      "PrivacyRequest",
      "Shop lifecycle fields",
      "SELECT stocky_privacy_erase_shop_batch via $queryRaw",
      "PrismaClient via DATABASE_CONTROL_PLANE_URL only",
    ],
    productionRuntime: "yes",
    owner: "app-store-readiness",
    expirationPhaseOrRemovalCondition:
      "Retained while shop/redact is carried out by the worker",
  },
  {
    id: "EX-PRIVACY-002",
    path: "app/privacy/retention.server.ts",
    category: "pr4_sync_control_plane",
    reason:
      "Retention backstop marks an expired uninstalled shop REDACTED and opens its PrivacyRequest in one control-plane transaction",
    permittedModelsOrOperations: [
      "PrivacyRequest",
      "Shop lifecycle fields",
      "PrismaClient via DATABASE_CONTROL_PLANE_URL only",
    ],
    productionRuntime: "yes",
    owner: "app-store-readiness",
    expirationPhaseOrRemovalCondition:
      "Retained while uninstalled shops are erased after a retention window",
  },
  {
    id: "EX-PRIVACY-TEST-001",
    path: "app/sync/__tests__/privacy-compliance.test.ts",
    category: "migration_tests",
    reason:
      "Privacy compliance integration harness: seeds two shops and checks erasure and role privileges against PostgreSQL",
    permittedModelsOrOperations: [
      "PrismaClient construction for test DB lifecycle",
      "TRUNCATE via raw SQL in beforeEach",
      "Supplier and ShopSettings fixtures through the owner connection",
      "Raw SQL under SET LOCAL ROLE for privilege assertions",
    ],
    productionRuntime: "no",
    owner: "app-store-readiness",
    expirationPhaseOrRemovalCondition:
      "Retain while erasure is verified against disposable PostgreSQL fixtures",
  },
  {
    id: "EX-SAVE-OFFER-001",
    path: "app/billing/save-offer-credits.server.ts",
    category: "pr4_sync_control_plane",
    reason:
      "Save offer credits run in the worker on the control-plane client: leases due SaveOffer rows in a transaction and records each credit",
    permittedModelsOrOperations: [
      "SaveOffer",
      "SaveOfferCredit",
      "SELECT ... FOR UPDATE SKIP LOCKED on SaveOffer via $queryRaw",
      "PrismaClient via DATABASE_CONTROL_PLANE_URL only",
    ],
    productionRuntime: "yes",
    owner: "app-store-readiness",
    expirationPhaseOrRemovalCondition:
      "Retained while the worker sends save offer credits",
  },
  {
    id: "EX-SAVE-OFFER-002",
    path: "app/billing/save-offer.server.ts",
    category: "pr4_sync_control_plane",
    reason:
      "Reads and records the authenticated shop's save offers on the control-plane client, and reduces them when the shop is erased",
    permittedModelsOrOperations: [
      "SaveOffer",
      "SaveOfferCredit",
      "PrismaClient via DATABASE_CONTROL_PLANE_URL only",
    ],
    productionRuntime: "yes",
    owner: "app-store-readiness",
    expirationPhaseOrRemovalCondition:
      "Retained while a store can accept a save offer",
  },
  {
    id: "EX-SAVE-OFFER-TEST-001",
    path: "app/sync/__tests__/save-offer.test.ts",
    category: "migration_tests",
    reason:
      "Save offer integration harness: concurrent acceptance, credit retries and what erasure keeps, against PostgreSQL",
    permittedModelsOrOperations: [
      "PrismaClient construction for test DB lifecycle",
      "TRUNCATE via raw SQL in beforeEach",
      "Raw SQL under SET LOCAL ROLE for privilege assertions",
    ],
    productionRuntime: "no",
    owner: "app-store-readiness",
    expirationPhaseOrRemovalCondition:
      "Retain while save offers are verified against disposable PostgreSQL fixtures",
  },
  {
    id: "EX-SYNC-TEST-SESSION-TOKENS-001",
    path: "app/sync/__tests__/session-token-encryption.test.ts",
    category: "migration_tests",
    reason:
      "R-191 session token encryption test reads Session rows as stored on the disposable PostgreSQL harness",
    permittedModelsOrOperations: [
      "PrismaClient construction for test DB lifecycle",
      "Session create, read and delete for the test shop",
    ],
    productionRuntime: "no",
    owner: "app-store-readiness",
    expirationPhaseOrRemovalCondition:
      "Retain while the sync-integration suite requires disposable fixtures",
  },
  {
    id: "EX-SYNC-TEST-TOKEN-RENEWAL-001",
    path: "app/sync/__tests__/offline-token-renewal.test.ts",
    category: "migration_tests",
    reason:
      "#371 access token renewal test reads Session rows as stored on the disposable PostgreSQL harness",
    permittedModelsOrOperations: [
      "PrismaClient construction for test DB lifecycle",
      "Session read and delete for the test shops",
    ],
    productionRuntime: "no",
    owner: "platform-db",
    expirationPhaseOrRemovalCondition:
      "Retain while the sync-integration suite requires disposable fixtures",
  },
  ...syncControlPlaneExceptions(),
  ...backfillExceptions(),
  ...indexExceptions(),
  ...enforcementExceptions(),
  ...testExceptions(),
];

function assertExactAllowlistShape(): void {
  for (const ex of ACCESS_EXCEPTIONS) {
    if (
      ex.path.includes("*") ||
      ex.path.includes("?") ||
      ex.path.endsWith("/") ||
      ex.path.includes("/**")
    ) {
      throw new Error(
        `Allowlist entry ${ex.id} uses forbidden wildcard/directory path: ${ex.path}`,
      );
    }
  }
}

assertExactAllowlistShape();

/**
 * A file that may read a raw SQL method (`$queryRaw`, `$executeRaw` and their
 * Unsafe forms). An entry is added only after every statement the file runs
 * was read. It permits raw SQL and nothing else: unlike an AccessException it
 * does not excuse a raw client import, a construction or a delegate call.
 * A route (an export route too) or a service can never be listed.
 */
export type RawSqlGateway = {
  /** Exact relative path, never a directory or a pattern. */
  path: string;
  /** What the file runs, and what keeps it to one shop. */
  reason: string;
};

const IN_TENANT_TRANSACTION =
  "runs on the in-transaction TenantDb view, so row security applies";

export const RAW_SQL_GATEWAYS: RawSqlGateway[] = [
  {
    path: "app/lib/catalog-facts/advisory-lock.ts",
    reason: `Tenant setting read, lock_timeout and pg_advisory_xact_lock only; no table; ${IN_TENANT_TRANSACTION}`,
  },
  {
    path: "app/lib/order-facts/advisory-lock.ts",
    reason: `Tenant setting read, lock_timeout and pg_advisory_xact_lock only; no table; ${IN_TENANT_TRANSACTION}`,
  },
  {
    path: "app/lib/catalog-facts/apply/sql.ts",
    reason: `queryRows: hands a tagged statement to $queryRaw with its values bound; ${IN_TENANT_TRANSACTION}; each statement must compare shopId (checked per statement)`,
  },
  {
    path: "app/lib/order-facts/apply/sql.ts",
    reason: `queryRows: hands a tagged statement to $queryRaw with its values bound; ${IN_TENANT_TRANSACTION}; each statement must compare shopId (checked per statement)`,
  },
  {
    path: "app/lib/order-facts/sync/apply-composition.ts",
    reason: `Hands the transaction's $queryRaw to the order applicator; runs no statement itself; ${IN_TENANT_TRANSACTION}`,
  },
  {
    path: "app/lib/catalog-facts/observation-generation.ts",
    reason: "nextval of the observation sequence only; no table",
  },
  {
    path: "app/lib/replenishment/rules.server.ts",
    reason: `set_config('plan_cache_mode') for one transaction only; no table; ${IN_TENANT_TRANSACTION}`,
  },
  {
    path: "app/lib/stock-history/capture.server.ts",
    reason: `Daily stock history written from the shop's facts, a per-shop advisory lock, every statement on the authority's shopId; ${IN_TENANT_TRANSACTION}`,
  },
  {
    path: "app/lib/stock-history/read.server.ts",
    reason: `Page boundary read on DailyStockLevel WHERE "shopId" = the authority's shop; ${IN_TENANT_TRANSACTION}`,
  },
  {
    path: "app/lib/analytics/catalog.server.ts",
    reason: `Catalogue page of a report, variants, products and items each on the authority's shopId; ${IN_TENANT_TRANSACTION}`,
  },
  {
    path: "app/lib/analytics/sales-history.server.ts",
    reason: `Orders, lines and sales of a report's range, each on the authority's shopId; ${IN_TENANT_TRANSACTION}`,
  },
  {
    path: "app/lib/analytics/stock-levels.server.ts",
    reason: `Stock levels, totals and last orders of a report, each on the authority's shopId; ${IN_TENANT_TRANSACTION}`,
  },
  {
    path: "app/lib/analytics/stock-history.server.ts",
    reason: `Stock history reads for reports, each on the authority's shopId (latestLevelsSql takes it as its first argument); ${IN_TENANT_TRANSACTION}`,
  },
  {
    path: "app/sync/application-receipt.server.ts",
    reason: `SyncApplicationReceipt insert with the authority's shopId, ON CONFLICT DO NOTHING; ${IN_TENANT_TRANSACTION}`,
  },
  {
    path: "app/jobs/workers/catalog-facts/fact-diagnostics.ts",
    reason: `Absence marks on the five fact tables, each WHERE "shopId" = the identity's shop; ${IN_TENANT_TRANSACTION}`,
  },
  {
    path: "app/jobs/workers/catalog-facts/capacity.ts",
    reason: "Reads three server settings at worker start on the control-plane client; no table",
  },
  {
    path: "app/privacy/erasure.server.ts",
    reason: "Control-plane client: leases due PrivacyRequest rows (all shops, by design) and calls stocky_privacy_erase_shop_batch for one shopId",
  },
  {
    path: "app/tenant/bootstrap.server.ts",
    reason: "Token renewal lock: pg_try_advisory_xact_lock on the shop domain and a transaction-local timeout; no table",
  },
  {
    path: "app/tenant/legacy-scope.ts",
    reason: "Legacy shop-form read: rows with no shopId whose shop domain, normalized, equals the authority's own domain",
  },
  {
    path: "app/test-utils/prisma-tenant-context-mock.ts",
    reason: "Unit-test mock: assigns stand-ins to the raw methods; no database",
  },
  {
    path: "scripts/tenant-enforcement/tests/pr5-f2b-canonical-applicator.test.ts",
    reason: "Migration test: forwards the applicator's $queryRaw to a disposable database",
  },
  {
    path: "scripts/tenant-enforcement/tests/pr6-d-pg-harness.ts",
    reason: "Migration test harness: binds $queryRaw on a pg client of a disposable database",
  },
];

export function rawSqlGatewayForPath(relPath: string): RawSqlGateway | undefined {
  const normalized = relPath.replace(/\\/g, "/").replace(/^\.\//, "");
  return RAW_SQL_GATEWAYS.find((gateway) => normalized === gateway.path);
}

/**
 * Resolve an allowlist exception for a repository-root-relative path.
 *
 * Production matching is exact only (F-PR2C-11). Fixture scans must pass
 * paths already normalized relative to their explicit scan root so they
 * compare equal to configured exception paths — never via workspace suffix.
 */
export function exceptionForPath(relPath: string): AccessException | undefined {
  const normalized = relPath.replace(/\\/g, "/").replace(/^\.\//, "");
  return ACCESS_EXCEPTIONS.find((ex) => normalized === ex.path);
}

/** Exported for tests that must exercise the real shape guard. */
export function assertAllowlistPathsAreExact(
  entries: ReadonlyArray<{ id: string; path: string }>,
): void {
  for (const ex of entries) {
    if (
      ex.path.includes("*") ||
      ex.path.includes("?") ||
      ex.path.endsWith("/") ||
      ex.path.includes("/**")
    ) {
      throw new Error(
        `Allowlist entry ${ex.id} uses forbidden wildcard/directory path: ${ex.path}`,
      );
    }
  }
}

/** Maintenance modules that must never be imported by runtime app surfaces. */
export const MAINTENANCE_MODULE_PREFIXES = [
  "scripts/tenant-backfill/",
  "scripts/tenant-indexes/",
] as const;
