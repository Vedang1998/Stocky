import type { TenantDb } from "../../tenant/tenant-db.server";
import { transferInTransitQuantity, type TransferLineQuantities } from "./transfer-quantities";

/**
 * Units per variant that left one location on a ProPo transfer and have not
 * arrived yet, at the shop or on their way to one location. They are no longer
 * in stock where they came from, so each unit counts once. A transfer that
 * Shopify moves itself is left out: its units are in Shopify's own incoming
 * figure.
 */
export async function transferUnitsOnTheWay(
  db: TenantDb,
  { variantGids, locationGid }: { variantGids: readonly string[]; locationGid?: string },
): Promise<Map<string, number>> {
  const lines = (await db.transferLineItem.findMany({
    where: {
      transferOrder: {
        status: "IN_TRANSIT",
        shopifyTransferId: null,
        ...(locationGid ? { destinationLocationId: locationGid } : {}),
      },
    },
    select: {
      shopifyVariantId: true,
      quantity: true,
      pickedQty: true,
      shippedQty: true,
      receivedQty: true,
      pendingReceiveQty: true,
      rejectedQty: true,
      returnedQty: true,
    },
  })) as Array<TransferLineQuantities & { shopifyVariantId: string }>;
  const wanted = new Set(variantGids);
  const onTheWay = new Map<string, number>();
  for (const line of lines) {
    const units = transferInTransitQuantity("IN_TRANSIT", line);
    if (units === 0 || !wanted.has(line.shopifyVariantId)) continue;
    onTheWay.set(line.shopifyVariantId, (onTheWay.get(line.shopifyVariantId) ?? 0) + units);
  }
  return onTheWay;
}
