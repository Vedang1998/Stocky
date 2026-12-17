/**
 * Labels for the items of a count: what the Labels page is told about the
 * print run it was opened with. No server-only imports: the page uses it in
 * the browser too.
 */
import {
  labelRunNotes,
  nextLabelRunText,
  type LabelRunPosition,
} from "../../lib/labels/print-run";

/** Which of a count's counted items a print run of labels holds. */
export interface StocktakeLabelSource extends LabelRunPosition {
  stocktakeId: string;
  /** The count is still being counted, so more units may be counted later. */
  open: boolean;
}

/** The address of the Labels page filled with the items counted on a count. */
export function stocktakeLabelsHref(stocktakeId: string, from = 0): string {
  const start = from > 0 ? `&from=${from}` : "";
  return `/app/labels?stocktake=${encodeURIComponent(stocktakeId)}${start}`;
}

/** What the Labels page says above a queue filled from a count. */
export function stocktakeLabelSourceText(
  source: StocktakeLabelSource,
  labelLimit: number,
): string {
  return [
    source.open
      ? "One label is queued for every unit counted on this count so far."
      : "One label is queued for every unit counted on this count.",
    ...labelRunNotes(source, labelLimit),
    "Change any number before printing.",
  ].join(" ");
}

/** The link to the print run after this one ("Next 140 items"); null on the last run. */
export function nextStocktakeLabelRun(
  source: StocktakeLabelSource,
): { href: string; text: string } | null {
  if (source.next === null) return null;
  return {
    href: stocktakeLabelsHref(source.stocktakeId, source.next),
    text: nextLabelRunText(source),
  };
}
