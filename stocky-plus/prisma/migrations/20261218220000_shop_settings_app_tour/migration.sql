-- When someone on the store closed or finished the first-run tour on Home.
-- Additive only: one new nullable column, null for every existing row, so
-- every store installed before this migration sees the tour once.
-- Rollback: drop the column. Every store then sees the tour again on Home.

-- AlterTable
ALTER TABLE "ShopSettings" ADD COLUMN "appTourClosedAt" TIMESTAMP(3);
