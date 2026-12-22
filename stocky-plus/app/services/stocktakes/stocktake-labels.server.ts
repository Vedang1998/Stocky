/**
 * Which labels to queue for a count: one per unit counted of every item, cut
 * into print runs the Labels page can hold. Reads only.
 */
import {
  cutLabelRun,
  LABEL_RUN_LIMITS,
  readLabelRunStart,
  type LabelRunLimits,
} from "../../lib/labels/print-run";
import type { TenantDb } from "../../tenant/tenant-db.server";
import { readFormId } from "../inventory-writes/form-values";
import type { StocktakeLabelSource } from "./stocktake-labels";
import { getStocktake } from "./stocktake-read.server";

export type StocktakeLabelRun =
  | {
      ok: true;
      source: StocktakeLabelSource;
      items: Array<{ variantId: string; count: number }>;
    }
  | { ok: false; message: string };

const NO_SUCH_COUNT = "No count of this shop has those items.";

/**
 * The print run of labels a link to the Labels page asks for
 * (`?stocktake=<id>&from=200`): the units counted, never the units expected,
 * so a blind count gives nothing away. An item not counted yet, or counted
 * as zero, has no labels. A count can hold far more items than one request
 * should read, so only the lines of the run are read, in sheet order.
 */
export async function readStocktakeLabelRun(
  db: TenantDb,
  stocktakeParam: string,
  fromParam: string | null,
  limits: LabelRunLimits = LABEL_RUN_LIMITS,
): Promise<StocktakeLabelRun> {
  const stocktakeId = readFormId(stocktakeParam);
  const from = readLabelRunStart(fromParam);
  const stocktake = stocktakeId ? await getStocktake(db, stocktakeId) : null;
  if (!stocktake || from === null) {
    return { ok: false, message: NO_SUCH_COUNT };
  }
  const where = { stocktakeId: stocktake.id, countedQty: { gt: 0 } };
  const [total, rows] = await Promise.all([
    db.stocktakeLineItem.count({ where }) as Promise<number>,
    db.stocktakeLineItem.findMany({
      where,
      select: { shopifyVariantId: true, countedQty: true },
      orderBy: { id: "asc" },
      skip: from,
      take: limits.variants,
    }) as Promise<Array<{ shopifyVariantId: string; countedQty: number }>>,
  ]);
  if (total === 0) {
    return {
      ok: false,
      message:
        "No units have been counted on that count, so it has none to label.",
    };
  }
  if (rows.length === 0) return { ok: false, message: NO_SUCH_COUNT };

  const run = cutLabelRun(
    rows.map((row) => [row.shopifyVariantId, row.countedQty]),
    from,
    total,
    limits,
  );
  return {
    ok: true,
    source: {
      stocktakeId: stocktake.id,
      open: stocktake.status === "IN_PROGRESS",
      ...run.position,
    },
    items: run.items,
  };
}
