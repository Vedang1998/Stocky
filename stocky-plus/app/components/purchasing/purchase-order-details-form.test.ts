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
import type { PurchaseOrderView } from "../../services/purchasing/purchase-order-view.server";
import {
  editedVersion,
  PurchaseOrderDetailsForm,
  PurchaseOrderDetailsPanel,
} from "./PurchaseOrderDetailsForm";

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

describe("PurchaseOrderDetailsForm", () => {
  it("submits the version the edits started from, not the reloaded one", () => {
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

  it("keeps what was typed when the same field was changed by someone else", () => {
    hooks.states = [];
    const paymentTermsWith = (paymentTerms: string) =>
      renderDirectly(() =>
        PurchaseOrderDetailsForm({
          order: { ...order, header: { ...order.header, paymentTerms } },
          shopCurrency: "USD",
          fieldErrors: {},
          failed: true,
          editedVersion: 4,
        }),
      ).find(({ props }) => props.name === "paymentTerms")?.props.value;
    expect(paymentTermsWith("Net 30")).toBe("Net 30");
    // React writes a changed value into the field, over the merchant's text.
    expect(paymentTermsWith("Net 15")).toBe("Net 30");
  });
});

describe("PurchaseOrderDetailsPanel", () => {
  type Shown = {
    editedVersion: number | null;
    discard: () => void;
    click: (button: string) => void;
  };

  /** The panel as the page renders it again and again, keeping its state. */
  function openPanel() {
    hooks.states = [];
    return (version: number, failed: boolean): Shown => {
      const render = () =>
        renderDirectly(() =>
          PurchaseOrderDetailsPanel({
            order: { ...order, version },
            shopCurrency: "USD",
            fieldErrors: {},
            failed,
          }),
        );
      // React renders again until a render sets no state.
      render();
      const shown = render();
      const form = shown.find(({ type }) => type === PurchaseOrderDetailsForm);
      return {
        editedVersion: (form?.props.editedVersion as number) ?? null,
        discard: () => (form?.props.onDiscard as () => void)(),
        click: (label) => {
          const button = shown.find(({ props }) => props.children === label);
          if (!button) throw new Error(`No "${label}" button`);
          (button.props.onClick as () => void)();
        },
      };
    };
  }

  it("closes after a save and stays open, on its version, after a refused one", () => {
    const panel = openPanel();
    expect(panel(4, false).editedVersion).toBeNull();
    panel(4, false).click("Edit details");
    expect(panel(4, false).editedVersion).toBe(4);
    // Another person changed the order (4 -> 5), so this save is refused.
    expect(panel(5, true).editedVersion).toBe(4);
    panel(5, true).discard();
    expect(panel(5, true).editedVersion).toBe(5);
    // Saved (5 -> 6).
    expect(panel(6, false).editedVersion).toBeNull();
  });

  it("starts from the reloaded order when closed and opened again after a refused save (R326-2)", () => {
    const panel = openPanel();
    panel(4, false).click("Edit details");
    expect(panel(5, true).editedVersion).toBe(4);
    panel(5, true).click("Close without saving");
    expect(panel(5, true).editedVersion).toBeNull();
    panel(5, true).click("Edit details");
    expect(panel(5, true).editedVersion).toBe(5);
  });

  it("opens on a page that loads with the save refused", () => {
    expect(openPanel()(4, true).editedVersion).toBe(4);
  });
});
