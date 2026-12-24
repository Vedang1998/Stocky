-- Daily stock history stored as changes (#358).
-- Additive only: new columns on the two daily stock history tables, and the
-- history guard function replaced. No table, column, index or row is removed.
--
-- A day was one row per tracked variant and location, every day: about 190 GB
-- for one shop at the Pro plan's size over the 400 days kept. From here on a
-- day is either a full copy ("baseLocalDate" IS NULL) or holds only the rows
-- that differ from the day before it, on top of the full copy it names. The
-- days already stored are full copies and read as before.
--
-- A day is now written in parts. While parts are missing its header is
-- "partial" and carries the place to go on from; the guard lets a header
-- change only in that state.
--
-- Recovery: the new columns have defaults, so code from before this migration
-- still reads and writes the tables. Days captured by the new code must not be
-- read by the old code, which would take a day of changes for the whole day.

-- AlterTable
ALTER TABLE "DailyStockSnapshot"
  ADD COLUMN "baseLocalDate" VARCHAR(10),
  ADD COLUMN "partial" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "resumeAfterVariantGid" VARCHAR(256),
  ADD COLUMN "rowCount" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "onHandTotal" BIGINT,
  ADD COLUMN "unreportedLevelCount" INTEGER NOT NULL DEFAULT 0,
  -- Changes are changes to an earlier day.
  ADD CONSTRAINT "DailyStockSnapshot_base_before_day_check"
    CHECK ("baseLocalDate" IS NULL OR "baseLocalDate" < "localDate"),
  -- Only a day that is still being written has a place to go on from.
  ADD CONSTRAINT "DailyStockSnapshot_resume_only_partial_check"
    CHECK ("partial" OR "resumeAfterVariantGid" IS NULL),
  ADD CONSTRAINT "DailyStockSnapshot_row_count_check"
    CHECK ("rowCount" >= 0),
  ADD CONSTRAINT "DailyStockSnapshot_unreported_level_count_check"
    CHECK ("unreportedLevelCount" >= 0);

-- AlterTable
ALTER TABLE "DailyStockLevel"
  ADD COLUMN "listed" BOOLEAN NOT NULL DEFAULT true;

-- The days already stored are full copies: every listed row is stored, and
-- the day's totals are those of its rows.
--
-- Two things stand in the way of this one statement, and both are put back
-- before the migration commits. Row security is forced on both tables and
-- their policies name only the runtime role, so the tables' owner would see
-- no row and update none, without an error. And the guard refuses every
-- UPDATE. Both tables stay locked against every other session until the
-- migration commits, so nobody reads them in between. If the role running
-- this still cannot see the rows, the migration fails instead of leaving the
-- stored days without totals.
DO $totals$
DECLARE
  snapshot_forced boolean;
  level_forced boolean;
BEGIN
  SELECT relforcerowsecurity INTO STRICT snapshot_forced
  FROM pg_class WHERE oid = '"DailyStockSnapshot"'::regclass;
  SELECT relforcerowsecurity INTO STRICT level_forced
  FROM pg_class WHERE oid = '"DailyStockLevel"'::regclass;
  IF snapshot_forced THEN
    ALTER TABLE "DailyStockSnapshot" NO FORCE ROW LEVEL SECURITY;
  END IF;
  IF level_forced THEN
    ALTER TABLE "DailyStockLevel" NO FORCE ROW LEVEL SECURITY;
  END IF;
  IF row_security_active('"DailyStockSnapshot"'::regclass)
     OR row_security_active('"DailyStockLevel"'::regclass) THEN
    RAISE EXCEPTION 'daily_stock_history_totals_hidden'
      USING HINT = 'Run this migration as the owner of the daily stock history tables.';
  END IF;
  ALTER TABLE "DailyStockSnapshot" DISABLE TRIGGER trg_DailyStockSnapshot_guard;

  UPDATE "DailyStockSnapshot" AS snapshot
  SET "rowCount" = snapshot."levelCount",
      "onHandTotal" = totals."onHandTotal",
      "unreportedLevelCount" = COALESCE(totals."unreported", 0)
  FROM "DailyStockSnapshot" AS day
  LEFT JOIN (
    SELECT
      "shopId",
      "localDate",
      sum("onHandQuantity") AS "onHandTotal",
      count(*) FILTER (WHERE "onHandQuantity" IS NULL) AS "unreported"
    FROM "DailyStockLevel"
    GROUP BY "shopId", "localDate"
  ) AS totals
    ON totals."shopId" = day."shopId"
   AND totals."localDate" = day."localDate"
  WHERE day."id" = snapshot."id";

  ALTER TABLE "DailyStockSnapshot" ENABLE TRIGGER trg_DailyStockSnapshot_guard;
  IF snapshot_forced THEN
    ALTER TABLE "DailyStockSnapshot" FORCE ROW LEVEL SECURITY;
  END IF;
  IF level_forced THEN
    ALTER TABLE "DailyStockLevel" FORCE ROW LEVEL SECURITY;
  END IF;
END
$totals$;

-- History is written once. A level row is never updated. A day's header may
-- change only while the day is still being written in parts, and never in
-- what identifies the day; once the last part is in, it is final. Rows leave
-- through retention or shop erasure.
CREATE OR REPLACE FUNCTION stocky_daily_stock_history_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  -- Nested, because a level row has no "partial" to look at.
  IF TG_TABLE_NAME = 'DailyStockSnapshot' THEN
    IF OLD."partial"
       AND NEW."id" = OLD."id"
       AND NEW."shopId" = OLD."shopId"
       AND NEW."localDate" = OLD."localDate"
       AND NEW."timeZone" = OLD."timeZone"
       AND NEW."dayEndedAt" = OLD."dayEndedAt"
       AND NEW."createdAt" = OLD."createdAt"
       AND NEW."baseLocalDate" IS NOT DISTINCT FROM OLD."baseLocalDate"
    THEN
      RETURN NEW;
    END IF;
  END IF;
  RAISE EXCEPTION 'daily_stock_history_immutable'
    USING ERRCODE = '23514';
END;
$$;

REVOKE ALL ON FUNCTION stocky_daily_stock_history_guard() FROM PUBLIC;
