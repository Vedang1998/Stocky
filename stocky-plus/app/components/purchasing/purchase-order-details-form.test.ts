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
  editedVersion,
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

describe("editedVersion", () => {
  it("follows the order while saves succeed", () => {
    expect(editedVersion(3, 4, false)).toBe(4);
  });

  it("holds the version the edits started from while the save is refused", () => {
    // Another tab saved (3 -> 4); this form's save was refused as stale.
    expect(editedVersion(3, 4, true)).toBe(3);
  });

  it("follows the reloaded order after Discard releases the hold (R258-2)", () => {
    // Discard moved the held version up to the order (3 -> 4); the refusal
    // still stands, so the next save posts 4 and is not refused again.
    expect(editedVersion(4, 4, true)).toBe(4);
  });
});

describe("PurchaseOrderDetailsForm", () => {
  it("submits the version the edits started from, not the reloaded one", () => {
    const order = {
      version: 4,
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
        editedVersion: 3,
      }),
    );

    expect(html).toContain('<input type="hidden" name="version" value="3"/>');
    expect(html).not.toContain('name="version" value="4"');
  });
});
