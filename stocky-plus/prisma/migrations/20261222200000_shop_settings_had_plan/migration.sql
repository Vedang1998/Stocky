-- Whether an active plan was ever stored for the shop. Additive: a constant
-- default, so no rewrite. A plan active now sets it when it is next replaced.
-- Rollback: ALTER TABLE "ShopSettings" DROP COLUMN "hadPlan";
ALTER TABLE "ShopSettings" ADD COLUMN "hadPlan" BOOLEAN NOT NULL DEFAULT false;
