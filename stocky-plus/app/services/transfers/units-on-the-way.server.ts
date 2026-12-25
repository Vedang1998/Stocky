import type { TenantDb } from "../../tenant/tenant-db.server";
import { transferInTransitQuantity, type TransferLineQuantities } from "./transfer-quantities";

/**
 * Units of these variants that left one location on a ProPo transfer and have
 * not arrived yet, at the shop or on their way to one location. A transfer
 * that Shopify moves itself is left out: its units are in Shopify's own
 * incoming figure.
 */
export async function countTransferUnitsOnTheWay(
  db: TenantDb,
  { variantGids, locationGid }: { variantGids: readonly string[]; locationGid?: string },
): Promise<number> {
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
  return lines
    .filter((line) => wanted.has(line.shopifyVariantId))
    .reduce((units, line) => units + transferInTransitQuantity("IN_TRANSIT", line), 0);
}
