/**
 * Sales of some variants, with the units of them that were sold in bundles.
 *
 * For everything that says how fast a variant leaves the shelf: forecasts,
 * their previews and the sales pace on a purchase order. All of them must read
 * through here, or a part's figure depends on the page that asked. Sales
 * reports read `loadSalesHistory` instead, because store totals would count a
 * bundle and its parts.
 */
import type { TenantDb } from "../../tenant/tenant-db.server";
import { bundlePartEvents, type BundlePart } from "./bundle-parts";
import { aggregateDaily } from "./net-units";
import {
  loadSalesHistory,
  requireOrdersWithin,
  type SalesHistory,
  type SalesHistoryInput,
} from "./sales-history.server";

export type SalesWithBundleParts = SalesHistory & {
  /** Net units per variant that were sold in bundles, already in `events`. */
  soldInBundles: Map<string, number>;
};

export async function loadSalesWithBundleParts(
  db: TenantDb,
  input: SalesHistoryInput & {
    timeZone: string;
    variantGids: readonly string[];
    /** Refuse, after one count, to read more orders than this. */
    maxOrders?: number;
  },
): Promise<SalesWithBundleParts> {
  const { maxOrders, ...range } = input;
  const wanted = new Set(input.variantGids);
  const parts: BundlePart[] = (
    await db.bomComponent.findMany({
      select: { bundleVariantId: true, componentVariantId: true, quantity: true },
      orderBy: { id: "asc" },
    })
  )
    .map((row: { bundleVariantId: string; componentVariantId: string; quantity: BundlePart["quantity"] }) => ({
      bundleVariantGid: row.bundleVariantId,
      partVariantGid: row.componentVariantId,
      quantity: row.quantity,
    }))
    .filter((part: BundlePart) => wanted.has(part.partVariantGid));

  // The bundles these variants are part of are read too.
  const variantGids = [...new Set([...wanted, ...parts.map((part) => part.bundleVariantGid)])];
  if (maxOrders != null) await requireOrdersWithin(db, { ...range, variantGids, maxOrders });
  const history = await loadSalesHistory(db, { ...range, variantGids });

  const inBundles = bundlePartEvents(history.events, parts);
  const events = [
    ...history.events.filter((event) => wanted.has(event.variantGid)),
    ...inBundles.events,
  ];
  return {
    ...history,
    events,
    daily: aggregateDaily(events),
    soldInBundles: inBundles.unitsByPart,
  };
}
