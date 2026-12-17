/**
 * Print runs of labels for a document with more items than the Labels page
 * holds at once: how a run is cut, and what the page says about it. No
 * server-only imports: the page uses it in the browser too.
 */
import { MAX_LABEL_VARIANTS, MAX_LABELS_PER_REQUEST } from "./limits";

/** Where a print run sits among the items of its document. */
export interface LabelRunPosition {
  /** 1-based position of the run's first and last item among the items with units. */
  first: number;
  last: number;
  /** Items of the document that have units to label. */
  total: number;
  /** Where the next run starts (`from` in the address); null on the last run. */
  next: number | null;
  /** Items with more units than one run holds; their labels stop at the run's limit. */
  capped: number;
}

export interface LabelRunLimits {
  variants: number;
  labels: number;
}

/** What the Labels page holds at once. */
export const LABEL_RUN_LIMITS: LabelRunLimits = {
  variants: MAX_LABEL_VARIANTS,
  labels: MAX_LABELS_PER_REQUEST,
};

const count = (value: number) => value.toLocaleString("en-US");

/** `from` in the address: where the run starts. Null for anything but a whole number. */
export function readLabelRunStart(value: string | null): number | null {
  if (value === null) return 0;
  return /^\d{1,7}$/.test(value) ? Number(value) : null;
}

/**
 * The run that starts at item `from`. `entries` are the document's items
 * with units from that item on (a caller may pass no more than one run can
 * hold); `total` is how many such items the document has.
 */
export function cutLabelRun(
  entries: ReadonlyArray<readonly [variantId: string, units: number]>,
  from: number,
  total: number,
  limits: LabelRunLimits,
): {
  items: Array<{ variantId: string; count: number }>;
  position: LabelRunPosition;
} {
  const items: Array<{ variantId: string; count: number }> = [];
  let labels = 0;
  let capped = 0;
  for (const [variantId, wanted] of entries) {
    if (items.length >= limits.variants) break;
    // An item with more units than a run holds gets a run of its own, cut at the limit.
    const queued = Math.min(wanted, limits.labels);
    if (labels + queued > limits.labels) break;
    if (queued < wanted) capped += 1;
    items.push({ variantId, count: queued });
    labels += queued;
  }
  const last = from + items.length;
  return {
    items,
    position: {
      first: from + 1,
      last,
      total,
      next: last < total ? last : null,
      capped,
    },
  };
}

/**
 * What the Labels page adds about a run: which items it holds when the
 * document needs more than one, and that an item was cut at the run's limit.
 */
export function labelRunNotes(
  position: LabelRunPosition,
  labelLimit: number,
): string[] {
  const notes: string[] = [];
  if (position.first > 1 || position.next !== null) {
    notes.push(
      `This print run holds items ${count(position.first)} to ${count(position.last)} of ${count(position.total)}.`,
    );
  }
  if (position.capped > 0) {
    notes.push(
      `${position.capped === 1 ? "One item has" : `${count(position.capped)} items have`} more units than one print run holds, so ${count(labelLimit)} labels are queued for ${position.capped === 1 ? "it" : "each"}.`,
    );
  }
  return notes;
}

/** The text of the link to the run after this one: "Next 140 items". */
export function nextLabelRunText(position: LabelRunPosition): string {
  const left = position.total - position.last;
  return `Next ${count(left)} ${left === 1 ? "item" : "items"}`;
}
