# Nightly order-history reconcile

Order facts (sales, refunds, order lines) arrive by webhook. A webhook that
Shopify never delivers leaves a gap that nothing else fills. The PR6 plan
(`docs/phases/phase-1/PR6_EMERGENCY_ORDER_REFUND_FACTS_PLAN.md`, section 11)
calls for a periodic `order-facts-reconcile` per shop; until December 2026
the job existed but nothing scheduled it. The owner decided on 11 December
2026 to run it nightly.

## What runs

The worker checks every shop every ten minutes
(`STOCKY_ORDER_RECONCILE_CHECK_INTERVAL_MS`, `0` turns it off). A shop is due
once a night, in its own time zone, at a fixed slot between 03:00 and 05:00:
the slot is 03:00 plus a minute offset (0–119) taken from a hash of the
shop's id, so shops in one time zone do not all start together. Once due, the
shop stays due until the end of its local day.

When a shop is due the worker creates one `order-facts-reconcile` durable job
with payload `{ reason: "nightly", mode: "window_sweep", localDate }` and the
idempotency key `order-facts-reconcile:nightly:<shopId>:<localDate>`. The key
makes it one job per shop-local day across passes and worker processes. The
job is a window sweep: it re-reads every order Shopify updated inside the
accessible history window and applies each with the same applicator as
webhooks. Orders outside the window are not touched.

A shop is skipped for the pass (and tried again on the next one) when:

- its time zone has not synced yet;
- its order history has not been imported since it was installed or
  reinstalled, or an import is queued or running;
- another order reconcile is already queued or running.

Code: `app/lib/order-facts/sync/nightly.server.ts` (slot and planning),
`app/jobs/workers/order-facts-nightly.ts` (the loop),
`enqueueOrderFactsReconcile` and `orderFactsImportSettled` in
`app/jobs/queue.server.ts`.

## Not covered

- The sampled drift check of plan section 11, item 2 (refetch a sample of
  live facts and compare), is a separate reconcile mode and is not scheduled
  here.
- Refunds and edits outside the history window stay unhealed, as the plan
  says.
