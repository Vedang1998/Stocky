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
with payload `{ reason: "nightly", mode: "incremental", localDate }`, the
idempotency key `order-facts-reconcile:nightly:<shopId>:<localDate>` and at
most 40 attempts. The key makes it one job per shop-local day across passes
and worker processes.

The job is incremental (plan section 11, item 1): it reads the orders
Shopify updated since the watermark of the last complete run, less one hour
of overlap, inside the accessible history window, and applies each with the
same applicator as webhooks. The first run for a shop has no watermark and
reads the whole window. A complete run moves the watermark to the newest
order it read. Orders outside the window are not touched.

In the worker's queue a reconcile waits behind first imports, so a new store
is not kept waiting while other stores' stored orders are checked. The
granted scopes and the shop's currency are read once for every page of 50
orders, not for every order: an order costs one request to Shopify.

- **Long listings.** One attempt reads at most 200 pages of 50 orders. When
  more remain, the attempt saves where it stopped (sync cursor
  `order_facts_reconcile_resume`: the job id, the listing query, the page
  cursor and the newest order read) and the next attempt continues from
  there. A position belongs to one job; another job starts from the top.
  40 attempts cover 400,000 orders in one run.
- **Orders it cannot apply.** The nightly job ends after one full pass even
  if some orders could not be applied. Its watermark does not move, so the
  next night reads those orders again, and the order-facts health record
  shows them as incomplete meanwhile. One bad order therefore costs one pass
  a night, not a retry of the whole pass. This holds across attempts: the
  saved position also counts the orders earlier attempts could not apply, so
  a run is complete only when no attempt left one. An order that can never be
  applied keeps the watermark where it is, so each night reads everything
  changed since then, growing toward the whole window; health shows it until
  it is fixed. Other reconcile jobs keep their retries.

A shop is skipped for the pass (and tried again on the next one) when:

- its time zone has not synced yet;
- its order history has not been imported since it was installed or
  reinstalled, or an import is queued or running;
- another order reconcile is already queued or running.

Code: `app/lib/order-facts/sync/nightly.server.ts` (slot and planning),
`app/jobs/workers/order-facts-nightly.ts` (the loop),
`enqueueOrderFactsReconcile` and `orderFactsImportSettled` in
`app/jobs/queue.server.ts`.

## Products, locations and stock

The same loop queues one full catalog sync a night, in the shop's same slot
(`catalog-sync-nightly.ts`, `enqueueNightlyCatalogSync`). It is the sync that
runs after an install, so the same rules decide which figure is newer and
whether something missing from Shopify is removed. It is skipped while a
catalog sync of the shop runs or when one ended less than six hours ago, and
tried again on the next pass. It waits for every other job in its queue, so a
new shop's first sync goes first. A shop whose time zone is not known goes by
UTC. Home warns when the last full read is more than 48 hours old.

Shopify sends no webhook when only committed stock changes. Shipping an order
lowers on hand and committed and leaves available alone, so units on hand can
be too high from the shipment until the item's next stock webhook or this
sync: at most about a day. Available stock is not affected.

## Not covered

- The sampled drift check of plan section 11, item 2 (refetch a sample of
  live facts and compare), is a separate reconcile mode and is not scheduled
  here.
- Refunds and edits outside the history window stay unhealed, as the plan
  says.
- A job backing off after errors keeps the shop's later nights waiting
  (`already_pending`). So does one left `RUNNING` by a worker that died, until
  the worker hands it back about a minute later. Once the job in
  the way is more than a day old, the loop logs a warning once a night naming the shop,
  the job id, its state and when it was created ("Nightly order reconcile for
  … is blocked by job …"), and the pass summary counts it as blocked over a
  day. Clearing the job is an operator step. See R-196 in
  `docs/RISK_REGISTER.md`.
