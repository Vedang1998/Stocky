-- Forecast rows by the purchase order they went on (#325, finding R325-8).
-- Additive only: one index. Cancelling an order or deleting a draft opens the
-- forecast rows that name it; without this index that read every row of the
-- shop's forecasts, also for an order that never came from a forecast.

-- CreateIndex
CREATE INDEX "ReplenishmentWorksheetLine_shopId_purchaseOrderId_idx" ON "ReplenishmentWorksheetLine"("shopId", "purchaseOrderId");
