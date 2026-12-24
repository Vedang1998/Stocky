import type { CatalogueProduct } from "./catalogue";
import { createRandom } from "./random";
import { productWeights, weekdayOf, type PlannedLine } from "./sales-plan";

/** Average units in one order, from the line-count and quantity weights in planDay. */
const UNITS_PER_ORDER = 2.1;
/** First location takes this share of stock and sales; the second the rest. */
export const MAIN_LOCATION_SHARE = 0.7;

export function expectedDailyUnits(
  catalogue: readonly CatalogueProduct[],
  day: string,
  baseOrders: number,
): Map<string, number> {
  const weights = productWeights(catalogue, day);
  const total = weights.reduce((s, w) => s + w, 0);
  const units = new Map<string, number>();
  catalogue.forEach((product, p) => {
    for (const variant of product.variants) {
      units.set(variant.sku, total > 0 ? (baseOrders * UNITS_PER_ORDER * weights[p] * variant.mix) / total : 0);
    }
  });
  return units;
}

function split(quantity: number, locationCount: number): number[] {
  if (locationCount === 1) return [quantity];
  const main = Math.round(quantity * MAIN_LOCATION_SHARE);
  return [main, quantity - main, ...Array(locationCount - 2).fill(0)];
}

/**
 * Opening stock: most items hold three to six weeks of cover, about one in ten
 * starts low so reorder suggestions appear early, and products that never sell
 * still carry stock so dead-stock reports have something to show.
 */
export function openingStock(
  catalogue: readonly CatalogueProduct[],
  day: string,
  baseOrders: number,
  locationCount: number,
): Map<string, number[]> {
  const random = createRandom("opening-stock-v1");
  const daily = expectedDailyUnits(catalogue, day, baseOrders);
  const stock = new Map<string, number[]>();
  for (const product of catalogue) {
    for (const variant of product.variants) {
      const rate = daily.get(variant.sku) ?? 0;
      const quantity =
        product.pattern === "dead"
          ? random.int(8, 40)
          : Math.max(2, Math.round(rate * (random.chance(0.1) ? random.int(3, 7) : random.int(21, 42))));
      stock.set(variant.sku, split(quantity, locationCount));
    }
  }
  return stock;
}

export type Allocation = { locationIndex: number; lines: PlannedLine[] };

/**
 * Chooses one fulfilment location for an order and keeps only the lines that
 * location can ship in full; null when it can ship nothing (a lost sale).
 * `stock` is updated for the lines kept.
 */
export function allocateOrder(
  lines: readonly PlannedLine[],
  stock: Map<string, number[]>,
  preferred: number,
  locationCount: number,
): Allocation | null {
  const order = [preferred, ...Array.from({ length: locationCount }, (_, i) => i).filter((i) => i !== preferred)];
  let best: Allocation | null = null;
  for (const locationIndex of order) {
    const kept = lines.filter((line) => (stock.get(line.sku)?.[locationIndex] ?? 0) >= line.quantity);
    if (kept.length > 0 && (!best || kept.length > best.lines.length)) best = { locationIndex, lines: kept };
    if (kept.length === lines.length) break;
  }
  if (!best) return null;
  for (const line of best.lines) {
    const levels = stock.get(line.sku);
    if (levels) levels[best.locationIndex] -= line.quantity;
  }
  return best;
}

/** Suppliers deliver on Mondays, before the day's first sale; a catch-up run must not repeat a past delivery. */
export function deliveryDue(day: string, ordersAlreadyPlaced: number): boolean {
  return weekdayOf(day) === 1 && ordersAlreadyPlaced === 0;
}

/** Monday delivery for self-restocked suppliers: top the main location back up to 30 days of cover. */
export function restockDeltas(
  catalogue: readonly CatalogueProduct[],
  stock: Map<string, number[]>,
  day: string,
  baseOrders: number,
): { sku: string; delta: number }[] {
  const daily = expectedDailyUnits(catalogue, day, baseOrders);
  const deltas: { sku: string; delta: number }[] = [];
  for (const product of catalogue) {
    if (!product.selfRestocked || product.pattern === "dead") continue;
    for (const variant of product.variants) {
      const rate = daily.get(variant.sku) ?? 0;
      const onHand = stock.get(variant.sku)?.reduce((s, q) => s + q, 0) ?? 0;
      if (rate <= 0 || onHand >= rate * 10) continue;
      const delta = Math.ceil(rate * 30) - onHand;
      if (delta > 0) deltas.push({ sku: variant.sku, delta });
    }
  }
  return deltas;
}
