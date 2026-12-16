/**
 * Which labels to queue for a transfer: one per unit of every item, cut into
 * print runs the Labels page can hold. Reads only.
 */
import {
  MAX_LABEL_VARIANTS,
  MAX_LABELS_PER_REQUEST,
} from "../../lib/labels/limits";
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

/** `from` in the address: where the run starts. Null for anything but a whole number. */
function readFrom(value: string | null): number | null {
  if (value === null) return 0;
  return /^\d{1,4}$/.test(value) ? Number(value) : null;
}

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
  limits: { variants: number; labels: number } = {
    variants: MAX_LABEL_VARIANTS,
    labels: MAX_LABELS_PER_REQUEST,
  },
): Promise<TransferLabelRun> {
  const transferId = readFormId(transferParam);
  const from = readFrom(fromParam);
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

  const items: Array<{ variantId: string; count: number }> = [];
  let labels = 0;
  let capped = 0;
  let index = from;
  for (; index < all.length && items.length < limits.variants; index += 1) {
    const [variantId, wanted] = all[index];
    // An item with more units than a run holds gets a run of its own, cut at the limit.
    const count = Math.min(wanted, limits.labels);
    if (labels + count > limits.labels) break;
    if (count < wanted) capped += 1;
    items.push({ variantId, count });
    labels += count;
  }
  return {
    ok: true,
    source: {
      transferId: transfer.id,
      draft,
      first: from + 1,
      last: index,
      total: all.length,
      next: index < all.length ? index : null,
      capped,
    },
    items,
  };
}
