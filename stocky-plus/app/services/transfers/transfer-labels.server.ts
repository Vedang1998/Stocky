/**
 * Which labels to queue for a transfer: one per unit of every item, cut into
 * print runs the Labels page can hold. Reads only.
 */
import {
  cutLabelRun,
  LABEL_RUN_LIMITS,
  readLabelRunStart,
  type LabelRunLimits,
} from "../../lib/labels/print-run";
import type { TenantDb } from "../../tenant/tenant-db.server";
import { readFormId } from "../inventory-writes/form-values";
import type { TransferLabelSource } from "./transfer-labels";
import { transferShipQuantity } from "./transfer-quantities";
import { getTransfer } from "./transfer-read.server";

export type TransferLabelRun =
  | {
      ok: true;
      source: TransferLabelSource;
      items: Array<{ variantId: string; count: number }>;
    }
  | { ok: false; message: string };

interface LabelLineRow {
  shopifyVariantId: string;
  quantity: number;
  pickedQty: number;
  shippedQty: number | null;
}

const NO_SUCH_TRANSFER = "No transfer of this shop has those items.";

/**
 * The print run of labels a link to the Labels page asks for
 * (`?transfer=<id>&from=200`). A draft counts the units asked for; a transfer
 * that has shipped counts the units that left the source, so an item that
 * has not shipped yet has no labels. A cancelled transfer has none.
 */
export async function readTransferLabelRun(
  db: TenantDb,
  transferParam: string,
  fromParam: string | null,
  limits: LabelRunLimits = LABEL_RUN_LIMITS,
): Promise<TransferLabelRun> {
  const transferId = readFormId(transferParam);
  const from = readLabelRunStart(fromParam);
  const transfer = transferId ? await getTransfer(db, transferId) : null;
  if (!transfer || from === null) {
    return { ok: false, message: NO_SUCH_TRANSFER };
  }
  const draft = transfer.status === "DRAFT";
  const rows = (await db.transferLineItem.findMany({
    where: { transferOrderId: transfer.id },
    select: {
      shopifyVariantId: true,
      quantity: true,
      pickedQty: true,
      shippedQty: true,
    },
    orderBy: { id: "asc" },
  })) as LabelLineRow[];

  // In the order the items were added; an item on two lines is one entry.
  const units = new Map<string, number>();
  for (const row of rows) {
    const count =
      transfer.status === "CANCELLED"
        ? 0
        : draft
          ? row.quantity
          : transferShipQuantity(row, transfer.shipsInParts);
    if (count > 0) {
      units.set(
        row.shopifyVariantId,
        (units.get(row.shopifyVariantId) ?? 0) + count,
      );
    }
  }
  const all = [...units];
  if (all.length === 0) {
    return {
      ok: false,
      message:
        transfer.status === "CANCELLED"
          ? "That transfer was cancelled, so it has no units to label."
          : "That transfer has shipped no units yet, so it has none to label.",
    };
  }
  if (from >= all.length) return { ok: false, message: NO_SUCH_TRANSFER };

  const run = cutLabelRun(all.slice(from), from, all.length, limits);
  return {
    ok: true,
    source: { transferId: transfer.id, draft, ...run.position },
    items: run.items,
  };
}
