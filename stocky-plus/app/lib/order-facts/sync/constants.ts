/**
 * PR6-D orchestration constants. Do not widen catalog resource kinds.
 * Do not enable inventory-write flags. Only the history import
 * (`history.ts`) needs `read_all_orders`; without it the rest works as before.
 */

export const ORDER_FACTS_SYNC_JOB_TYPE = "order-facts-sync" as const;

/** How many exports one import asks for when Shopify ends them without a file. */
export const ORDER_FACTS_MAX_EXPORTS = 3;
/** How long it waits before it asks for the next one. */
export const ORDER_FACTS_NEXT_EXPORT_MS = 60_000;
export const ORDER_FACTS_RECONCILE_JOB_TYPE = "order-facts-reconcile" as const;
/** Fills in the orders older than the import at install reads. */
export const ORDER_FACTS_HISTORY_JOB_TYPE = "order-facts-history" as const;

export const ORDER_FACTS_SYNC_SOURCE = "order_facts_sync" as const;
export const ORDER_FACTS_RECONCILE_SOURCE = "order_facts_reconcile" as const;
export const ORDER_FACTS_HISTORY_SOURCE = "order_facts_history" as const;

export const ORDER_FACTS_SYNC_SCHEMA_VERSION = "order-facts-sync-v1" as const;
export const ORDER_FACTS_RECONCILE_SCHEMA_VERSION =
  "order-facts-reconcile-v1" as const;
export const ORDER_FACTS_HISTORY_SCHEMA_VERSION =
  "order-facts-history-v1" as const;

export const ORDER_FACTS_CURSOR_INCREMENTAL = "order_facts_incremental" as const;
export const ORDER_FACTS_CURSOR_SWEEP = "order_facts_window_sweep" as const;
/**
 * Where a reconcile job that ran out of pages in one attempt left off, so its
 * next attempt continues instead of starting again from the first page.
 */
export const ORDER_FACTS_CURSOR_RECONCILE_RESUME =
  "order_facts_reconcile_resume" as const;
/** How far back the shop's order history goes (`history-state.ts`). */
export const ORDER_FACTS_CURSOR_HISTORY = "order_facts_history" as const;
export type OrderFactsCursorDomain =
  | typeof ORDER_FACTS_CURSOR_INCREMENTAL
  | typeof ORDER_FACTS_CURSOR_SWEEP
  | typeof ORDER_FACTS_CURSOR_RECONCILE_RESUME
  | typeof ORDER_FACTS_CURSOR_HISTORY;
/**
 * An incremental reconcile reads orders changed since its last watermark less
 * this much, so an order whose change Shopify stamped a little earlier than
 * the newest one it listed is not missed.
 */
export const ORDER_FACTS_INCREMENTAL_OVERLAP_MS = 60 * 60 * 1000;
/**
 * Attempts for the nightly reconcile. Each attempt reads up to
 * ORDER_FACTS_MAX_WINDOW_PAGES pages and the next continues from there, so
 * this bounds one night's reads; the first night reads the whole window.
 */
export const ORDER_FACTS_NIGHTLY_MAX_ATTEMPTS = 40;
export const ORDER_FACTS_HEALTH_DOMAIN = "order_facts" as const;

export const ORDER_FACTS_WEBHOOK_TOPICS = [
  "orders/create",
  "orders/cancelled",
  "refunds/create",
  "orders/edited",
  "orders/delete",
  "order_transactions/create",
] as const;

export type OrderFactsWebhookTopic = (typeof ORDER_FACTS_WEBHOOK_TOPICS)[number];

export const LEGACY_ORDER_WEBHOOK_TOPICS = [
  "orders/create",
  "orders/cancelled",
  "refunds/create",
] as const;

export type LegacyOrderWebhookTopic =
  (typeof LEGACY_ORDER_WEBHOOK_TOPICS)[number];

export const FROZEN_V1_SCHEMA_VERSIONS = {
  "orders/create": "webhook-projection-orders-create-v1",
  "orders/cancelled": "webhook-projection-orders-cancelled-v1",
  "refunds/create": "webhook-projection-refunds-create-v1",
} as const;

