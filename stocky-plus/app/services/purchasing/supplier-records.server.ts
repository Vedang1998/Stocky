import type { Supplier } from "@prisma/client";
import type { TenantDb } from "../../tenant/tenant-db.server";
import { isTransactionTimeout } from "../inventory-writes/errors";
import { notFound, PurchasingError } from "./errors";

/**
 * Take the supplier's row lock for the rest of the transaction. Every change
 * to a supplier, its products and price tiers, and every new purchase order
 * for it takes the lock first, so two of them at once run one after the
 * other and the second sees what the first did: a purchase order created
 * while the supplier is deleted either stops the delete or finds the
 * supplier gone, instead of failing on a missing parent row.
 *
 * Someone else can hold the lock for longer than this transaction may run,
 * for instance while a large price list is imported. That ends in a conflict
 * the merchant can retry; nothing was written yet, since the lock comes first.
 */
export async function lockSupplier(tx: TenantDb, supplierId: string): Promise<Supplier> {
  const supplier = await tryLockSupplier(tx, supplierId);
  if (!supplier) throw notFound("Supplier");
  return supplier;
}

/** `lockSupplier`, answering null instead of not found when the row is gone. */
export async function tryLockSupplier(
  tx: TenantDb,
  supplierId: string,
): Promise<Supplier | null> {
  try {
    const locked: { count: number } = await tx.supplier.updateMany({
      where: { id: supplierId },
      data: { updatedAt: new Date() },
    });
    if (locked.count === 0) return null;
    return (await tx.supplier.findFirst({ where: { id: supplierId } })) as Supplier;
  } catch (error) {
    if (!isTransactionTimeout(error)) throw error;
    throw new PurchasingError(
      "conflict",
      "Someone else is changing this supplier. Nothing was saved. Try again in a moment.",
    );
  }
}
