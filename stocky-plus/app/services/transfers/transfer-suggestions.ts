import {
  MAX_ADDED_TRANSFER_ITEMS,
  MAX_TRANSFER_LINE_QUANTITY,
  transferShipQuantity,
  transferUnshippedQuantity,
  type TransferLineQuantities,
} from "./transfer-quantities";

/**
 * Suggested transfers (feature F-083): for one location, the items below the
 * Minimum set for them there, and another location that can spare the units.
 * Everything here is arithmetic on figures the reader hands in; nothing is
 * read or written.
 */

/** Items with a Minimum at the location that one page works through. */
export const MAX_SUGGESTION_ITEMS = 1_000;
/** A draft is started with at most as many items as one paste may add to it. */
export const MAX_SUGGESTED_LINES = MAX_ADDED_TRANSFER_ITEMS;
/** Open transfers whose units are counted as coming or promised. */
export const MAX_OPEN_TRANSFERS_READ = 2_000;
/** Lines of those transfers read at most, newest transfers first. */
export const MAX_OPEN_LINES_READ = 20_000;
/**
 * Other locations looked at as sources at once. A shop with more names the
 * one location to take from.
 */
export const MAX_SOURCE_LOCATIONS = 20;
/** The form value for "any location" as the source. */
export const ANY_SOURCE = "any";

export const SUGGESTIONS_PATH = "/app/transfers/suggestions";

export function suggestionsHref(destinationLocationId?: string): string {
  return destinationLocationId
    ? `${SUGGESTIONS_PATH}?${new URLSearchParams({ to: destinationLocationId })}`
    : SUGGESTIONS_PATH;
}

/**
 * Whether an item is below its Minimum at a location once the units already
 * coming are counted.
 */
export function isBelowMinimum(
  minimum: number,
  available: number,
  coming: number,
): boolean {
  return available + coming < minimum;
}

/** Another location's stock of one item, as a place to take units from. */
export interface SuggestionSource {
  locationId: string;
  name: string;
  /** Available units as last synced; null when never synced. */
  available: number | null;
  /** The Minimum set for the item at this location, when there is one. */
  minimum: number | null;
  /** Units open transfers already take from this location. */
  promised: number;
}

export interface SuggestionInput {
  variantId: string;
  title: string;
  sku: string | null;
  minimum: number;
  shelfLimit: number | null;
  /** Available units at the location being stocked up, as last synced. */
  available: number;
  /** Units open transfers already bring to it. */
  coming: number;
  sources: readonly SuggestionSource[];
}

export interface TransferSuggestion {
  variantId: string;
  title: string;
  sku: string | null;
  minimum: number;
  /** What the item is brought up to: its shelf limit, or its minimum. */
  fillTo: number;
  available: number;
  coming: number;
  /** Units missing to reach `fillTo`, counting what is already coming. */
  needed: number;
  /** Where to take them from; null when no location can spare any. */
  source: { locationId: string; name: string; spare: number } | null;
  /**
   * Units to move: what is needed, or what the source can spare if less, and
   * never more than one transfer line can hold.
   */
  quantity: number;
}

/**
 * Units of a source that can leave without taking it below its own Minimum
 * or breaking a promise to another transfer.
 */
function spareUnits(source: SuggestionSource): number {
  if (source.available == null) return 0;
  return source.available - (source.minimum ?? 0) - source.promised;
}

/**
 * The suggestion for one item, or null when the item is not below its
 * Minimum once the units already coming are counted.
 */
export function suggestTransfer(
  input: SuggestionInput,
): TransferSuggestion | null {
  if (!isBelowMinimum(input.minimum, input.available, input.coming)) {
    return null;
  }
  const expected = input.available + input.coming;

  const fillTo =
    input.shelfLimit != null && input.shelfLimit > input.minimum
      ? input.shelfLimit
      : input.minimum;
  const needed = fillTo - expected;

  let best: { locationId: string; name: string; spare: number } | null = null;
  for (const source of input.sources) {
    const spare = spareUnits(source);
    if (spare <= 0) continue;
    if (
      !best ||
      spare > best.spare ||
      (spare === best.spare && source.name.localeCompare(best.name) < 0)
    ) {
      best = { locationId: source.locationId, name: source.name, spare };
    }
  }

  return {
    variantId: input.variantId,
    title: input.title,
    sku: input.sku,
    minimum: input.minimum,
    fillTo,
    available: input.available,
    coming: input.coming,
    needed,
    source: best,
    // Never more than one transfer line can hold.
    quantity: best
      ? Math.min(needed, best.spare, MAX_TRANSFER_LINE_QUANTITY)
      : 0,
  };
}

/**
 * Units of an open transfer's line that are not in the destination's stock
 * figure yet and still expected there. The same units are what the source
 * has promised while they have not left it (see `promisedUnits`).
 */
export function comingUnits(
  status: string,
  line: TransferLineQuantities,
  shipsInParts = false,
): number {
  if (status === "DRAFT") return line.quantity;
  if (status !== "IN_TRANSIT") return 0;
  const shippedAndNotInStock =
    transferShipQuantity(line) -
    line.receivedQty -
    line.rejectedQty -
    line.returnedQty;
  return (
    Math.max(0, shippedAndNotInStock) +
    (shipsInParts ? transferUnshippedQuantity(line) : 0)
  );
}

/**
 * Units of an open transfer's line that are still in the source's stock
 * figure and spoken for: all of a draft's line, and what has not left yet on
 * a transfer that ships in parts.
 */
export function promisedUnits(
  status: string,
  line: TransferLineQuantities,
  shipsInParts = false,
): number {
  if (status === "DRAFT") return line.quantity;
  if (status !== "IN_TRANSIT" || !shipsInParts) return 0;
  return transferUnshippedQuantity(line);
}

export interface SuggestionGroup {
  locationId: string;
  name: string;
  /** The items one draft is started with, by title. */
  lines: TransferSuggestion[];
  units: number;
  /** Items left for a later draft because one draft takes only so many. */
  more: number;
}

const byTitle = (a: TransferSuggestion, b: TransferSuggestion) =>
  a.title.localeCompare(b.title) || a.variantId.localeCompare(b.variantId);

/** Suggestions by the location they come from, and the ones nobody can spare. */
export function groupSuggestionsBySource(
  suggestions: readonly TransferSuggestion[],
  linesPerDraft = MAX_SUGGESTED_LINES,
): { groups: SuggestionGroup[]; noSource: TransferSuggestion[] } {
  const bySource = new Map<string, SuggestionGroup>();
  const noSource: TransferSuggestion[] = [];
  for (const suggestion of [...suggestions].sort(byTitle)) {
    if (!suggestion.source) {
      noSource.push(suggestion);
      continue;
    }
    const group = bySource.get(suggestion.source.locationId) ?? {
      locationId: suggestion.source.locationId,
      name: suggestion.source.name,
      lines: [],
      units: 0,
      more: 0,
    };
    if (group.lines.length < linesPerDraft) {
      group.lines.push(suggestion);
      group.units += suggestion.quantity;
    } else {
      group.more += 1;
    }
    bySource.set(group.locationId, group);
  }
  return {
    groups: [...bySource.values()].sort(
      (a, b) =>
        a.name.localeCompare(b.name) ||
        a.locationId.localeCompare(b.locationId),
    ),
    noSource,
  };
}
