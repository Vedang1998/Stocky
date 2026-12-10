/**
 * Labels for the items of a transfer: what the Labels page is told about the
 * print run it was opened with. No server-only imports: the page uses it in
 * the browser too.
 */

/** Which of a transfer's items a print run of labels holds. */
export interface TransferLabelSource {
  transferId: string;
  /** A draft queues the units asked for; a shipped transfer the units shipped. */
  draft: boolean;
  /** 1-based position of the run's first and last item among the items with units. */
  first: number;
  last: number;
  /** Items of the transfer that have units to label. */
  total: number;
  /** Where the next run starts (`from` in the address); null on the last run. */
  next: number | null;
  /** Items with more units than one run holds; their labels stop at the run's limit. */
  capped: number;
}

const count = (value: number) => value.toLocaleString("en-US");
const items = (value: number) =>
  `${count(value)} ${value === 1 ? "item" : "items"}`;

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
  const parts = [
    source.draft
      ? "One label is queued for every unit asked for on this draft transfer."
      : "One label is queued for every unit this transfer has shipped.",
  ];
  if (source.first > 1 || source.next !== null) {
    parts.push(
      `This print run holds items ${count(source.first)} to ${count(source.last)} of ${count(source.total)}.`,
    );
  }
  if (source.capped > 0) {
    parts.push(
      `${source.capped === 1 ? "One item has" : `${count(source.capped)} items have`} more units than one print run holds, so ${count(labelLimit)} labels are queued for ${source.capped === 1 ? "it" : "each"}.`,
    );
  }
  parts.push("Change any number before printing.");
  return parts.join(" ");
}

/** The link to the print run after this one ("Next 140 items"); null on the last run. */
export function nextTransferLabelRun(
  source: TransferLabelSource,
): { href: string; text: string } | null {
  if (source.next === null) return null;
  return {
    href: transferLabelsHref(source.transferId, source.next),
    text: `Next ${items(source.total - source.last)}`,
  };
}
