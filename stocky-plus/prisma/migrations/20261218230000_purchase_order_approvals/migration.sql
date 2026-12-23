-- Purchase order approvals (F-053). Additive: nullable columns, a flag that
-- starts false and a setting that is off by default, so existing orders and shops behave as before.
-- Rollback: drop the seven columns and the two constraints; no data depends on
-- them while approvals are off.

ALTER TABLE "PurchaseOrder"
  ADD COLUMN "approvedVersion" INTEGER,
  ADD COLUMN "approvedAt" TIMESTAMP(3),
  ADD COLUMN "approvedByUserId" VARCHAR(64),
  ADD COLUMN "approvalRequired" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "PurchaseOrder"
  ADD CONSTRAINT "PurchaseOrder_approval_check" CHECK (
    ("approvedVersion" IS NULL AND "approvedAt" IS NULL AND "approvedByUserId" IS NULL)
    OR ("approvedVersion" >= 1 AND "approvedAt" IS NOT NULL AND "approvedByUserId" IS NOT NULL)
  );

ALTER TABLE "ReplenishmentSettings"
  ADD COLUMN "purchaseOrderApprovalRequired" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "purchaseOrderApprovalMinimum" DECIMAL(12,2),
  ADD COLUMN "purchaseOrderApprovalCurrency" VARCHAR(3);

ALTER TABLE "ReplenishmentSettings"
  ADD CONSTRAINT "ReplenishmentSettings_po_approval_minimum_check" CHECK (
    ("purchaseOrderApprovalMinimum" IS NULL AND "purchaseOrderApprovalCurrency" IS NULL)
    OR ("purchaseOrderApprovalMinimum" > 0 AND "purchaseOrderApprovalCurrency" ~ '^[A-Z]{3}$')
  );
