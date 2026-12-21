/**
 * Retention plan item 4: the first time someone opens a worksheet with a
 * suggestion, the steps behind one suggestion are shown above the table.
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { WorksheetLine } from "../../lib/replenishment/worksheet/store.server";
import {
  firstSuggestedLine,
  WhyThisNumber,
  WhyThisNumberBanner,
} from "./WhyThisNumber";

function line(
  id: string,
  suggestedQuantity: number | null,
  steps = 2,
): WorksheetLine {
  return {
    id,
    productTitle: `Tea ${id}`,
    variantTitle: "Default Title",
    suggestedQuantity,
    detail: {
      trace: Array.from({ length: steps }, (_, index) => ({
        key: `step-${index}`,
        text: `Step ${index + 1} for ${id}.`,
      })),
    },
  } as unknown as WorksheetLine;
}

describe("firstSuggestedLine", () => {
  it("skips rows with nothing to order or no steps", () => {
    expect(
      firstSuggestedLine([
        line("a", null),
        line("b", 0),
        line("c", 4, 0),
        line("d", 6),
        line("e", 9),
      ])?.id,
    ).toBe("d");
  });

  it("finds nothing on a page without a suggestion", () => {
    expect(firstSuggestedLine([line("a", 0), line("b", null)])).toBeNull();
    expect(firstSuggestedLine([])).toBeNull();
  });
});

describe("WhyThisNumberBanner", () => {
  it("names the variant and quantity and lists every step", () => {
    const html = renderToStaticMarkup(
      createElement(WhyThisNumberBanner, {
        line: line("d", 1_200, 3),
        detailModalId: "worksheet-line-detail",
        onOpenDetail: vi.fn(),
        onDismiss: vi.fn(),
      }),
    );

    expect(html).toContain('heading="Why this number?"');
    expect(html).toContain("For Tea d, it suggests ordering 1,200:");
    expect(html.match(/<s-list-item>/g)).toHaveLength(3);
    expect(html).toContain("Step 3 for d.");
    expect(html).toMatch(
      /<s-button slot="secondary-actions" commandFor="worksheet-line-detail" command="--show"[^>]*>Open this row/,
    );
    expect(html).toContain("Got it");
  });
});

describe("WhyThisNumber", () => {
  it("renders nothing on the server, so a returning user never sees it flash", () => {
    const html = renderToStaticMarkup(
      createElement(WhyThisNumber, {
        lines: [line("d", 6)],
        detailModalId: "worksheet-line-detail",
        onOpenDetail: vi.fn(),
      }),
    );

    expect(html).toBe("");
  });
});
