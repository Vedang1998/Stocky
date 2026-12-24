-- Save offer: what a store accepted instead of cancelling, and the credit for
-- each monthly bill it covers. Additive. Both tables are control-plane only.
--
-- Neither table has a "shopId" column: stocky_privacy_erase_shop_batch deletes
-- from every table that has one, and SaveOffer must outlive the shop.

CREATE TYPE "SaveOfferCreditStatus" AS ENUM ('SENDING', 'SENT', 'APPLIED', 'FAILED', 'ABANDONED');

CREATE TABLE "SaveOffer" (
    "id" TEXT NOT NULL,
    "shopDomain" VARCHAR(255) NOT NULL,
    "tier" INTEGER NOT NULL,
    "percentOff" INTEGER NOT NULL,
    "billCount" INTEGER NOT NULL,
    "acceptedAt" TIMESTAMP(3) NOT NULL,
    "shopifyShopId" VARCHAR(32),
    "endedAt" TIMESTAMP(3),
    "nextCheckAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SaveOffer_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "SaveOffer_tier_check" CHECK ("tier" IN (1, 2)),
    CONSTRAINT "SaveOffer_percentOff_check" CHECK ("percentOff" BETWEEN 1 AND 50),
    CONSTRAINT "SaveOffer_billCount_check" CHECK ("billCount" BETWEEN 1 AND 3)
);

CREATE UNIQUE INDEX "SaveOffer_shopDomain_tier_key" ON "SaveOffer"("shopDomain", "tier");
CREATE INDEX "SaveOffer_endedAt_nextCheckAt_idx" ON "SaveOffer"("endedAt", "nextCheckAt");
-- A store has at most one offer running, whatever two requests do at once.
CREATE UNIQUE INDEX "SaveOffer_one_running_per_shop_key" ON "SaveOffer"("shopDomain") WHERE "endedAt" IS NULL;

CREATE TABLE "SaveOfferCredit" (
    "id" TEXT NOT NULL,
    "offerId" TEXT NOT NULL,
    "number" INTEGER NOT NULL,
    "cycleStartsAt" TIMESTAMP(3) NOT NULL,
    "amount" DECIMAL(12,2) NOT NULL,
    "currencyCode" VARCHAR(8) NOT NULL,
    "status" "SaveOfferCreditStatus" NOT NULL DEFAULT 'SENDING',
    "attempt" INTEGER NOT NULL DEFAULT 1,
    "attemptedAt" TIMESTAMP(3) NOT NULL,
    "unconfirmed" INTEGER NOT NULL DEFAULT 0,
    "lastErrorCode" VARCHAR(64),

    CONSTRAINT "SaveOfferCredit_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "SaveOfferCredit_number_check" CHECK ("number" BETWEEN 1 AND 3),
    CONSTRAINT "SaveOfferCredit_amount_check" CHECK ("amount" > 0)
);

CREATE UNIQUE INDEX "SaveOfferCredit_offerId_number_key" ON "SaveOfferCredit"("offerId", "number");
CREATE UNIQUE INDEX "SaveOfferCredit_offerId_cycleStartsAt_key" ON "SaveOfferCredit"("offerId", "cycleStartsAt");

ALTER TABLE "SaveOfferCredit" ADD CONSTRAINT "SaveOfferCredit_offerId_fkey"
  FOREIGN KEY ("offerId") REFERENCES "SaveOffer"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Control-plane RLS + grants (same pattern as PrivacyRequest).
ALTER TABLE "SaveOffer" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "SaveOffer" FORCE ROW LEVEL SECURITY;
ALTER TABLE "SaveOfferCredit" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "SaveOfferCredit" FORCE ROW LEVEL SECURITY;

DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stocky_control_plane') THEN
    CREATE POLICY "SaveOffer_control_plane_all" ON "SaveOffer"
      FOR ALL TO stocky_control_plane USING (true) WITH CHECK (true);
    CREATE POLICY "SaveOfferCredit_control_plane_all" ON "SaveOfferCredit"
      FOR ALL TO stocky_control_plane USING (true) WITH CHECK (true);
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "SaveOffer", "SaveOfferCredit" TO stocky_control_plane;
  END IF;
END $$;
