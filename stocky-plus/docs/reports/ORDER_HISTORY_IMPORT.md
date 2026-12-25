# Order-history import

Owner decision, 2026-12-23: import more than a year of orders when a store
installs. The target is two years (730 days). That is as long as a
worksheet's sales period can be, and it holds two of every season.

## Order of work

1. **Recent orders first.** The import at install (`order-facts-sync`) exports
   the orders of the 62 days before it starts. That is the 60 days it accounts
   for, plus two so that the oldest day is complete in every time zone. The
   store can work with ProPo as soon as this is in. It waits for Shopify's
   export as long as that keeps growing, without using up its attempts, and
   gives up after about an hour without growth.
   When Shopify reports the export as failed, or no longer knows it, the job's
   next attempt asks for a new one.
2. **Older orders behind it.** The worker's ten-minute pass over the shops
   (`STOCKY_ORDER_RECONCILE_CHECK_INTERVAL_MS`) then creates one
   `order-facts-history` job per shop. It reads back from the recent orders,
   one shop-local day at a time, newest first, until it reaches two years.

One day per listing keeps each listing below Shopify's limit of 25,000 objects
in a connection.

## Stopping and carrying on

- One worker serves every shop, so a pass starts no new order after 20
  seconds. Its position (day and page) is saved, and the next pass goes on
  from there. In the queue the job comes after all other work.
- Orders are written by the same applicator as webhooks and the nightly
  reconcile, so reading an order twice stores it once.
- Passes that read on are free. Only failed ones count towards the job's 25
  attempts, ten minutes apart. If a job gives up, a new one starts the next
  UTC day at the saved position.
- If the worker stops in the middle of a pass, the job is handed back within
  about two minutes and goes on from the saved position (R-196 in
  `docs/RISK_REGISTER.md`). That costs one attempt.
- An order that cannot be written (another job is reading it, or Shopify
  returned an incomplete answer) is tried in five passes; one whose answer
  can never be stored is not waited for. The import then goes on without it
  and records the data issue `order_facts_history_orders_skipped`, which names
  the day and the orders. That day counts as covered.
- Orders left out are read again by a new job on the next UTC day, and once a
  day after that, until they are stored. The data issue then closes
  (`skipped-orders.ts`).
- A first import that is running when a release changes its export query cannot
  go on with the old export: its next attempt starts again with a new one.

## What counts as covered

The state is in the shop's sync cursor `order_facts_history`. `from` is the
first day of the history: every day from there on has been read through.
Reports, worksheets and Smart Forecast take the start of the history from it
(`loadSalesCoverage`), so a day that is still being filled in is "missing",
never "no sales". Until the job has run, the start is 60 days before the last
install. A state from before the last install is ignored, and the import runs
again.

More history does not change a saved worksheet: it keeps the sales, period and
coverage it was generated with. A new worksheet, a report or a Smart Forecast
opened later uses the days that are covered by then.

A worksheet run before the first order import has finished (the last 62 days)
counts only the orders that were in by then. It records that status, and the
worksheet, the replenishment table, Home and the Low stock report warn that its
numbers can be too low until the forecast is run again, also after the import
has finished.

## Without `read_all_orders`

If the shop has not granted the scope, the state is `limited`, nothing older
is read, and the history starts 60 days before the import at install. The
shop is asked again once a week.

## What the merchant sees

**Home → Shopify sync** gives the day the history goes back to, and whether
older orders are still being added.

## How long it takes

Each order takes a few Shopify requests, one order after another. No store
measurement exists yet. Against a stand-in that answers in 80 ms it read 4 to
5 orders a second. A store with tens of orders a day should take hours,
and one with hundreds a day should take a day or more.

Code: `app/lib/order-facts/sync/history.ts`, `history-state.ts` and
`history-schedule.server.ts`; `enqueueOrderFactsHistory` in
`app/jobs/queue.server.ts`.
