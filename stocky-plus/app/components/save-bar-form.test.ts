/**
 * The contextual save bar markup the admin reads (Built for Shopify 4.1.5):
 * a `ui-save-bar` whose primary button saves and whose plain button discards.
 */
import { createElement, type ComponentProps, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { SaveBarForm } from "./SaveBarForm";

type SaveBarFormProps = ComponentProps<typeof SaveBarForm>;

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

const render = (props: { saveDisabled?: boolean }) =>
  renderToStaticMarkup(
    createElement(
      SaveBarForm,
      { id: "test-save-bar", failed: false, ...props } as SaveBarFormProps,
      createElement("s-text-field", { name: "name", label: "Name" }),
    ),
  );

describe("SaveBarForm", () => {
  it("renders the save bar with Save and Discard beside a POST form", () => {
    const html = render({});
    expect(html).toContain('<ui-save-bar id="test-save-bar">');
    expect(html).toMatch(/<button variant="primary">Save<\/button>/);
    expect(html).toMatch(/<button>Discard<\/button>/);
    expect(html).toMatch(/<form method="post"><s-text-field name="name"/);
  });

  it("disables Save when the page cannot save", () => {
    expect(render({ saveDisabled: true })).toMatch(
      /<button variant="primary" disabled="">Save<\/button>/,
    );
  });
});
