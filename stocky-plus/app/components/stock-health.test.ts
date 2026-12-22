/**
 * Home leads with how the catalogue stands. The bar and counts come from the
 * latest worksheet; with no worksheet it offers to make one.
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { StockHealth } from "./StockHealth";

const render = (props: Partial<Parameters<typeof StockHealth>[0]> = {}) =>
  renderToStaticMarkup(
    createElement(StockHealth, {
      hasWorksheet: true,
      outOfStock: 2,
      atRisk: 7,
      healthy: 30,
      overstocked: 4,
      overstockDays: 120,
      ...props,
    }),
  );

describe("StockHealth", () => {
  it("shows the four counts and a button to the products to reorder", () => {
    const html = render();
    for (const label of ["Out of stock", "At risk", "Healthy", "Overstocked"]) {
      expect(html).toContain(label);
    }
    expect(html).toContain(
      "2 out of stock, 7 at risk, 30 healthy, 4 overstocked",
    );
    expect(html).toContain("View products to reorder");
    expect(html).toContain("more than 120 days of stock");
  });

  it("draws a segment only for a group that has products", () => {
    const html = render({ outOfStock: 0, overstocked: 0 });
    expect(html.match(/flex-grow:/g)).toHaveLength(2);
  });

  it("leaves the reorder button out when nothing needs ordering", () => {
    const html = render({ outOfStock: 0, atRisk: 0 });
    expect(html).not.toContain("View products to reorder");
  });

  it("offers a first worksheet when there is none", () => {
    const html = render({ hasWorksheet: false });
    expect(html).toContain("Make a replenishment worksheet");
    expect(html).toContain("Open replenishment");
    expect(html).not.toContain("View products to reorder");
  });

  it("draws no bar for an empty worksheet", () => {
    const html = render({ outOfStock: 0, atRisk: 0, healthy: 0, overstocked: 0 });
    expect(html).not.toContain('role="img"');
  });
});
