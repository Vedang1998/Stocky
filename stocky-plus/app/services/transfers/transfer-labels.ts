/**
 * Labels for the items of a transfer: what the Labels page is told about the
 * print run it was opened with. No server-only imports: the page uses it in
 * the browser too.
 */
import {
  labelRunNotes,
  nextLabelRunText,
  type LabelRunPosition,
} from "../../lib/labels/print-run";

/** Which of a transfer's items a print run of labels holds. */
export interface TransferLabelSource extends LabelRunPosition {
  transferId: string;
  /** A draft queues the units asked for; a shipped transfer the units shipped. */
  draft: boolean;
}

/** The address of the Labels page filled with a transfer's items. */
export function transferLabelsHref(transferId: string, from = 0): string {
  const start = from > 0 ? `&from=${from}` : "";
  return `/app/labels?transfer=${encodeURIComponent(transferId)}${start}`;
}

/** What the Labels page says above a queue filled from a transfer. */
export function transferLabelSourceText(
  source: TransferLabelSource,
  labelLimit: number,
): string {
  return [
    source.draft
      ? "One label is queued for every unit asked for on this draft transfer."
      : "One label is queued for every unit this transfer has shipped.",
    ...labelRunNotes(source, labelLimit),
    "Change any number before printing.",
  ].join(" ");
}

/** The link to the print run after this one ("Next 140 items"); null on the last run. */
export function nextTransferLabelRun(
  source: TransferLabelSource,
): { href: string; text: string } | null {
  if (source.next === null) return null;
  return {
    href: transferLabelsHref(source.transferId, source.next),
    text: nextLabelRunText(source),
  };
}
