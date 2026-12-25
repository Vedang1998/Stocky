/** Which of an order's lines the page lists: it shows a long order in parts. */

/** Shopify's table components take seconds to start with hundreds of rows. */
export const LINES_PER_PAGE = 50;

type FindableLine = {
  name: string;
  sku: string | null;
  vendorSku: string | null;
  barcode: string | null;
  note: string | null;
  missingCost: boolean;
};

/** The badge of a line priced at zero for want of a cost; a search finds it. */
export const NO_COST_LABEL = "No cost on file";

/** The lines that hold every word of `query`, in whatever order it was typed. */
export function matchingLines<Line extends FindableLine>(
  lines: readonly Line[],
  query: string,
): readonly Line[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return lines;
  return lines.filter((line) => {
    const text = [
      line.name,
      line.sku,
      line.vendorSku,
      line.barcode,
      line.note,
      line.missingCost ? NO_COST_LABEL : null,
    ]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    return words.every((word) => text.includes(word));
  });
}

export function pageCount(lines: number): number {
  return Math.max(1, Math.ceil(lines / LINES_PER_PAGE));
}

/** The page that lists a line, or the first when there is no such line. */
export function pageOfLine(
  lines: readonly { id: string }[],
  lineId: string | null,
): number {
  const index = lines.findIndex((line) => line.id === lineId);
  return Math.floor(Math.max(0, index) / LINES_PER_PAGE) + 1;
}
