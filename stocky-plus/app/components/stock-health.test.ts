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
      notSelling: 0,
      overstocked: 4,
      overstockDays: 120,
      age: "2 days ago",
      limits: [],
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
    expect(html).toContain("Run a replenishment forecast");
    expect(html).toContain('href="/app/replenishment/live"');
    expect(html).toContain("Open replenishment");
    expect(html).not.toContain("View products to reorder");
  });

  it("draws no bar for an empty worksheet", () => {
    const html = render({ outOfStock: 0, atRisk: 0, healthy: 0, overstocked: 0 });
    expect(html).not.toContain('role="img"');
  });

  it("says how old the worksheet is and that products without sales are left out", () => {
    const html = render({ notSelling: 12 });
    expect(html).toContain("From the forecast run 2 days ago");
    expect(html).toContain("12 stocked products have no recent sales and are not counted");
    expect(render({ notSelling: 1 })).toContain("1 stocked product has no recent sales and is not counted");
    expect(render()).not.toContain("no recent sales");
  });

  it("warns when the worksheet covers only part of the catalogue", () => {
    const html = render({ limits: ["Main street only", "vendor Acme"] });
    expect(html).toContain("covers only part of your catalogue");
    expect(html).toContain("Main street only; vendor Acme");
    expect(html).toContain('href="/app/replenishment/live?scope=SHOP"');
    expect(render()).not.toContain("covers only part");
  });
});
