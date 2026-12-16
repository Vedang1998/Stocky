-- Stored plan end for a subscription that will not renew (security review
-- R172-1, risk R-207).
-- Additive only: one new nullable column, null for every existing row.
-- "ShopSettings"."subscriptionEndsAt" is the end of the current billing
-- period when the last read of the plan showed a cancellation scheduled for
-- the end of the cycle. Shopify sends no webhook when that cancellation takes
-- effect, so the stored-plan gate refuses changes once this time has passed,
-- until the plan is read again (Billing or Replenishment). Null means the
-- subscription renews, or there is no plan, or Shopify gave no period end.
-- Tenant RLS and grants on "ShopSettings" are table-level and already apply.
--
-- Rollback: drop the column. Shops with a scheduled cancellation then keep
-- plan features after the period ends until the plan is read again, as
-- before this migration.

-- AlterTable
ALTER TABLE "ShopSettings" ADD COLUMN "subscriptionEndsAt" TIMESTAMP(3);
