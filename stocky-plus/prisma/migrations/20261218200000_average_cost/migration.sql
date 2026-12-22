-- Average unit cost, Stocky's way (Q-005, owner decision 2026-12-18).
-- Additive only: two enums, two new merchant tables, one trigger function and
-- one column with a default on "ReplenishmentSettings" (the shop's switch for
-- sending averages to Shopify's cost per item, off).
-- "VariantAverageCost" holds each variant's current average in shop
-- currency; "AverageCostEvent" records every change to it, written once.
-- No existing table or row is altered; receipts posted before this migration
-- move no average. Tenant RLS, the shopId immutability trigger and runtime
-- grants (VariantAverageCost: DML; AverageCostEvent: write-once, no DELETE
-- for the app role) are applied by tenant:enforcement:apply from the
-- manifest, as for every merchant table.
--
-- Rollback: drop both tables, the function, both enums and the settings
-- column. That loses the averages, their history and the switch, and nothing
-- else; costs already sent to Shopify stay there.

-- CreateEnum
CREATE TYPE "AverageCostEventKind" AS ENUM ('OPENING', 'RECEIPT', 'RECEIPT_REVERSAL');

-- CreateEnum
CREATE TYPE "AverageCostRule" AS ENUM ('OPENING', 'FIRST_COST', 'WEIGHTED', 'NEGATIVE_STOCK_RESET', 'KEPT_STOCK_WOULD_BE_NEGATIVE', 'KEPT_NO_STOCK_LEFT', 'KEPT_COST_WOULD_BE_NEGATIVE', 'RESTORED');

-- AlterTable
ALTER TABLE "ReplenishmentSettings" ADD COLUMN     "syncAverageCostToShopify" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "VariantAverageCost" (
    "id" TEXT NOT NULL,
    "shopId" TEXT NOT NULL,
    "variantGid" VARCHAR(256) NOT NULL,
    "averageCost" DECIMAL(20,6),
    "currencyCode" VARCHAR(8),
    "lastEventId" VARCHAR(64),
    "shopifyCostPending" BOOLEAN NOT NULL DEFAULT false,
    "shopifyCost" DECIMAL(20,2),
    "shopifyCostSentAt" TIMESTAMP(3),
    "shopifyCostError" VARCHAR(1000),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "VariantAverageCost_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "VariantAverageCost_cost_nonnegative" CHECK (COALESCE("averageCost", 0) >= 0),
    -- An average always comes with its currency and the event that set it.
    CONSTRAINT "VariantAverageCost_cost_complete" CHECK (
      ("averageCost" IS NULL AND "currencyCode" IS NULL AND "lastEventId" IS NULL)
      OR ("averageCost" IS NOT NULL AND "currencyCode" IS NOT NULL AND "lastEventId" IS NOT NULL)
    )
);

-- CreateTable
CREATE TABLE "AverageCostEvent" (
    "id" TEXT NOT NULL,
    "shopId" TEXT NOT NULL,
    "variantGid" VARCHAR(256) NOT NULL,
    "kind" "AverageCostEventKind" NOT NULL,
    "rule" "AverageCostRule" NOT NULL,
    "quantity" INTEGER NOT NULL,
    "unitCost" DECIMAL(20,6) NOT NULL,
    "stockBefore" INTEGER,
    "averageBefore" DECIMAL(20,6),
    "averageAfter" DECIMAL(20,6),
    "currencyCode" VARCHAR(8) NOT NULL,
    "source" VARCHAR(32),
    "purchaseOrderId" VARCHAR(64),
    "receiptId" VARCHAR(64),
    "receiptLineId" VARCHAR(64),
    "actorType" VARCHAR(16) NOT NULL,
    "actorId" VARCHAR(64),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AverageCostEvent_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "AverageCostEvent_costs_nonnegative" CHECK (
      "unitCost" >= 0
      AND COALESCE("averageAfter", 0) >= 0
      AND COALESCE("averageBefore", 0) >= 0
    ),
    -- Only a reversal that puts back "no average yet" leaves no average.
    CONSTRAINT "AverageCostEvent_average_after_present" CHECK (
      "averageAfter" IS NOT NULL OR ("kind" = 'RECEIPT_REVERSAL' AND "rule" = 'RESTORED')
    ),
    -- An opening sets a cost without units; a receipt adds units and a
    -- reversal takes them out, each with the stock it was weighed against.
    CONSTRAINT "AverageCostEvent_kind_shape" CHECK (
      ("kind" = 'OPENING' AND "quantity" = 0 AND "rule" = 'OPENING'
        AND "stockBefore" IS NULL AND "receiptLineId" IS NULL)
      OR ("kind" = 'RECEIPT' AND "quantity" > 0 AND "rule" <> 'OPENING'
        AND "stockBefore" IS NOT NULL AND "receiptLineId" IS NOT NULL)
      OR ("kind" = 'RECEIPT_REVERSAL' AND "quantity" < 0 AND "rule" <> 'OPENING'
        AND "stockBefore" IS NOT NULL AND "receiptLineId" IS NOT NULL)
    )
);

-- CreateIndex
CREATE UNIQUE INDEX "VariantAverageCost_shopId_id_key" ON "VariantAverageCost"("shopId", "id");

-- CreateIndex
CREATE INDEX "VariantAverageCost_shopId_shopifyCostPending_idx" ON "VariantAverageCost"("shopId", "shopifyCostPending");

-- CreateIndex
CREATE UNIQUE INDEX "VariantAverageCost_shopId_variantGid_key" ON "VariantAverageCost"("shopId", "variantGid");

-- CreateIndex
CREATE INDEX "AverageCostEvent_shopId_variantGid_createdAt_idx" ON "AverageCostEvent"("shopId", "variantGid", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "AverageCostEvent_shopId_id_key" ON "AverageCostEvent"("shopId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "AverageCostEvent_shopId_receiptLineId_kind_key" ON "AverageCostEvent"("shopId", "receiptLineId", "kind");

-- AddForeignKey
ALTER TABLE "VariantAverageCost" ADD CONSTRAINT "VariantAverageCost_shopId_fkey" FOREIGN KEY ("shopId") REFERENCES "Shop"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "AverageCostEvent" ADD CONSTRAINT "AverageCostEvent_shopId_fkey" FOREIGN KEY ("shopId") REFERENCES "Shop"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;

-- An event cannot be changed: every UPDATE is refused, whoever issues it.
-- DELETE is not refused here, because rows have to go with the shop
-- (erasure); the app role has no DELETE grant and the app has no code that
-- deletes one.
CREATE OR REPLACE FUNCTION stocky_average_cost_event_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION 'average_cost_event_immutable'
    USING ERRCODE = '23514';
END;
$$;

REVOKE ALL ON FUNCTION stocky_average_cost_event_guard() FROM PUBLIC;

DROP TRIGGER IF EXISTS trg_AverageCostEvent_guard ON "AverageCostEvent";
CREATE TRIGGER trg_AverageCostEvent_guard
  BEFORE UPDATE ON "AverageCostEvent"
  FOR EACH ROW
  EXECUTE FUNCTION stocky_average_cost_event_guard();
