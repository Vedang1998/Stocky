/**
 * Sales of some variants, with the units of them that were sold in bundles.
 *
 * For everything that says how fast a variant leaves the shelf: forecasts,
 * their previews and the sales pace on a purchase order. All of them must read
 * through here, or a part's figure depends on the page that asked. The reports
 * about stock add the parts themselves (`soldWithBundles`). Sales reports count
 * what was sold, the bundle.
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
import { loadLastOrderedAt } from "./stock-levels.server";

/** What the shop's Bundles page lists. */
export async function loadBundleParts(db: TenantDb): Promise<BundlePart[]> {
  const rows: Array<{
    bundleVariantId: string;
    componentVariantId: string;
    quantity: BundlePart["quantity"];
  }> = await db.bomComponent.findMany({
    select: { bundleVariantId: true, componentVariantId: true, quantity: true },
    orderBy: { id: "asc" },
  });
  return rows.map((row) => ({
    bundleVariantGid: row.bundleVariantId,
    partVariantGid: row.componentVariantId,
    quantity: row.quantity,
  }));
}

/**
 * When each variant was last on an order, on its own or in a bundle. Variants
 * never ordered are absent, as in `loadLastOrderedAt`.
 */
export async function loadLastOrderedWithBundles(
  db: TenantDb,
  variantGids: readonly string[],
): Promise<Map<string, Date>> {
  const wanted = new Set(variantGids);
  const parts = (await loadBundleParts(db)).filter((part) => wanted.has(part.partVariantGid));
  const ordered = await loadLastOrderedAt(db, [
    ...wanted,
    ...parts.map((part) => part.bundleVariantGid),
  ]);
  const last = new Map([...ordered].filter(([variantGid]) => wanted.has(variantGid)));
  for (const { bundleVariantGid, partVariantGid } of parts) {
    const inBundle = ordered.get(bundleVariantGid);
    const known = last.get(partVariantGid);
    if (inBundle && (!known || inBundle > known)) last.set(partVariantGid, inBundle);
  }
  return last;
}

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
  const parts = (await loadBundleParts(db)).filter((part) => wanted.has(part.partVariantGid));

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
