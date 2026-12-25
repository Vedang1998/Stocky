import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { CreatedOrder } from "../../lib/replenishment/worksheet/orders.server";
import { OrderResult } from "./OrderPanel";

const order = (overrides: Partial<CreatedOrder> = {}): CreatedOrder => ({
  supplierId: "sup_1",
  supplierName: "Acme Wines",
  purchaseOrderId: "po_1",
  purchaseOrderNumber: "PO-1001",
  lines: 2,
  changedLines: 0,
  created: true,
  withdrawn: false,
  ...overrides,
});
const render = (orders: CreatedOrder[], lowQuantities = false) =>
  renderToStaticMarkup(
    createElement(OrderResult, {
      result: { intent: "createOrders", ok: true, orders },
      lowQuantities,
    }),
  );

describe("what creating purchase orders says", () => {
  it("names the draft that was created", () => {
    const html = render([order()]);
    expect(html).toContain("Draft purchase order PO-1001 created");
    expect(html).not.toContain("cancelled or deleted");
  });

  it("says to check a draft made before all orders were imported", () => {
    const warning = "Check the quantities before you send";
    expect(render([order()], true)).toContain(warning);
    expect(render([order()])).not.toContain(warning);
    expect(render([order({ lines: 0, withdrawn: true })], true)).not.toContain(warning);
  });

  it("does not call an order created when it was cancelled or deleted meanwhile", () => {
    const html = render([order({ lines: 0, withdrawn: true })]);
    expect(html).not.toContain("Draft purchase order");
    expect(html).not.toContain("already on a purchase order");
    expect(html).toContain("The rows for Acme Wines are still open");
  });

  it("still lists the drafts that stand beside one that does not", () => {
    const html = render([
      order(),
      order({ purchaseOrderId: "po_2", supplierName: "Shoreline Goods", withdrawn: true }),
    ]);
    expect(html).toContain("Draft purchase order PO-1001 created");
    expect(html).toContain("The rows for Shoreline Goods are still open");
  });

  it("counts the orders and names each supplier once when several do not stand (R388-2)", () => {
    const html = render([
      order({ withdrawn: true }),
      order({ purchaseOrderId: "po_2", withdrawn: true }),
      order({ purchaseOrderId: "po_3", supplierName: "Shoreline Goods", withdrawn: true }),
    ]);
    expect(html).toContain("3 orders were cancelled or deleted while they were being created");
    expect(html).toContain("The rows for Acme Wines, Shoreline Goods are still open");
  });
});
