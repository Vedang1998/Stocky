-- History of planning levels changed by a bulk "Set levels" save on a
-- replenishment worksheet (owner decision 2026-12-11, finding F6).
-- Additive only: one new merchant table and one trigger function.
-- "ReplenishmentLevelChange" has one row for every variant whose levels a
-- bulk save changed, with the five levels before and after the save. No
-- existing table or row is altered; saves made before this migration get no
-- rows. Tenant RLS, the shopId immutability trigger and runtime grants
-- (write-once: no DELETE for the app role) are applied by
-- tenant:enforcement:apply from the manifest, as for every merchant table.
--
-- Rollback: drop the table, then the function. That loses the recorded
-- history and nothing else; the levels themselves are not touched.

-- CreateTable
CREATE TABLE "ReplenishmentLevelChange" (
    "id" TEXT NOT NULL,
    "shopId" TEXT NOT NULL,
    "batchId" VARCHAR(64) NOT NULL,
    "variantGid" VARCHAR(256) NOT NULL,
    "scopeKey" VARCHAR(256) NOT NULL,
    "beforeMinimumQuantity" INTEGER,
    "beforeShelfLimitQuantity" INTEGER,
    "beforeReorderPointQuantity" INTEGER,
    "beforeSafetyStockQuantity" INTEGER,
    "beforeLeadTimeDays" INTEGER,
    "afterMinimumQuantity" INTEGER,
    "afterShelfLimitQuantity" INTEGER,
    "afterReorderPointQuantity" INTEGER,
    "afterSafetyStockQuantity" INTEGER,
    "afterLeadTimeDays" INTEGER,
    "byUserId" VARCHAR(64),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ReplenishmentLevelChange_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "ReplenishmentLevelChange_levels_nonnegative" CHECK (
      COALESCE("beforeMinimumQuantity", 0) >= 0
      AND COALESCE("beforeShelfLimitQuantity", 0) >= 0
      AND COALESCE("beforeReorderPointQuantity", 0) >= 0
      AND COALESCE("beforeSafetyStockQuantity", 0) >= 0
      AND COALESCE("beforeLeadTimeDays", 0) >= 0
      AND COALESCE("afterMinimumQuantity", 0) >= 0
      AND COALESCE("afterShelfLimitQuantity", 0) >= 0
      AND COALESCE("afterReorderPointQuantity", 0) >= 0
      AND COALESCE("afterSafetyStockQuantity", 0) >= 0
      AND COALESCE("afterLeadTimeDays", 0) >= 0
    ),
    -- A row records a change: the levels after differ from the levels before.
    CONSTRAINT "ReplenishmentLevelChange_changed" CHECK (
      ROW("beforeMinimumQuantity", "beforeShelfLimitQuantity",
          "beforeReorderPointQuantity", "beforeSafetyStockQuantity",
          "beforeLeadTimeDays")
      IS DISTINCT FROM
      ROW("afterMinimumQuantity", "afterShelfLimitQuantity",
          "afterReorderPointQuantity", "afterSafetyStockQuantity",
          "afterLeadTimeDays")
    )
);

-- CreateIndex
CREATE INDEX "ReplenishmentLevelChange_shopId_createdAt_idx" ON "ReplenishmentLevelChange"("shopId", "createdAt");

-- CreateIndex
CREATE INDEX "ReplenishmentLevelChange_shopId_batchId_idx" ON "ReplenishmentLevelChange"("shopId", "batchId");

-- CreateIndex
CREATE INDEX "ReplenishmentLevelChange_shopId_variantGid_scopeKey_createdAt_idx" ON "ReplenishmentLevelChange"("shopId", "variantGid", "scopeKey", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "ReplenishmentLevelChange_shopId_id_key" ON "ReplenishmentLevelChange"("shopId", "id");

-- AddForeignKey
ALTER TABLE "ReplenishmentLevelChange" ADD CONSTRAINT "ReplenishmentLevelChange_shopId_fkey" FOREIGN KEY ("shopId") REFERENCES "Shop"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;

-- A row cannot be changed: every UPDATE is refused, whoever issues it.
-- DELETE is not refused here, because rows have to go with the shop
-- (erasure); the app role has no DELETE grant and the app has no code that
-- deletes one.
CREATE OR REPLACE FUNCTION stocky_replenishment_level_change_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION 'replenishment_level_change_immutable'
    USING ERRCODE = '23514';
END;
$$;

REVOKE ALL ON FUNCTION stocky_replenishment_level_change_guard() FROM PUBLIC;

DROP TRIGGER IF EXISTS trg_ReplenishmentLevelChange_guard ON "ReplenishmentLevelChange";
CREATE TRIGGER trg_ReplenishmentLevelChange_guard
  BEFORE UPDATE ON "ReplenishmentLevelChange"
  FOR EACH ROW
  EXECUTE FUNCTION stocky_replenishment_level_change_guard();
