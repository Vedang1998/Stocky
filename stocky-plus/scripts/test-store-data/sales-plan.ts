import { assertLocalDate, diffLocalDays } from "../../app/lib/analytics/shop-calendar";
import type { CatalogueProduct } from "./catalogue";
import { createRandom, weightedIndex } from "./random";

/** Trends (rising and falling products) count days from here. */
export const TREND_START = "2026-12-01";
const GIFT_TYPES = new Set(["Candles", "Toys", "Stationery", "Bath & Body"]);
const WEEKDAY_FACTOR = [0.85, 0.9, 0.9, 1, 1, 1.1, 1.25]; // Sunday first
// Share of orders by local hour: quiet overnight, lunch and evening peaks.
const HOUR_WEIGHT = [1, 0.5, 0.3, 0.2, 0.2, 0.4, 1, 2, 3, 4, 5, 6, 7, 6.5, 5, 4.5, 4.5, 5, 6.5, 7, 6, 4.5, 3, 2];

export type PlannedLine = { sku: string; quantity: number };
export type PlannedOrder = { index: number; minuteOfDay: number; lines: PlannedLine[] };

/** Day of week of a YYYY-MM-DD day, Sunday = 0. */
export function weekdayOf(day: string): number {
  return new Date(`${assertLocalDate(day)}T00:00:00Z`).getUTCDay();
}

function seasonFactor(day: string, productType: string): number {
  const month = Number(day.slice(5, 7));
  const dom = Number(day.slice(8, 10));
  if (month === 12 && dom <= 24) return GIFT_TYPES.has(productType) ? 1.5 : 1.1;
  if ((month === 12 && dom >= 26) || (month === 1 && dom <= 10)) return 0.75;
  return 1;
}

function trendFactor(product: CatalogueProduct, day: string): number {
  const elapsed = Math.max(0, diffLocalDays(TREND_START, day));
  if (product.pattern === "rising") return Math.min(3, 1 + 0.04 * elapsed);
  if (product.pattern === "falling") return Math.max(0.15, 1 - 0.035 * elapsed);
  return 1;
}

/** Demand weight of each product on one day; 0 for products that never sell. */
export function productWeights(catalogue: readonly CatalogueProduct[], day: string): number[] {
  return catalogue.map((p) => p.baseDemand * trendFactor(p, day) * seasonFactor(day, p.productType));
}

export function orderCountFor(day: string, baseOrders: number): number {
  const random = createRandom(`orders-count:${day}`);
  const weekday = weekdayOf(day);
  const noise = 0.9 + random.next() * 0.2;
  const season = seasonFactor(day, "") === 0.75 ? 0.8 : 1;
  return Math.max(1, Math.round(baseOrders * WEEKDAY_FACTOR[weekday] * noise * season));
}

/**
 * The orders one shop-local day should contain. Pure and seeded by the day, so
 * a rerun after a failure produces the same orders and only the missing ones
 * are created.
 */
export function planDay(
  catalogue: readonly CatalogueProduct[],
  day: string,
  baseOrders: number,
): PlannedOrder[] {
  const random = createRandom(`orders:${day}`);
  const weights = productWeights(catalogue, day);
  const count = orderCountFor(day, baseOrders);
  const orders: PlannedOrder[] = [];

  for (let index = 0; index < count; index++) {
    const hour = weightedIndex(HOUR_WEIGHT, random);
    const lineCount = weightedIndex([55, 28, 12, 5], random) + 1;
    const lines = new Map<string, number>();
    for (let l = 0; l < lineCount; l++) {
      const product = catalogue[weightedIndex(weights, random)];
      if (!product) break;
      const variant = product.variants[weightedIndex(product.variants.map((v) => v.mix), random)];
      const quantity = product.consumable
        ? weightedIndex([60, 25, 10, 5], random) + 1
        : weightedIndex([85, 12, 3], random) + 1;
      lines.set(variant.sku, (lines.get(variant.sku) ?? 0) + quantity);
    }
    orders.push({
      index,
      minuteOfDay: hour * 60 + random.int(0, 59),
      lines: [...lines].map(([sku, quantity]) => ({ sku, quantity })),
    });
  }
  return orders.sort((a, b) => a.minuteOfDay - b.minuteOfDay || a.index - b.index);
}
