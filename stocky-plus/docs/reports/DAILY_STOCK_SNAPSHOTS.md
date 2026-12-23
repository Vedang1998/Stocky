# Daily stock snapshots

The stored history behind historical stock on hand (F-098). Shopify does not
serve inventory levels for a past date, so the app keeps its own copy: once a
day, per shop, the stock the shop closed the day with.

Code: `app/lib/stock-history/`, loop in `app/jobs/workers/daily-stock-snapshots.ts`.

## What a snapshot is

| Table | One row per | Holds |
| --- | --- | --- |
| `DailyStockSnapshot` | shop and calendar day | `localDate`, the time zone used, when the day ended, when it was captured, the number of levels and their on-hand total, and how the day is stored |
| `DailyStockLevel` | shop, day, variant and location, for the levels the day stores | available, on hand, cost per item and price as they were at capture |

- `localDate` is a `YYYY-MM-DD` day in the shop's own time zone
  (`Shop.ianaTimezone`), never UTC or the server's zone. The zone used is
  stored on the snapshot, so a later change of the shop's zone does not
  relabel old days.
- The rows are the ones the Stock on hand report lists
  (`METRIC_DEFINITIONS.md` §9.3): live, active inventory levels of tracked
  items whose variant, product and location exist. A quantity Shopify had not
  reported is stored as null, not zero.
- Cost and price are copied at capture, so a report on a past date can value
  stock at that day's cost and price instead of today's.
- Quantities are the app's Shopify facts when the day was captured. They are
  as fresh as the sync was at that moment.

## How a day is stored

Most levels do not change from one day to the next, so a day does not store
them again (#358).

- A day is a **full copy** (`baseLocalDate` is null: one row for every level)
  or a day of **changes** (`baseLocalDate` names its full copy: one row for
  every level that is new or differs from the day before in quantity, cost or
  price, and one row with `listed` false for every level that is no longer
  listed).
- The stock on a day is the newest row of each variant and location among the
  days from its full copy up to the day itself, without the rows that have
  `listed` false. `app/lib/stock-history/read.server.ts` is that rule; every
  reader goes through it.
- A new full copy is made on a shop's first day, 90 days after the last one,
  and as soon as the changes stored since the last one add up to as many rows
  as it holds. Reading a day therefore never takes more than about twice the
  rows of one full copy.
- `levelCount`, `onHandTotal` and `unreportedLevelCount` are the day's whole
  stock, whatever it stores; `rowCount` is the number of rows it stores.
- Days captured before this change are full copies and read as before.

## When a day is captured

The worker looks at every shop every ten minutes
(`STOCKY_STOCK_SNAPSHOT_INTERVAL_MS`, `0` turns it off). A shop's day is
captured when all of these hold:

1. The day has ended in the shop's time zone, no more than six hours ago.
   Stock read later than that is no longer what the day closed with.
2. The shop's time zone is known.
3. The first import of locations, catalog and inventory levels has finished.
4. The day has no snapshot yet.

A day is written in parts of 2,500 variants, each part in its own
transaction. While parts are missing the day is `partial`: it remembers the
last variant stored (`resumeAfterVariantGid`) and no reader sees it. A run
that is cut off, or whose part fails, is carried on by the next pass from
that variant, for as long as the six-hour window is open. A second worker, a
retry or a restart stores no part twice and writes nothing for a day that is
complete.

- The parts are stored one after the other, so a day's levels are those of
  the minutes its parts were stored, not of one instant.
- A day whose window closes before its last part is stored is not captured;
  what was stored of it is removed when the next day starts.
- A day older than one that is captured or under way is never added: the days
  after it are stored as changes to what came before them.
- A shop's days are started one at a time, under a database lock named after
  the shop, so the days a new day is compared with are settled before its
  first part is stored.

## Deploying

Run `npm run tenant:enforcement:apply -- --apply` right after
`prisma migrate deploy`, on every deploy. The migration creates the two tables;
the apply step gives the runtime role its grants and row-level policies on
them. Until it has run, the worker cannot read or write the tables: each
capture fails with a permission error (nothing is exposed), and a day whose
six-hour window passes in that state is lost. The apply step must be the
version that matches a parent on its real key (SEC-19) and that checks grants
per table (SEC-22); an older one refuses to run again once a day has been
captured, or once the database is in use. While the apply step runs, the
worker and the app have no access to any merchant table for a second or more;
the procedure is "A later migration that adds a merchant table" in
`docs/phases/phase-1/PR3_DATABASE_ENFORCEMENT_RUNBOOK.md`.

## Reading it

- A day **with** a `DailyStockSnapshot` row was captured. `levelCount` 0 means
  the shop had no tracked stock that day.
- A day **without** a row was not captured: it is before the shop's first
  snapshot, or the worker was not running during that day's six-hour window,
  or the shop was not ready (rules 2 and 3). Say so; do not show zeros and do
  not substitute another day.
- A row with `partial` true is a day still being written. It is not a
  captured day: filter `partial: false`.
- `capturedAt − dayEndedAt` is how long after midnight the run that stored
  the day's last part began; the stock was read in the minute or so after.
- Read days through `db.dailyStockSnapshot`. Read levels through the readers
  in `app/lib/analytics/stock-history.server.ts`, or build on
  `read.server.ts`; a day's own `DailyStockLevel` rows are only its changes.

## Limits

- History starts the day after this ships for each shop. Earlier days cannot
  be reconstructed.
- 400 days are kept per shop, counted back from the newest captured day. Older
  days are deleted when a new day is captured, at most 120 days in one run. A
  full copy stays until the last day that builds on it is older than that, so
  up to 90 more days can be on disk; they are still readable.
- Level rows are never updated, and a day's row only while its parts are being
  written, never in what identifies it; the database refuses anything else
  (`stocky_daily_stock_history_guard`). Rows leave through retention or shop
  erasure.
- Capture is not tied to a plan. Whether a shop may see the report is the
  report's decision.
- Size: a full copy is one row per tracked variant and location, about 550
  bytes with its indexes; a day of changes is one row per level that changed.
  A shop where 1% of the levels change a day stores about 2% of what a full
  copy every day would take. At the Pro plan's 50,000 variants and 15
  locations that is about 4 GB over 400 days instead of about 190 GB.

## Rolling back

The migration `20261223130000_daily_stock_history_changes` only adds columns,
and the earlier code still runs on them. Once the new code has captured a
day, the earlier code must not read the history: it would take a day of
changes for the whole day.

Before the earlier code is put back, remove the days it cannot read, as the
owner of the tables (the migration role):

```sql
BEGIN;
ALTER TABLE "DailyStockSnapshot" NO FORCE ROW LEVEL SECURITY;
DELETE FROM "DailyStockSnapshot" WHERE "baseLocalDate" IS NOT NULL OR "partial";
ALTER TABLE "DailyStockSnapshot" FORCE ROW LEVEL SECURITY;
COMMIT;
```

Row security is forced on the table and its policies name only the runtime
role, so without the two `ALTER TABLE` lines the owner sees no row and the
`DELETE` reports `DELETE 0` without an error. Check that it reports the
number of days of changes. Their levels go with them. The full copies stay,
and the earlier code reads them correctly; the days removed are lost and
cannot be captured again.

Days the earlier code captures after that carry no totals. Before this code
is deployed again, give them their totals by running the migration's
`DO $totals$` block once more.
