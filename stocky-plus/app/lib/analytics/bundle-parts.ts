/**
 * Units that left as part of a bundle (issue 550).
 *
 * The Bundles page lists what a bundle is made of. Each sale, return or later
 * change of a listed bundle becomes the same event for each of its parts, times
 * the quantity on the list. Revenue stays with the bundle, so a part's event
 * adds none.
 *
 * - One level: a bundle inside a bundle is not opened.
 * - The list as it is now applies to the whole period.
 * - A quantity can have decimals, while units are whole. A part's running total
 *   is rounded up, so over the period read it is less than one unit too high
 *   and never too low.
 *
 * A bundle from the Shopify Bundles app is not an item on the order; its parts
 * are. Such a sale therefore counts once, also when the bundle is on the list.
 */
import { Decimal, ZERO } from "./money";
import { aggregateVariantWindow, type UnitEvent } from "./net-units";

export type BundlePart = {
  bundleVariantGid: string;
  partVariantGid: string;
  quantity: Decimal;
};

export type BundlePartUnits = {
  /** One event per bundle event and part, in the order the events came in. */
  events: UnitEvent[];
  /** Net units per part that were sold in bundles. */
  unitsByPart: Map<string, number>;
  /** The same units, per part and the bundle they were sold in. */
  unitsByBundle: Map<string, Map<string, number>>;
};

/** `events` must be sorted by date, as `loadSalesHistory` returns them. */
export function bundlePartEvents(
  events: readonly UnitEvent[],
  parts: readonly BundlePart[],
): BundlePartUnits {
  const partsOf = new Map<string, BundlePart[]>();
  for (const part of parts) {
    const listed = partsOf.get(part.bundleVariantGid);
    if (listed) listed.push(part);
    else partsOf.set(part.bundleVariantGid, [part]);
  }
  const exactByPart = new Map<string, Decimal>();
  const unitsByPart = new Map<string, number>();
  const unitsByBundle = new Map<string, Map<string, number>>();
  const partEvents: UnitEvent[] = [];

  for (const event of events) {
    for (const { partVariantGid, quantity } of partsOf.get(event.variantGid) ?? []) {
      const exact = (exactByPart.get(partVariantGid) ?? ZERO).plus(quantity.times(event.units));
      const before = unitsByPart.get(partVariantGid) ?? 0;
      // Adding 0 turns Decimal's -0 into 0.
      const total = exact.ceil().toNumber() + 0;
      exactByPart.set(partVariantGid, exact);
      unitsByPart.set(partVariantGid, total);
      let byBundle = unitsByBundle.get(partVariantGid);
      if (!byBundle) unitsByBundle.set(partVariantGid, (byBundle = new Map()));
      byBundle.set(event.variantGid, (byBundle.get(event.variantGid) ?? 0) + total - before);
      partEvents.push({
        ...event,
        variantGid: partVariantGid,
        productGid: null,
        units: total - before,
        revenue: ZERO,
      });
    }
  }
  return { events: partEvents, unitsByPart, unitsByBundle };
}

export type SoldUnits = {
  /** Net units sold on their own and in bundles; below zero counts as zero. */
  netUnits: number;
  /** How many of them each bundle sold. */
  byBundle: ReadonlyMap<string, number>;
};

const NOT_IN_BUNDLES: ReadonlyMap<string, number> = new Map();

/** Units that left the shelf per variant, for the reports about stock. */
export function soldWithBundles(
  events: readonly UnitEvent[],
  parts: readonly BundlePart[],
): Map<string, SoldUnits> {
  const { events: inBundles, unitsByBundle } = bundlePartEvents(events, parts);
  return new Map(
    aggregateVariantWindow([...events, ...inBundles]).map(({ variantGid, netUnits }) => [
      variantGid,
      {
        netUnits: Math.max(0, netUnits),
        byBundle: unitsByBundle.get(variantGid) ?? NOT_IN_BUNDLES,
      },
    ]),
  );
}

/**
 * Units sold over several rows, each sale once: a part's units from a bundle
 * are left out when the bundle has a row of its own among them.
 */
export function countSalesOnce(
  rows: ReadonlyArray<{ variantGid: string; sold: SoldUnits }>,
): number {
  const shown = new Set(rows.map((row) => row.variantGid));
  let total = 0;
  for (const { sold } of rows) {
    let units = sold.netUnits;
    for (const [bundle, sentInBundle] of sold.byBundle) {
      if (shown.has(bundle)) units -= sentInBundle;
    }
    total += Math.max(0, units);
  }
  return total;
}
