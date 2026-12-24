/**
 * PR 258 store test, item 8b: a save refused because someone else changed the
 * order must keep the merchant's edits and the save bar, and must not let a
 * second save land on top of the other change.
 */
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { PurchaseOrderView } from "../../services/purchasing/purchase-order-view.server";
import {
  editedOrder,
  PurchaseOrderDetailsForm,
} from "./PurchaseOrderDetailsForm";

vi.mock("react-router", async () => {
  const actual =
    await vi.importActual<typeof import("react-router")>("react-router");
  return {
    ...actual,
    Form: (props: { children?: ReactNode; method?: string }) =>
      createElement("form", { method: props.method }, props.children),
    useNavigation: () => ({ state: "idle" }),
  };
});

describe("editedOrder", () => {
  const opened = { version: 3 };
  const reloaded = { version: 4 };

  it("follows the order while saves succeed", () => {
    expect(editedOrder(opened, reloaded, false)).toBe(reloaded);
  });

  it("holds the order the edits started from while the save is refused", () => {
    // Another tab saved (3 -> 4); this form's save was refused as stale.
    expect(editedOrder(opened, reloaded, true)).toBe(opened);
  });

  it("follows the reloaded order after Discard releases the hold (R258-2)", () => {
    // Discard moved the held order up to the reloaded one; the refusal still
    // stands, so the next save posts 4 and is not refused again.
    expect(editedOrder(reloaded, reloaded, true)).toBe(reloaded);
  });
});

describe("PurchaseOrderDetailsForm", () => {
  it("posts back the version and the internal details it shows (issue 417)", () => {
    const order = {
      version: 3,
      shownInternal: "token-of-the-internal-details",
      currency: "USD",
      exchangeRateInput: null,
      locationGid: "gid://shopify/Location/1",
      location: { name: "Warehouse", isActive: true },
      locationOptions: [],
      header: {},
      permissions: { editHeader: true, editTerms: false },
    } as unknown as PurchaseOrderView;

    const html = renderToStaticMarkup(
      createElement(PurchaseOrderDetailsForm, {
        order,
        shopCurrency: "USD",
        fieldErrors: {},
        failed: true,
      }),
    );

    expect(html).toContain('<input type="hidden" name="version" value="3"/>');
    expect(html).toContain(
      '<input type="hidden" name="shownInternal" value="token-of-the-internal-details"/>',
    );
  });
});
