/**
 * PR 258 store test, item 8b: a save refused because someone else changed the
 * order must keep the merchant's edits and the save bar, and must not let a
 * second save land on top of the other change.
 */
import {
  createElement,
  isValidElement,
  type ReactElement,
  type ReactNode,
} from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type {
  PurchaseOrderLineView,
  PurchaseOrderView,
} from "../../services/purchasing/purchase-order-view.server";
import {
  PurchaseOrderDetailsForm,
  PurchaseOrderDetailsPanel,
} from "./PurchaseOrderDetailsForm";
import { PurchaseOrderLineEditor } from "./PurchaseOrderLineEditor";

/** Each `useState` of a component called directly, kept between its renders. */
const hooks = vi.hoisted(() => ({
  direct: false,
  states: [] as unknown[],
  next: 0,
}));
vi.mock("react", async (original) => {
  const actual = await original<typeof import("react")>();
  return {
    ...actual,
    useState: (initial: unknown) => {
      if (!hooks.direct) return actual.useState(initial);
      const slot = hooks.next++;
      if (!(slot in hooks.states)) hooks.states[slot] = initial;
      return [
        hooks.states[slot],
        (value: unknown) => (hooks.states[slot] = value),
      ];
    },
  };
});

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

const order = {
  version: 4,
  shownInternal: "shown-internal",
  currency: "USD",
  exchangeRateInput: null,
  locationGid: "gid://shopify/Location/1",
  location: { name: "Warehouse", isActive: true },
  locationOptions: [],
  header: {},
  permissions: { editHeader: true, editTerms: false },
} as unknown as PurchaseOrderView;

function elements(node: ReactNode): ReactElement<Record<string, unknown>>[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!isValidElement<Record<string, unknown>>(node)) return [];
  return [node, ...elements(node.props.children as ReactNode)];
}

/** One render of a component called directly, on the state it left behind. */
function renderDirectly(component: () => ReactNode) {
  hooks.direct = true;
  hooks.next = 0;
  try {
    return elements(component());
  } finally {
    hooks.direct = false;
  }
}

it("submits the version and the internal details of the order the form was given", () => {
  const html = renderToStaticMarkup(
    createElement(PurchaseOrderDetailsForm, {
      order,
      shopCurrency: "USD",
      onDiscard: () => {},
    }),
  );
  expect(html).toContain('<input type="hidden" name="version" value="4"/>');
  expect(html).toContain(
    '<input type="hidden" name="shownInternal" value="shown-internal"/>',
  );
});

it("says how to get round a wrong supplier while the order can still be changed", () => {
  const render = (changes: object) =>
    renderToStaticMarkup(
      createElement(PurchaseOrderDetailsForm, {
        order: { ...order, ...changes } as PurchaseOrderView,
        shopCurrency: "USD",
        onDiscard: () => {},
      }),
    );
  const permissions = { ...order.permissions, editTerms: true };
  expect(render({ permissions, status: "DRAFT" })).toContain("Then delete this order.");
  expect(render({ permissions, status: "SENT" })).toContain("Then cancel this order.");
  expect(render({ status: "RECEIVED" })).not.toContain("The supplier of an order");
});

it("submits which note the line editor showed", () => {
  const line = {
    id: "line-1",
    name: "Mug",
    orderedQty: 5,
    receivedQty: 0,
    cancelledQty: 0,
    shownNote: "shown-note",
  } as unknown as PurchaseOrderLineView;
  const html = renderToStaticMarkup(
    createElement(PurchaseOrderLineEditor, { order, line, fieldErrors: {} }),
  );
  expect(html).toContain(
    '<input type="hidden" name="shownNote" value="shown-note"/>',
  );
});

