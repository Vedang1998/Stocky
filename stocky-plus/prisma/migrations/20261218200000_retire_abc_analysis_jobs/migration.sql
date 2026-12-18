-- Retire the weekly ABC analysis job (abc-analysis-shop). The Buying Table
-- was its only reader of "VariantAbcClass" and is gone; the code that
-- enqueued, dispatched and ran the job is removed in the same change, and
-- its envelope sources (abc_analysis, weekly_abc_analysis) are no longer
-- approved.
--
-- Data only. No table, column, index or constraint changes: the
-- "VariantAbcClass" table and its rows stay in place.
--
-- An open job of the retired type could otherwise never finish: the
-- dispatcher refuses its envelope source on every claim, so it would return
-- to PENDING at each lease expiry and log the same error for ever. Each open
-- one is cancelled here, with the same transition and fields the webhook
-- intake uses to cancel a job (PENDING, DISPATCH_LEASED, ENQUEUED, RUNNING
-- and RETRY_WAIT may all move to CANCELLED under
-- stocky_durable_job_transition_guard). No production database has run the
-- job, so this is expected to touch rows only in development databases.
--
-- Rollback: none needed. Cancelled rows stay as a record; finished rows are
-- untouched.

UPDATE "DurableJob"
SET
  "state" = 'CANCELLED',
  "cancelledAt" = CURRENT_TIMESTAMP,
  "failureCode" = 'job_type_retired',
  "failureSummary" = 'Cancelled: the weekly ABC analysis job was retired with the Buying Table',
  "leaseOwner" = NULL,
  "leaseExpiresAt" = NULL,
  "updatedAt" = CURRENT_TIMESTAMP
WHERE "jobType" = 'abc-analysis-shop'
  AND "state" IN ('PENDING', 'DISPATCH_LEASED', 'ENQUEUED', 'RUNNING', 'RETRY_WAIT');