export const NEW_TOPIC_SCHEMA_VERSIONS = {
  "orders/edited": "webhook-projection-orders-edited-v1",
  "orders/delete": "webhook-projection-orders-delete-v1",
  "order_transactions/create":
    "webhook-projection-order-transactions-create-v1",
} as const;

export const QUARANTINE_PROJECTION_SCHEMA_VERSION =
  "quarantine-projection-bounds-v1" as const;

export const ORDER_GID_PREFIX = "gid://shopify/Order/";
export const REFUND_GID_PREFIX = "gid://shopify/Refund/";
export const ORDER_TRANSACTION_GID_PREFIX = "gid://shopify/OrderTransaction/";
export const ORDER_EDIT_GID_PREFIX = "gid://shopify/OrderEdit/";
export const BULK_OPERATION_GID_PREFIX = "gid://shopify/BulkOperation/";

export const TERMINAL_TRANSACTION_STATUSES = [
  "success",
  "failure",
  "error",
] as const;

export const ORDER_FACTS_DIRECT_LEASE_MS = 60_000;
export const ORDER_FACTS_JSONL_MAX_OPEN_PARENTS = 32;
export const ORDER_FACTS_JSONL_MAX_LINE_BYTES = 4 * 1024 * 1024;
export const ORDER_FACTS_JSONL_MAX_LIVE_BYTES = 8 * 1024 * 1024;
export const ORDER_FACTS_JSONL_MAX_SCRATCH_BYTES = 2 * 1024 * 1024 * 1024;
export const ORDER_FACTS_JSONL_ID_SORT_CHUNK = 65_536;
export const ORDER_FACTS_JSONL_MAX_ACK_BITSET_BYTES = 32 * 1024 * 1024;
export const ORDER_FACTS_JSONL_MAX_GROUP_MERGE_FILES = 512;
export const ORDER_FACTS_SCRATCH_PREFIX = "stocky-pr6-d" as const;
export const ORDER_FACTS_SCRATCH_MARKER = ".stocky-pr6-d-owned" as const;
export const ORDER_FACTS_SCRATCH_ATTEMPT_PREFIX = "att-" as const;
export const ORDER_FACTS_JSONL_MAX_SCRATCH_ATTEMPTS = 32;
export const ORDER_FACTS_D_API_VERSION = "2026-07" as const;
export const ORDER_FACTS_SOURCE_MANIFEST_VERSION =
  "order-facts-d-source-manifest-v1" as const;
export const ORDER_FACTS_IMPORT_RECEIPT_BINDING_VERSION =
  "order-facts-d-import-src-v1" as const;
export const ORDER_FACTS_IMPORT_RECEIPT_DIGEST_VERSION =
  "order-facts-d-import-src-v2" as const;
export const ORDER_FACTS_SCRATCH_QUOTA_LOCK = "quota.lock" as const;
export const ORDER_FACTS_SCRATCH_RESERVATION = "quota.reservation" as const;
export const ORDER_FACTS_SCRATCH_RESERVATION_TMP_PREFIX =
  "quota.reservation.tmp." as const;
export const ORDER_FACTS_SCRATCH_METADATA_ALLOWANCE_BYTES = 65_536;
export const ORDER_FACTS_SCRATCH_RESOURCE_REASON =
  "order_facts_scratch_resource" as const;
/**
 * An import that finds the space in use by another running import comes back
 * after this delay, at no cost to its attempts. Past the limit the other import
 * counts as stuck, and the wait is a failure that someone gets to see.
 */
export const ORDER_FACTS_SCRATCH_WAIT_RETRY_MS = 30_000;
export const ORDER_FACTS_SCRATCH_WAIT_LIMIT_MS = 24 * 60 * 60 * 1000;
export const ORDER_FACTS_SCRATCH_WAIT_REASON =
  "waiting_for_another_import" as const;
