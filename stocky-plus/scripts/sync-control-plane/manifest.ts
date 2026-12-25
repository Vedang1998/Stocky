/**
 * Mechanical source of truth for PR 4 sync control-plane inventory.
 * CI fails when producers/queues/workers/webhooks/replay paths drift.
 */

export const SYNC_INVENTORY_VERSION = "phase1-pr4-sync-inventory-v3-d048-pr6d";

export type SyncSurfaceKind =
  | "producer"
  | "queue"
  | "worker"
  | "webhook_route"
  | "replay_path"
  | "dispatcher"
  | "sanitizer"
  | "control_plane_table"
  | "merchant_table";

export type SyncSurface = {
  kind: SyncSurfaceKind;
  id: string;
  path: string;
  symbol: string;
  notes: string;
};

/** Approved surfaces — extend only with architecture + tests. */
export const SYNC_SURFACES: readonly SyncSurface[] = [
  {
    kind: "queue",
    id: "queue:stocky-webhooks",
    path: "app/jobs/queue.server.ts",
    symbol: "WEBHOOK_QUEUE",
    notes: "BullMQ delivery for durable webhook jobs",
  },
  {
    kind: "queue",
    id: "queue:stocky-cron",
    path: "app/jobs/queue.server.ts",
    symbol: "CRON_QUEUE",
    notes: "BullMQ delivery for catalog/ABC cron jobs",
  },
  {
    kind: "queue",
    id: "queue:stocky-orders",
    path: "app/lib/order-facts/sync/constants.ts",
    symbol: "ORDER_FACTS_CRON_QUEUE",
    notes: "BullMQ delivery for order import, reconcile and history jobs",
  },
  {
    kind: "producer",
    id: "producer:webhook-intake",
    path: "app/sync/intake.server.ts",
    symbol: "ingestAuthenticatedWebhook",
    notes: "Durable DB-first webhook intake",
  },
  {
    kind: "producer",
    id: "producer:catalog-sync",
    path: "app/jobs/queue.server.ts",
    symbol: "enqueueCatalogSync",
    notes: "Creates durable job then relies on dispatcher",
  },
  {
    kind: "producer",
    id: "producer:after-auth-catalog-sync",
    path: "app/jobs/queue.server.ts",
    symbol: "enqueueAfterAuthCatalogSync",
    notes: "AfterAuth durable catalog sync producer",
  },
  {
    kind: "producer",
    id: "producer:nightly-catalog-sync",
    path: "app/jobs/queue.server.ts",
    symbol: "enqueueNightlyCatalogSync",
    notes: "One full catalog sync per shop and local night",
  },
  {
    kind: "producer",
    id: "producer:inventory-state-reconcile",
    path: "app/jobs/queue.server.ts",
    symbol: "enqueueInventoryStateReconcile",
    notes: "Coalesced, webhook-deferred canonical inventory-state reconcile",
  },
  {
    kind: "producer",
    id: "producer:order-facts-sync",
    path: "app/jobs/queue.server.ts",
    symbol: "enqueueOrderFactsSync",
    notes: "Durable order-facts historical/incremental import producer",
  },
  {
    kind: "producer",
    id: "producer:order-facts-reconcile",
    path: "app/jobs/queue.server.ts",
    symbol: "enqueueOrderFactsReconcile",
    notes: "Coalesced order-facts window sweep / quarantine recovery producer",
  },
  {
    kind: "producer",
    id: "producer:order-facts-history",
    path: "app/jobs/queue.server.ts",
    symbol: "enqueueOrderFactsHistory",
    notes: "One job per shop that fills in orders older than the install import",
  },
  {
    kind: "dispatcher",
    id: "dispatcher:pending-jobs",
    path: "app/sync/dispatcher.server.ts",
    symbol: "dispatchPendingJobs",
    notes: "FOR UPDATE SKIP LOCKED claim + BullMQ enqueue",
  },
  {
    kind: "dispatcher",
    id: "dispatcher:fair-claim-query",
    path: "app/sync/fair-claim-query.server.ts",
    symbol: "buildFairClaimLockedSelectSql",
    notes:
      "D-050 split claim: buildFairClaimSchedulerLockSql + buildFairClaimJobCandidateSql + buildFairClaimReadinessReconcileSql (fresh-snapshot reconcile); buildFairClaimLockedSelectSql remains compatibility claim SELECT (no heal) shared with EXPLAIN harness",
  },
  {
    kind: "worker",
    id: "worker:webhook",
    path: "app/jobs/workers/webhook-processor.ts",
    symbol: "processWebhookJob",
    notes: "Durable lifecycle wrapper + legacy handlers",
  },
  {
    kind: "worker",
    id: "worker:cron",
    path: "app/jobs/workers/webhook-processor.ts",
    symbol: "processCronJob",
    notes: "Durable lifecycle wrapper for cron jobs",
  },
  {
    kind: "worker",
    id: "worker:catalog-facts-sync",
    path: "app/jobs/workers/catalog-facts/catalog-sync.ts",
    symbol: "runCatalogFactsSyncStep",
    notes:
      "One parent job with locations/catalog/inventory_levels child SyncRuns",
  },
  {
    kind: "worker",
    id: "worker:catalog-facts-refetch",
    path: "app/jobs/workers/catalog-facts/resource-refetch.ts",
    symbol: "applyCatalogFactWebhookRefetch",
    notes: "Authoritative Admin refetch before canonical webhook application",
  },
  {
    kind: "worker",
    id: "worker:catalog-facts-bulk-finish",
    path: "app/jobs/workers/catalog-facts/bulk-finish.ts",
    symbol: "signalBulkOperationContinuation",
    notes:
      "CONTROL_ONLY bulk_operations/finish continuation of the persisted GID",
  },
  {
    kind: "worker",
    id: "worker:catalog-facts-capacity",
    path: "app/jobs/workers/catalog-facts/capacity.ts",
    symbol: "assertCanonicalWriterCapacityAtStartup",
    notes:
      "F-CLAUDE-PR5F3EC-01 D*max(B, Σ worker concurrency) fail-closed envelope",
  },
  {
    kind: "worker",
    id: "worker:order-facts-sync-jobs",
    path: "app/jobs/workers/order-facts/sync-jobs.ts",
    symbol: "runOrderFactsSyncJob",
    notes: "Durable order-facts-sync, order-facts-reconcile and order-facts-history job steps",
  },
  {
    kind: "worker",
    id: "worker:order-facts-history-state",
    path: "app/lib/order-facts/sync/history-state.ts",
    symbol: "readOrderHistoryState",
    notes: "Reads one shop's install time, history cursor and first import, each by shopId",
  },
  {
    kind: "worker",
    id: "worker:order-facts-skipped-orders",
    path: "app/lib/order-facts/sync/skipped-orders.ts",
    symbol: "readSkippedOrders",
    notes: "Reads and updates one shop's open order_facts_history_orders_skipped issues, each by shopId",
  },
  {
    kind: "worker",
    id: "worker:order-facts-control-plane",
    path: "app/lib/order-facts/sync/control-plane.ts",
    symbol: "recordOrderFactsDataIssue",
    notes: "Authorized DataIssue / SyncCursor / SyncHealth for order facts",
  },
  {
    kind: "worker",
    id: "worker:catalog-facts-projection",
    path: "app/jobs/workers/catalog-facts/projection.ts",
    symbol: "projectAppliedCanonicalFacts",
    notes:
      "Post-commit compatibility projection; live processingEnabled read",
  },
  {
    kind: "worker",
    id: "worker:catalog-facts-diagnostic-reconciler",
    path: "app/jobs/workers/catalog-facts/diagnostic-reconciler.ts",
    symbol: "reconcileCatalogDiagnostics",
    notes: "Catalog health evidence and diagnostic DataIssue reconcile",
  },
  {
    kind: "worker",
    id: "worker:catalog-facts-absence-breaker",
    path: "app/jobs/workers/catalog-facts/absence-breaker.ts",
    symbol: "releaseHeldAbsences",
    notes:
      "Reads the two SyncRuns that missed a bulk deletion; records its release as a DataIssue",
  },
  {
    kind: "worker",
    id: "worker:catalog-facts-jsonl-checkpoint",
    path: "app/lib/catalog-facts/ingest/checkpoint.ts",
    symbol: "acknowledgeJsonlBatch",
    notes: "Race Y two-phase checkpoint uses the control-plane role only",
  },
  {
    kind: "worker",
    id: "worker:entrypoint",
    path: "app/jobs/workers/index.ts",
    symbol: "main",
    notes: "Starts workers + optional dispatcher loop",
  },
  {
    kind: "webhook_route",
    id: "webhook:app/uninstalled",
    path: "app/routes/webhooks.app.uninstalled.tsx",
    symbol: "action",
    notes: "Durable disable + cancel + session delete",
  },
  {
    kind: "webhook_route",
    id: "webhook:app/scopes_update",
    path: "app/routes/webhooks.app.scopes_update.tsx",
    symbol: "action",
    notes: "Bootstrap session scope update (not durable job)",
  },
  {
    kind: "webhook_route",
    id: "webhook:app_subscriptions/update",
    path: "app/routes/webhooks.app_subscriptions.update.tsx",
    symbol: "action",
    notes: "Re-reads the plan from Shopify (not durable job; Shopify redelivers on error)",
  },
  {
    kind: "webhook_route",
    id: "webhook:orders/create",
    path: "app/routes/webhooks.orders.create.tsx",
    symbol: "action",
    notes: "Durable intake for orders/create",
  },
  {
    kind: "webhook_route",
    id: "webhook:orders/cancelled",
    path: "app/routes/webhooks.orders.cancelled.tsx",
    symbol: "action",
    notes: "Durable intake for orders/cancelled",
  },
  {
    kind: "webhook_route",
    id: "webhook:refunds/create",
    path: "app/routes/webhooks.refunds.create.tsx",
    symbol: "action",
    notes: "Durable intake for refunds/create",
  },
  {
    kind: "webhook_route",
    id: "webhook:orders/edited",
    path: "app/routes/webhooks.orders.edited.tsx",
    symbol: "action",
    notes: "Durable intake for orders/edited identity-only signal",
  },
  {
    kind: "webhook_route",
    id: "webhook:orders/delete",
    path: "app/routes/webhooks.orders.delete.tsx",
    symbol: "action",
    notes: "Durable intake for orders/delete identity-only signal",
  },
  {
    kind: "webhook_route",
    id: "webhook:order_transactions/create",
    path: "app/routes/webhooks.order_transactions.create.tsx",
    symbol: "action",
    notes: "Durable intake for order_transactions/create identity-only signal",
  },
  {
    kind: "webhook_route",
    id: "webhook:inventory_levels/update",
    path: "app/routes/webhooks.inventory_levels.update.tsx",
    symbol: "action",
    notes: "Durable intake for inventory_levels/update",
  },
  {
    kind: "webhook_route",
    id: "webhook:catalog-facts",
    path: "app/routes/webhooks.catalog-facts.tsx",
    symbol: "action",
    notes:
      "Shared durable intake route for PR5 catalog/inventory signal topics",
  },
  {
    kind: "webhook_route",
    id: "webhook:compliance",
    path: "app/routes/webhooks.compliance.tsx",
    symbol: "action",
    notes: "Records a PrivacyRequest per delivery; shop/redact is carried out by the worker",
  },
  {
    kind: "replay_path",
    id: "replay:dead-letter",
    path: "app/sync/replay.server.ts",
    symbol: "replayDeadLetter",
    notes: "Operator/system replay — no merchant UI",
  },
  {
    kind: "sanitizer",
    id: "sanitizer:orders/create",
    path: "app/sync/sanitize.server.ts",
    symbol: "sanitizeWebhookPayload",
    notes: "Versioned order projection",
  },
  {
    kind: "sanitizer",
    id: "sanitizer:orders/cancelled",
    path: "app/sync/sanitize.server.ts",
    symbol: "sanitizeWebhookPayload",
    notes: "Versioned cancelled-order projection",
  },
  {
    kind: "sanitizer",
    id: "sanitizer:refunds/create",
    path: "app/sync/sanitize.server.ts",
    symbol: "sanitizeWebhookPayload",
    notes: "Versioned refund projection",
  },
  {
    kind: "sanitizer",
    id: "sanitizer:orders/edited",
    path: "app/sync/sanitize.server.ts",
    symbol: "sanitizeWebhookPayload",
    notes: "Identity-only orders/edited projection",
  },
  {
    kind: "sanitizer",
    id: "sanitizer:orders/delete",
    path: "app/sync/sanitize.server.ts",
    symbol: "sanitizeWebhookPayload",
    notes: "Identity-only orders/delete projection",
  },
  {
    kind: "sanitizer",
    id: "sanitizer:order_transactions/create",
    path: "app/sync/sanitize.server.ts",
    symbol: "sanitizeWebhookPayload",
    notes: "Identity-only order_transactions/create projection; strips payment_details",
  },
  {
    kind: "sanitizer",
    id: "sanitizer:inventory_levels/update",
    path: "app/sync/sanitize.server.ts",
    symbol: "sanitizeWebhookPayload",
    notes: "Versioned inventory projection",
  },
  {
    kind: "sanitizer",
    id: "sanitizer:catalog-facts",
    path: "app/sync/sanitize.server.ts",
    symbol: "sanitizeCatalogIdentityProjection",
    notes: "Identity and signal metadata only for PR5 resource topics",
  },
  {
    kind: "sanitizer",
    id: "sanitizer:app/uninstalled",
    path: "app/sync/sanitize.server.ts",
    symbol: "sanitizeWebhookPayload",
    notes: "Identity/control metadata only",
  },
  {
    kind: "producer",
    id: "producer:privacy-intake",
    path: "app/privacy/intake.server.ts",
    symbol: "recordPrivacyRequest",
    notes: "Durable intake for compliance webhooks (control plane only)",
  },
  {
    kind: "worker",
    id: "worker:privacy-maintenance",
    path: "app/privacy/maintenance.server.ts",
    symbol: "runPrivacyMaintenance",
    notes: "Worker loop: retention sweep, due shop/redact requests, overdue report",
  },
  {
    kind: "worker",
    id: "worker:privacy-erasure",
    path: "app/privacy/erasure.server.ts",
    symbol: "processShopRedactRequest",
    notes: "Leases a shop/redact request and erases the shop in bounded batches",
  },
  {
    kind: "worker",
    id: "worker:privacy-retention",
    path: "app/privacy/retention.server.ts",
    symbol: "openRetentionErasureRequests",
    notes: "Opens erasure requests for shops uninstalled past the retention window",
  },
  {
    kind: "producer",
    id: "producer:save-offer",
    path: "app/billing/save-offer.server.ts",
    symbol: "acceptSaveOffer",
    notes: "Billing page: reads and records the authenticated shop's save offer (control plane only)",
  },
  {
    kind: "worker",
    id: "worker:save-offer-credits",
    path: "app/billing/save-offer-credits.server.ts",
    symbol: "runSaveOfferPass",
    notes: "Leases running save offers and sends their app credits (FEATURE_SAVE_OFFER)",
  },
  {
    kind: "control_plane_table",
    id: "table:PrivacyRequest",
    path: "prisma/schema.prisma",
    symbol: "PrivacyRequest",
    notes: "platform_control_plane",
  },
  {
    kind: "control_plane_table",
    id: "table:SaveOffer",
    path: "prisma/schema.prisma",
    symbol: "SaveOffer",
    notes: "platform_control_plane",
  },
  {
    kind: "control_plane_table",
    id: "table:SaveOfferCredit",
    path: "prisma/schema.prisma",
    symbol: "SaveOfferCredit",
    notes: "platform_control_plane",
  },
  {
    kind: "control_plane_table",
    id: "table:WebhookDelivery",
    path: "prisma/schema.prisma",
    symbol: "WebhookDelivery",
    notes: "platform_control_plane",
  },
  {
    kind: "control_plane_table",
    id: "table:DurableJob",
    path: "prisma/schema.prisma",
    symbol: "DurableJob",
    notes: "platform_control_plane",
  },
  {
    kind: "control_plane_table",
    id: "table:JobAttempt",
    path: "prisma/schema.prisma",
    symbol: "JobAttempt",
    notes: "platform_control_plane",
  },
  {
    kind: "control_plane_table",
    id: "table:DeadLetter",
    path: "prisma/schema.prisma",
    symbol: "DeadLetter",
    notes: "platform_control_plane",
  },
  {
    kind: "control_plane_table",
    id: "table:JobReplay",
    path: "prisma/schema.prisma",
    symbol: "JobReplay",
    notes: "platform_control_plane",
  },
  {
    kind: "control_plane_table",
    id: "table:SyncRun",
    path: "prisma/schema.prisma",
    symbol: "SyncRun",
    notes: "platform_control_plane",
  },
  {
    kind: "control_plane_table",
    id: "table:SyncCursor",
    path: "prisma/schema.prisma",
    symbol: "SyncCursor",
    notes: "platform_control_plane",
  },
  {
    kind: "control_plane_table",
    id: "table:ReconciliationRun",
    path: "prisma/schema.prisma",
    symbol: "ReconciliationRun",
    notes: "platform_control_plane",
  },
  {
    kind: "control_plane_table",
    id: "table:DataIssue",
    path: "prisma/schema.prisma",
    symbol: "DataIssue",
    notes: "platform_control_plane",
  },
  {
    kind: "control_plane_table",
    id: "table:SyncHealth",
    path: "prisma/schema.prisma",
    symbol: "SyncHealth",
    notes: "platform_control_plane",
  },
  {
    kind: "control_plane_table",
    id: "table:JobDispatch",
    path: "prisma/schema.prisma",
    symbol: "JobDispatch",
    notes: "platform_control_plane — append-only dispatch identity (D-043)",
  },
  {
    kind: "control_plane_table",
    id: "table:DispatchReadyShop",
    path: "prisma/schema.prisma",
    symbol: "DispatchReadyShop",
    notes:
      "platform_control_plane — D-048 dispatch readiness / fairness cursor",
  },
  {
    kind: "merchant_table",
    id: "table:SyncApplicationReceipt",
    path: "prisma/schema.prisma",
    symbol: "SyncApplicationReceipt",
    notes: "merchant_domain — exactly-once application receipt (F-PR4-01)",
  },
] as const;

/** Files that must exist for each surface. */
export function assertSyncSurfacesResolvable(
  exists: (relPath: string) => boolean,
): string[] {
  const missing: string[] = [];
  for (const s of SYNC_SURFACES) {
    if (!exists(s.path)) missing.push(`${s.id}:${s.path}`);
  }
  return missing;
}
