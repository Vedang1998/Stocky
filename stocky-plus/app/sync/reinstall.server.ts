/**
 * Verified reinstall reactivation — only when disabled reason was UNINSTALLED.
 * A shop on operator hold stays off, but the reinstall is recorded.
 *
 * Every verified authorization is also noted on the shop row
 * (`lastAuthorizedAt`), whether or not anything is reactivated: it proves
 * the app was installed at that time, and the uninstall handler ignores an
 * app/uninstalled that Shopify triggered before it (OPEN-17 (a)).
 */
import type { PrismaClient, Shop } from "@prisma/client";
import { normalizeShopDomain } from "../tenant/shop-domain";
import { getControlPlanePrisma } from "./control-plane-db.server";
import { SyncControlPlaneError } from "./errors";

export type ReactivateShopResult = {
  shop: Pick<
    Shop,
    | "id"
    | "myshopifyDomain"
    | "processingEnabled"
    | "processingDisabledReason"
    | "reinstalledAt"
  >;
  reactivated: boolean;
};

/**
 * After verified afterAuth reinstall: re-enable processing only if the shop
 * was disabled for UNINSTALLED (not REDACTED / MANUAL). For MANUAL the call
 * still fails with `reinstall_denied`; before it does, an uninstall on the
 * row is replaced by the time of this reinstall.
 */
export async function reactivateShopAfterVerifiedReinstall(input: {
  verifiedDomain: string;
  shopId?: string;
  /**
   * When Shopify verified the authorization. The caller reads the clock
   * before its own work, so the time is not later than it has to be.
   */
  authorizedAt?: Date;
}): Promise<ReactivateShopResult> {
  const prisma = getControlPlanePrisma();
  const norm = normalizeShopDomain(input.verifiedDomain);
  if (!norm.ok) {
    throw new SyncControlPlaneError(
      "shop_missing",
      `Invalid verified domain: ${norm.reason}`,
    );
  }

  let shop = await prisma.shop.findUnique({
    where: { myshopifyDomain: norm.normalized },
    select: {
      id: true,
      myshopifyDomain: true,
      processingEnabled: true,
      processingDisabledReason: true,
      reinstalledAt: true,
    },
  });

  if (!shop && input.shopId) {
    shop = await prisma.shop.findUnique({
      where: { id: input.shopId },
      select: {
        id: true,
        myshopifyDomain: true,
        processingEnabled: true,
        processingDisabledReason: true,
        reinstalledAt: true,
      },
    });
  }

  if (!shop) {
    throw new SyncControlPlaneError("shop_missing", "Shop row missing");
  }

  // Not for a shop that is being erased: its row is on its way out.
  if (shop.processingDisabledReason !== "REDACTED") {
    await recordVerifiedAuthorization(
      prisma,
      shop.id,
      input.authorizedAt ?? new Date(),
    );
  }

  if (shop.processingEnabled) {
    return { shop, reactivated: false };
  }

  if (shop.processingDisabledReason === "REDACTED") {
    throw new SyncControlPlaneError(
      "reinstall_denied",
      "Cannot reactivate a redacted shop",
    );
  }

  if (shop.processingDisabledReason === "MANUAL") {
    // The hold stays: an operator lifts it, not a reinstall. But the app is
    // installed again, so an uninstall on the row no longer describes the
    // shop. Left there, it would make the retention sweep erase the data of
    // an installed shop once that old uninstall is past the retention period.
    await prisma.shop.updateMany({
      where: {
        id: shop.id,
        processingEnabled: false,
        processingDisabledReason: "MANUAL",
        uninstalledAt: { not: null },
      },
      data: { uninstalledAt: null, reinstalledAt: new Date() },
    });
    throw new SyncControlPlaneError(
      "reinstall_denied",
      "Cannot auto-reactivate a manually disabled shop",
    );
  }

  if (shop.processingDisabledReason !== "UNINSTALLED") {
    throw new SyncControlPlaneError(
      "reinstall_denied",
      `Cannot reactivate shop disabled for ${shop.processingDisabledReason ?? "unknown"}`,
    );
  }

  // Conditional on the state read above: a shop marked REDACTED in the
  // meantime (erasure has started) must not be switched back on.
  const enabled = await prisma.shop.updateMany({
    where: {
      id: shop.id,
      processingEnabled: false,
      processingDisabledReason: "UNINSTALLED",
    },
    data: {
      processingEnabled: true,
      processingDisabledReason: null,
      processingDisabledAt: null,
      // The shop is installed again: an uninstall time on the row always
      // means "uninstalled now" (the retention sweep and the dispatcher read
      // it that way).
      uninstalledAt: null,
      reinstalledAt: new Date(),
    },
  });
  if (enabled.count === 0) {
    throw new SyncControlPlaneError(
      "reinstall_denied",
      "Shop state changed while reactivating",
    );
  }

  const updated = await prisma.shop.findUniqueOrThrow({
    where: { id: shop.id },
    select: {
      id: true,
      myshopifyDomain: true,
      processingEnabled: true,
      processingDisabledReason: true,
      reinstalledAt: true,
    },
  });

  return { shop: updated, reactivated: true };
}

/**
 * Notes on the shop row that Shopify verified an authorization at `at`. The
 * time only moves forward. A failure is logged and does not stop the
 * reactivation: without the time, a late uninstall is honoured as it was
 * before the column existed.
 */
async function recordVerifiedAuthorization(
  prisma: PrismaClient,
  shopId: string,
  at: Date,
): Promise<void> {
  try {
    await prisma.shop.updateMany({
      where: {
        id: shopId,
        OR: [{ lastAuthorizedAt: null }, { lastAuthorizedAt: { lt: at } }],
      },
      data: { lastAuthorizedAt: at },
    });
  } catch (error) {
    console.error(
      "Could not record the verified authorization time:",
      error instanceof Error ? `${error.name}: ${error.message}` : typeof error,
    );
  }
}