/** One large staging attempt may reserve remaining namespace capacity. */
export const ORDER_FACTS_SCRATCH_SINGLE_LARGE_IMPORT_DEFAULT = true as const;
export const ORDER_FACTS_FIRST_CONFIRMATION_RETRY_MS = 5_000;
/**
 * An import pass that met another job's still-open read of an order comes
 * back for that order after this delay. The reason is the one both the
 * import and a held-back webhook job report for the wait.
 */
export const ORDER_FACTS_OBSERVATION_WAIT_RETRY_MS = 5_000;
/**
 * A webhook job has only a few attempts, so it cannot come back every few
 * seconds the way the import does. It waits past the longest time another
 * job's read can stay open (that read's lease), so each retry starts after
 * every read that held it back has finished or lost its lease.
 */
export const ORDER_FACTS_OBSERVATION_WAIT_WEBHOOK_RETRY_MS =
  ORDER_FACTS_DIRECT_LEASE_MS + ORDER_FACTS_OBSERVATION_WAIT_RETRY_MS;
export const ORDER_FACTS_OBSERVATION_WAIT_REASON =
  "order_observation_in_flight" as const;
/**
 * Why an order a listing named was not written: the read by id returned an
 * older state of the order than the listing announced (a lagging read,
 * SEC205-N1). The reconcile sweep holds such an order back and comes for it
 * again, as it does for an order another job is still reading.
 */
export const ORDER_FACTS_READ_OLDER_THAN_LISTED_REASON =
  "order_read_older_than_listed" as const;
/**
 * Why an order a listing or a file named was not written: Shopify no longer
 * has it, and ProPo never stored it, so there is nothing to write. The first
 * import counts such an order as done: no later pass over the same file could
 * bring it back.
 */
export const ORDER_FACTS_GONE_BEFORE_STORED_REASON =
  "order_gone_before_stored" as const;
/**
 * A reconcile sweep that is left with only held-back orders comes back the
 * way a webhook job does: once no read that held it back can still be open.
 */
export const ORDER_FACTS_OBSERVATION_WAIT_RECONCILE_RETRY_MS =
  ORDER_FACTS_OBSERVATION_WAIT_WEBHOOK_RETRY_MS;
/**
 * A webhook job held back by another job's open read gets its attempt back,
 * this many times per job. After that a wait costs an attempt like any other
 * retry, so a job cannot wait for ever.
 */
export const ORDER_FACTS_OBSERVATION_WAIT_FREE_RETRIES = 10;
/**
 * How an import ends when it is still waiting for an order on its job's last
 * attempt: a recorded failure, not a job that stops with its run left open.
 */
export const ORDER_FACTS_OBSERVATION_WAIT_EXHAUSTED_CODE =
  "ORDER_FACTS_OBSERVATION_WAIT_EXHAUSTED" as const;
export const ORDER_FACTS_OBSERVATION_WAIT_EXHAUSTED_REASON =
  "order_observation_wait_exhausted" as const;
export const ORDER_FACTS_WINDOW_PAGE_SIZE = 50;
export const ORDER_FACTS_MAX_WINDOW_PAGES = 200;
export const ORDER_FACTS_RECONCILE_COALESCE_MS = 15 * 60 * 1000;
export const ORDER_LINE_IMPORT_ENVELOPE = 1_000_000;
/**
 * Order jobs have a queue and a worker slot of their own: an import or a
 * nightly reading of one store can run for a long time, and the product and
 * stock syncs of all stores must not wait for it (#362).
 */
export const ORDER_FACTS_CRON_QUEUE = "stocky-orders" as const;
export const ORDER_FACTS_SYNC_DOMAIN = "order_facts" as const;

export const ORDER_FACTS_BULK_SUBMITTER_MODULE =
  "app/lib/catalog-facts/ingest/bulk-operation-submitter.ts" as const;

export function isOrderFactsWebhookTopic(
  topic: string,
): topic is OrderFactsWebhookTopic {
  return (ORDER_FACTS_WEBHOOK_TOPICS as readonly string[]).includes(topic);
}

export function isLegacyOrderWebhookTopic(
  topic: string,
): topic is LegacyOrderWebhookTopic {
  return (LEGACY_ORDER_WEBHOOK_TOPICS as readonly string[]).includes(topic);
}
