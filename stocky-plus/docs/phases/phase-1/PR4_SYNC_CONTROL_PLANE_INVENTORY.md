# PR 4 — Synchronization Control Plane Inventory

**Phase:** 1
**Work unit:** PR 4 — Synchronization control plane
**Branch:** `phase-1/sync-control-plane`
**Generator:** `scripts/sync-control-plane/inventory.ts` (deterministic)
**Inventory version:** `phase1-pr4-sync-inventory-v3-d048-pr6d`
**Content digest:** `4b07f569ed8c137033b84065532f8a31f7ccb78769462b9252f885ef195932ff`
**Surfaces:** 72

> This file is mechanically generated. Do not edit by hand.
> Regenerate with `npm run sync:inventory`.
> CI verifies freshness via `npm run sync:inventory:check`.

## Counts by kind

| Kind | Count |
|---|---|
| control_plane_table | 15 |
| dispatcher | 2 |
| merchant_table | 1 |
| producer | 10 |
| queue | 3 |
| replay_path | 1 |
| sanitizer | 9 |
| webhook_route | 12 |
| worker | 19 |

## Surface inventory

| Kind | ID | Path | Symbol | Notes |
|---|---|---|---|---|
| queue | `queue:stocky-webhooks` | `app/jobs/queue.server.ts` | `WEBHOOK_QUEUE` | BullMQ delivery for durable webhook jobs |
| queue | `queue:stocky-cron` | `app/jobs/queue.server.ts` | `CRON_QUEUE` | BullMQ delivery for catalog/ABC cron jobs |
| queue | `queue:stocky-orders` | `app/lib/order-facts/sync/constants.ts` | `ORDER_FACTS_CRON_QUEUE` | BullMQ delivery for order import, reconcile and history jobs |
| producer | `producer:webhook-intake` | `app/sync/intake.server.ts` | `ingestAuthenticatedWebhook` | Durable DB-first webhook intake |
| producer | `producer:catalog-sync` | `app/jobs/queue.server.ts` | `enqueueCatalogSync` | Creates durable job then relies on dispatcher |
| producer | `producer:after-auth-catalog-sync` | `app/jobs/queue.server.ts` | `enqueueAfterAuthCatalogSync` | AfterAuth durable catalog sync producer |
| producer | `producer:nightly-catalog-sync` | `app/jobs/queue.server.ts` | `enqueueNightlyCatalogSync` | One full catalog sync per shop and local night |
| producer | `producer:inventory-state-reconcile` | `app/jobs/queue.server.ts` | `enqueueInventoryStateReconcile` | Coalesced, webhook-deferred canonical inventory-state reconcile |
| producer | `producer:order-facts-sync` | `app/jobs/queue.server.ts` | `enqueueOrderFactsSync` | Durable order-facts historical/incremental import producer |
| producer | `producer:order-facts-reconcile` | `app/jobs/queue.server.ts` | `enqueueOrderFactsReconcile` | Coalesced order-facts window sweep / quarantine recovery producer |
| producer | `producer:order-facts-history` | `app/jobs/queue.server.ts` | `enqueueOrderFactsHistory` | One job per shop that fills in orders older than the install import |
| dispatcher | `dispatcher:pending-jobs` | `app/sync/dispatcher.server.ts` | `dispatchPendingJobs` | FOR UPDATE SKIP LOCKED claim + BullMQ enqueue |
| dispatcher | `dispatcher:fair-claim-query` | `app/sync/fair-claim-query.server.ts` | `buildFairClaimLockedSelectSql` | D-050 split claim: buildFairClaimSchedulerLockSql + buildFairClaimJobCandidateSql + buildFairClaimReadinessReconcileSql (fresh-snapshot reconcile); buildFairClaimLockedSelectSql remains compatibility claim SELECT (no heal) shared with EXPLAIN harness |
| worker | `worker:webhook` | `app/jobs/workers/webhook-processor.ts` | `processWebhookJob` | Durable lifecycle wrapper + legacy handlers |
| worker | `worker:cron` | `app/jobs/workers/webhook-processor.ts` | `processCronJob` | Durable lifecycle wrapper for cron jobs |
| worker | `worker:catalog-facts-sync` | `app/jobs/workers/catalog-facts/catalog-sync.ts` | `runCatalogFactsSyncStep` | One parent job with locations/catalog/inventory_levels child SyncRuns |
| worker | `worker:catalog-facts-refetch` | `app/jobs/workers/catalog-facts/resource-refetch.ts` | `applyCatalogFactWebhookRefetch` | Authoritative Admin refetch before canonical webhook application |
| worker | `worker:catalog-facts-bulk-finish` | `app/jobs/workers/catalog-facts/bulk-finish.ts` | `signalBulkOperationContinuation` | CONTROL_ONLY bulk_operations/finish continuation of the persisted GID |
| worker | `worker:catalog-facts-capacity` | `app/jobs/workers/catalog-facts/capacity.ts` | `assertCanonicalWriterCapacityAtStartup` | F-CLAUDE-PR5F3EC-01 D*max(B, Σ worker concurrency) fail-closed envelope |
| worker | `worker:order-facts-sync-jobs` | `app/jobs/workers/order-facts/sync-jobs.ts` | `runOrderFactsSyncJob` | Durable order-facts-sync, order-facts-reconcile and order-facts-history job steps |
| worker | `worker:order-facts-history-state` | `app/lib/order-facts/sync/history-state.ts` | `readOrderHistoryState` | Reads one shop's install time, history cursor and first import, each by shopId |
| worker | `worker:order-facts-skipped-orders` | `app/lib/order-facts/sync/skipped-orders.ts` | `readSkippedOrders` | Reads and updates one shop's open order_facts_history_orders_skipped issues, each by shopId |
| worker | `worker:order-facts-control-plane` | `app/lib/order-facts/sync/control-plane.ts` | `recordOrderFactsDataIssue` | Authorized DataIssue / SyncCursor / SyncHealth for order facts |
| worker | `worker:catalog-facts-projection` | `app/jobs/workers/catalog-facts/projection.ts` | `projectAppliedCanonicalFacts` | Post-commit compatibility projection; live processingEnabled read |
| worker | `worker:catalog-facts-diagnostic-reconciler` | `app/jobs/workers/catalog-facts/diagnostic-reconciler.ts` | `reconcileCatalogDiagnostics` | Catalog health evidence and diagnostic DataIssue reconcile |
| worker | `worker:catalog-facts-absence-breaker` | `app/jobs/workers/catalog-facts/absence-breaker.ts` | `releaseHeldAbsences` | Reads the two SyncRuns that missed a bulk deletion; records its release as a DataIssue |
| worker | `worker:catalog-facts-jsonl-checkpoint` | `app/lib/catalog-facts/ingest/checkpoint.ts` | `acknowledgeJsonlBatch` | Race Y two-phase checkpoint uses the control-plane role only |
| worker | `worker:entrypoint` | `app/jobs/workers/index.ts` | `main` | Starts workers + optional dispatcher loop |
| webhook_route | `webhook:app/uninstalled` | `app/routes/webhooks.app.uninstalled.tsx` | `action` | Durable disable + cancel + session delete |
| webhook_route | `webhook:app/scopes_update` | `app/routes/webhooks.app.scopes_update.tsx` | `action` | Bootstrap session scope update (not durable job) |
| webhook_route | `webhook:app_subscriptions/update` | `app/routes/webhooks.app_subscriptions.update.tsx` | `action` | Re-reads the plan from Shopify (not durable job; Shopify redelivers on error) |
| webhook_route | `webhook:orders/create` | `app/routes/webhooks.orders.create.tsx` | `action` | Durable intake for orders/create |
| webhook_route | `webhook:orders/cancelled` | `app/routes/webhooks.orders.cancelled.tsx` | `action` | Durable intake for orders/cancelled |
| webhook_route | `webhook:refunds/create` | `app/routes/webhooks.refunds.create.tsx` | `action` | Durable intake for refunds/create |
| webhook_route | `webhook:orders/edited` | `app/routes/webhooks.orders.edited.tsx` | `action` | Durable intake for orders/edited identity-only signal |
| webhook_route | `webhook:orders/delete` | `app/routes/webhooks.orders.delete.tsx` | `action` | Durable intake for orders/delete identity-only signal |
| webhook_route | `webhook:order_transactions/create` | `app/routes/webhooks.order_transactions.create.tsx` | `action` | Durable intake for order_transactions/create identity-only signal |
| webhook_route | `webhook:inventory_levels/update` | `app/routes/webhooks.inventory_levels.update.tsx` | `action` | Durable intake for inventory_levels/update |
| webhook_route | `webhook:catalog-facts` | `app/routes/webhooks.catalog-facts.tsx` | `action` | Shared durable intake route for PR5 catalog/inventory signal topics |
| webhook_route | `webhook:compliance` | `app/routes/webhooks.compliance.tsx` | `action` | Records a PrivacyRequest per delivery; shop/redact is carried out by the worker |
| replay_path | `replay:dead-letter` | `app/sync/replay.server.ts` | `replayDeadLetter` | Operator/system replay — no merchant UI |
| sanitizer | `sanitizer:orders/create` | `app/sync/sanitize.server.ts` | `sanitizeWebhookPayload` | Versioned order projection |
| sanitizer | `sanitizer:orders/cancelled` | `app/sync/sanitize.server.ts` | `sanitizeWebhookPayload` | Versioned cancelled-order projection |
| sanitizer | `sanitizer:refunds/create` | `app/sync/sanitize.server.ts` | `sanitizeWebhookPayload` | Versioned refund projection |
| sanitizer | `sanitizer:orders/edited` | `app/sync/sanitize.server.ts` | `sanitizeWebhookPayload` | Identity-only orders/edited projection |
| sanitizer | `sanitizer:orders/delete` | `app/sync/sanitize.server.ts` | `sanitizeWebhookPayload` | Identity-only orders/delete projection |
| sanitizer | `sanitizer:order_transactions/create` | `app/sync/sanitize.server.ts` | `sanitizeWebhookPayload` | Identity-only order_transactions/create projection; strips payment_details |
| sanitizer | `sanitizer:inventory_levels/update` | `app/sync/sanitize.server.ts` | `sanitizeWebhookPayload` | Versioned inventory projection |
| sanitizer | `sanitizer:catalog-facts` | `app/sync/sanitize.server.ts` | `sanitizeCatalogIdentityProjection` | Identity and signal metadata only for PR5 resource topics |
| sanitizer | `sanitizer:app/uninstalled` | `app/sync/sanitize.server.ts` | `sanitizeWebhookPayload` | Identity/control metadata only |
| producer | `producer:privacy-intake` | `app/privacy/intake.server.ts` | `recordPrivacyRequest` | Durable intake for compliance webhooks (control plane only) |
| worker | `worker:privacy-maintenance` | `app/privacy/maintenance.server.ts` | `runPrivacyMaintenance` | Worker loop: retention sweep, due shop/redact requests, overdue report |
| worker | `worker:privacy-erasure` | `app/privacy/erasure.server.ts` | `processShopRedactRequest` | Leases a shop/redact request and erases the shop in bounded batches |
| worker | `worker:privacy-retention` | `app/privacy/retention.server.ts` | `openRetentionErasureRequests` | Opens erasure requests for shops uninstalled past the retention window |
| producer | `producer:save-offer` | `app/billing/save-offer.server.ts` | `acceptSaveOffer` | Billing page: reads and records the authenticated shop's save offer (control plane only) |
| worker | `worker:save-offer-credits` | `app/billing/save-offer-credits.server.ts` | `runSaveOfferPass` | Leases running save offers and sends their app credits (FEATURE_SAVE_OFFER) |
| control_plane_table | `table:PrivacyRequest` | `prisma/schema.prisma` | `PrivacyRequest` | platform_control_plane |
| control_plane_table | `table:SaveOffer` | `prisma/schema.prisma` | `SaveOffer` | platform_control_plane |
| control_plane_table | `table:SaveOfferCredit` | `prisma/schema.prisma` | `SaveOfferCredit` | platform_control_plane |
| control_plane_table | `table:WebhookDelivery` | `prisma/schema.prisma` | `WebhookDelivery` | platform_control_plane |
| control_plane_table | `table:DurableJob` | `prisma/schema.prisma` | `DurableJob` | platform_control_plane |
| control_plane_table | `table:JobAttempt` | `prisma/schema.prisma` | `JobAttempt` | platform_control_plane |
| control_plane_table | `table:DeadLetter` | `prisma/schema.prisma` | `DeadLetter` | platform_control_plane |
| control_plane_table | `table:JobReplay` | `prisma/schema.prisma` | `JobReplay` | platform_control_plane |
| control_plane_table | `table:SyncRun` | `prisma/schema.prisma` | `SyncRun` | platform_control_plane |
| control_plane_table | `table:SyncCursor` | `prisma/schema.prisma` | `SyncCursor` | platform_control_plane |
| control_plane_table | `table:ReconciliationRun` | `prisma/schema.prisma` | `ReconciliationRun` | platform_control_plane |
| control_plane_table | `table:DataIssue` | `prisma/schema.prisma` | `DataIssue` | platform_control_plane |
| control_plane_table | `table:SyncHealth` | `prisma/schema.prisma` | `SyncHealth` | platform_control_plane |
| control_plane_table | `table:JobDispatch` | `prisma/schema.prisma` | `JobDispatch` | platform_control_plane — append-only dispatch identity (D-043) |
| control_plane_table | `table:DispatchReadyShop` | `prisma/schema.prisma` | `DispatchReadyShop` | platform_control_plane — D-048 dispatch readiness / fairness cursor |
| merchant_table | `table:SyncApplicationReceipt` | `prisma/schema.prisma` | `SyncApplicationReceipt` | merchant_domain — exactly-once application receipt (F-PR4-01) |

## Completeness rules

CI must fail when:

1. A listed surface path is missing on disk.
2. Generated inventory digest drifts from committed file.
3. A new producer, queue, worker, webhook route, or replay path is introduced without a manifest entry (scanner coverage in `inventory-check.ts`).

## Classification reminder

Control-plane tables listed above are `platform_control_plane` (tenant-owned via non-null `shopId`, not merchant-domain FORCE RLS). See `PR4_SYNC_CONTROL_PLANE_ARCHITECTURE.md`.