describe("PurchaseOrderDetailsPanel", () => {
  const ERRORS = { currency: "Use a three-letter currency code." };
  type Save = Parameters<typeof PurchaseOrderDetailsPanel>[0]["result"];
  const saveDetails = (ok: boolean): Save =>
    ok
      ? { ok, intent: "saveDetails", notice: "Details saved." }
      : { ok, intent: "saveDetails", error: "Changed", fieldErrors: ERRORS };

  /** The panel as the page renders it again and again, keeping its state. */
  function openPanel() {
    hooks.states = [];
    return (version: number, result?: Save, notes = "") => {
      const render = () =>
        renderDirectly(() =>
          PurchaseOrderDetailsPanel({
            order: { ...order, version, header: { ...order.header, notes } },
            shopCurrency: "USD",
            result,
          }),
        );
      // React renders again until a render sets no state.
      render();
      const shown = render();
      const form = shown.find(({ type }) => type === PurchaseOrderDetailsForm)
        ?.props as Parameters<typeof PurchaseOrderDetailsForm>[0] | undefined;
      return {
        form,
        click: (label: string) => {
          const button = shown.find(({ props }) => props.children === label);
          if (!button) throw new Error(`No "${label}" button`);
          (button.props.onClick as () => void)();
        },
      };
    };
  }

  it("stays open after a refused save, with the values and version it was opened on", () => {
    const panel = openPanel();
    expect(panel(4, undefined, "old").form).toBeUndefined();
    panel(4, undefined, "old").click("Edit details");
    // Another person changed the version and the same field (4 -> 5). React
    // would write a changed value into the field, over the merchant's text.
    const refused = saveDetails(false);
    expect(panel(5, refused, "theirs").form).toMatchObject({
      refusal: { fieldErrors: ERRORS },
      order: { version: 4, header: { notes: "old" } },
    });
    panel(5, refused, "theirs").form?.onDiscard();
    expect(panel(5, refused, "theirs").form).toMatchObject({
      refusal: undefined,
      order: { version: 5, header: { notes: "theirs" } },
    });
    expect(panel(6, saveDetails(true)).form).toBeUndefined();
  });

  it("stays open on what was typed when the merchant opens a line after a refused save", () => {
    const panel = openPanel();
    panel(4).click("Edit details");
    panel(5, saveDetails(false));
    // Any navigation clears the page's action result.
    expect(panel(5, undefined).form).toMatchObject({
      refusal: { fieldErrors: ERRORS },
      order: { version: 4 },
    });
  });

  it("starts from the reloaded order, without the old errors, when closed and opened again after a refused save (R326-2, R326-5)", () => {
    const panel = openPanel();
    const refused = saveDetails(false);
    panel(4).click("Edit details");
    expect(panel(5, refused).form?.order.version).toBe(4);
    panel(5, refused).click("Close without saving");
    expect(panel(5, refused).form).toBeUndefined();
    panel(5, refused).click("Edit details");
    expect(panel(5, refused).form).toMatchObject({
      refusal: undefined,
      order: { version: 5 },
    });
    // The next refusal is about this form again.
    expect(panel(6, saveDetails(false)).form).toMatchObject({
      refusal: { fieldErrors: ERRORS },
      order: { version: 5 },
    });
  });

  it("closes after a save that leaves the version as it is, and opens again on what was saved", () => {
    const panel = openPanel();
    panel(4, undefined, "old").click("Edit details");
    const saved = saveDetails(true);
    expect(panel(4, saved, "new").form).toBeUndefined();
    panel(4, saved, "new").click("Edit details");
    expect(panel(4, saved, "new").form?.order.header.notes).toBe("new");
  });

  it("closes when another change moves the order on, and opens on a page that loads with the save refused", () => {
    const panel = openPanel();
    panel(4).click("Edit details");
    expect(
      panel(5, { ok: true, intent: "addLine", notice: "Added." }).form,
    ).toBeUndefined();
    expect(openPanel()(4, saveDetails(false)).form).toMatchObject({
      refusal: { fieldErrors: ERRORS },
      order: { version: 4 },
    });
  });
});
