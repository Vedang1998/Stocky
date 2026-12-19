-- Additive: the free trial's end as of the last plan read, for the in-app
-- trial reminder. Nullable, no backfill: the next plan read fills it.
-- Rollback: ALTER TABLE "ShopSettings" DROP COLUMN "trialEndsAt";
ALTER TABLE "ShopSettings" ADD COLUMN "trialEndsAt" TIMESTAMP(3);
