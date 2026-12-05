/**
 * Retention backstop. Shopify sends shop/redact 48 hours after an uninstall;
 * if that webhook never arrives, an uninstalled shop's data is still erased
 * once it has been uninstalled for the configured number of days. The same
 * holds for an uninstalled shop on operator hold, which shop/redact itself
 * leaves alone until this sweep has marked the shop.
 */
import type { Prisma } from "@prisma/client";
import { getControlPlanePrisma } from "../sync/control-plane-db.server";
import { assertRetentionDays, PRIVACY_REQUEST_DUE_DAYS } from "./config.server";

const DAY_MS = 24 * 60 * 60 * 1000;
const SHOPS_PER_SWEEP = 50;

/**
 * Marks expired uninstalled shops REDACTED and opens an erasure request for
 * each, in one transaction per shop. A shop whose shop/redact from Shopify is
 * still open gets no second request: that one is made due now. The update is
 * conditional, so a shop that was reinstalled in the meantime is left alone.
 * Every shop handled here leaves the sweep's query, so a run of at most
 * SHOPS_PER_SWEEP shops always moves on to the next ones. Returns the number
 * of requests opened.
 */
export async function openRetentionErasureRequests(
  retentionDays: number,
  now: Date = new Date(),
): Promise<number> {
  assertRetentionDays(retentionDays);
  const prisma = getControlPlanePrisma();
  const cutoff = new Date(now.getTime() - retentionDays * DAY_MS);
  // An operator hold (MANUAL) stops a reinstall from switching the shop on.
  // It does not keep an uninstalled shop's data past the retention period:
  // an uninstall leaves the hold in place and records the uninstall time, and
  // that time is what makes the shop due here.
  //
  // A shop on hold can also be installed. It is uninstalled only if its
  // uninstall is later than its last reinstall. A reinstall clears the
  // uninstall time; the comparison is here as well because this decides an
  // erasure, and it is part of the conditional update below.
  const expired = {
    processingEnabled: false,
    processingDisabledReason: { in: ["UNINSTALLED", "MANUAL"] },
    uninstalledAt: { lte: cutoff },
    OR: [
      { reinstalledAt: null },
      { uninstalledAt: { gt: prisma.shop.fields.reinstalledAt } },
    ],
  } satisfies Prisma.ShopWhereInput;

  const shops = await prisma.shop.findMany({
    where: expired,
    select: { id: true, myshopifyDomain: true, uninstalledAt: true },
    orderBy: { uninstalledAt: "asc" },
    take: SHOPS_PER_SWEEP,
  });

  let opened = 0;
  for (const shop of shops) {
    opened += await prisma.$transaction(async (tx) => {
      const marked = await tx.shop.updateMany({
        where: { id: shop.id, ...expired },
        data: { processingDisabledReason: "REDACTED" },
      });
      if (marked.count === 0) return 0;
      // Shopify's own shop/redact may still be open for this shop: it waits
      // while the shop is on operator hold, up to its deadline 30 days after
      // it arrived, which is later than this shop may be kept. Now that the
      // shop is marked, that request erases it; it is looked at again now.
      const waiting = await tx.privacyRequest.updateMany({
        where: { topic: "SHOP_REDACT", resolution: null, shopRecordId: shop.id },
        data: { nextAttemptAt: now },
      });
      if (waiting.count > 0) return 0;
      // Shopify's deletion deadline runs from the uninstall, not from this sweep.
      const uninstalledAt = shop.uninstalledAt ?? now;
      await tx.privacyRequest.create({
        data: {
          topic: "SHOP_REDACT",
          origin: "RETENTION_SWEEP",
          shopDomain: shop.myshopifyDomain,
          shopRecordId: shop.id,
          receivedAt: now,
          dueAt: new Date(
            uninstalledAt.getTime() + PRIVACY_REQUEST_DUE_DAYS * DAY_MS,
          ),
          nextAttemptAt: now,
        },
      });
      return 1;
    });
  }
  return opened;
}
