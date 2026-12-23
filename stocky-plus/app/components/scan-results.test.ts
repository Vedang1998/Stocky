import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ScanResults } from "./ScanResults";

const render = (props: Partial<Parameters<typeof ScanResults>[0]> = {}) =>
  renderToStaticMarkup(
    createElement(ScanResults, {
      pending: 0,
      refused: [],
      last: null,
      onClear: vi.fn(),
      leftOver: [],
      onClearLeftOver: vi.fn(),
      ...props,
    }),
  );

describe("ScanResults", () => {
  it("shows nothing before any scan", () => {
    expect(render()).not.toContain("<s-banner");
  });

  it("says how many scans are still being saved", () => {
    expect(render({ pending: 1 })).toContain("Saving the last scan");
    expect(render({ pending: 4 })).toContain("Saving scans… 4 left");
  });

  it("names each refused code with the reason and keeps it beside the latest success", () => {
    const html = render({
      refused: [
        { code: "0000", ok: false, text: "No item has the barcode 0000." },
      ],
      last: { code: "1111", ok: true, text: "Red wine: 3 counted" },
    });
    expect(html).toContain("Not counted");
    expect(html).toContain("0000: No item has the barcode 0000.");
    expect(html).toContain("1111: Red wine: 3 counted");
  });

  it("lists scans an earlier visit left unanswered, as unsent or possibly counted", () => {
    const html = render({
      leftOver: [
        { id: 1, code: "AAA", quantity: "2", sent: true },
        { id: 2, code: "BBB", quantity: "1", sent: false },
      ],
    });
    expect(html).toContain(
      "AAA × 2 — sent, no answer seen: it may have been counted",
    );
    expect(html).toContain("BBB — not sent");
    expect(html).not.toContain(
      "AAA × 2 — sent, no answer seen: it may have been counted — sent",
    );
    expect(html).toContain("not sent again by themselves");
  });

  it("lists every refusal up to a limit and counts the rest", () => {
    const refused = Array.from({ length: 33 }, (_, i) => ({
      code: `C${i + 1}`,
      ok: false,
      text: "not found",
    }));
    const html = render({ refused });
    expect(html).toContain("C30: not found");
    expect(html).not.toContain("C31: not found");
    expect(html).toContain("and 3 more not counted: C31, C32, C33");
  });

  it("asks before a link away drops the scans still waiting", () => {
    const html = render({
      pending: 3,
      leaving: { stay: vi.fn(), leave: vi.fn() },
    });
    expect(html).toContain("Scans are still being saved");
    expect(html).toContain("3 scans");
    expect(html).toContain("Stay on this page");
    expect(html).toContain("Leave anyway");
    expect(render()).not.toContain("Leave anyway");
  });

  it("adds up repeated scans of one code into one line", () => {
    const leftOver = Array.from({ length: 24 }, (_, id) => ({
      id,
      code: "SKU-1",
      quantity: "1",
      sent: false,
    }));
    const html = render({ leftOver });
    expect(html).toContain("SKU-1 × 24 — not sent");
    expect(html.match(/SKU-1/g)).toHaveLength(1);
  });
});
