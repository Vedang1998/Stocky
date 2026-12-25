/** An editor or a confirmation opened by a button elsewhere on its page. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { showPanel } from "./OpenedPanel";

function page() {
  const body = {};
  const opener = {
    isConnected: true,
    textContent: "Edit",
    getAttribute: () => null,
    focus: vi.fn(() => (document.activeElement = opener)),
  };
  const document = {
    body,
    activeElement: body as object,
    hasFocus: () => true,
    getElementById: (id: string) => (id === "edit-line-1" ? opener : null),
  };
  vi.stubGlobal("document", document);
  vi.stubGlobal("window", {
    matchMedia: () => ({ matches: true }),
    requestAnimationFrame: (run: () => void) => (run(), 1),
    cancelAnimationFrame: () => {},
  });
  const panel = {
    isConnected: true,
    getBoundingClientRect: () => ({ width: 300, height: 200 }),
    scrollIntoView: vi.fn(),
    focus: vi.fn(() => (document.activeElement = panel)),
  };
  const open = (openerId: string) =>
    showPanel(panel as unknown as HTMLElement, openerId);
  return { document, opener, panel, open };
}

describe("OpenedPanel", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("brings what was opened into view with keyboard focus", () => {
    const { panel, open } = page();
    open("edit-line-1");
    expect(panel.scrollIntoView).toHaveBeenCalledWith({
      block: "start",
      behavior: "auto",
    });
    expect(panel.focus).toHaveBeenCalledWith({ preventScroll: true });
  });

  it("gives focus back to the button when it closes", () => {
    const { document, opener, open } = page();
    const close = open("edit-line-1");
    // The browser leaves focus on the body when the focused panel is removed.
    document.activeElement = document.body;
    close();
    expect(opener.focus).toHaveBeenCalledOnce();
  });

  it("leaves focus where it has already gone, and copes with a button that is no longer there", () => {
    const { document, opener, open } = page();
    const close = open("edit-line-1");
    document.activeElement = { id: "refusal" };
    close();
    expect(opener.focus).not.toHaveBeenCalled();

    const closeRemoved = open("edit-line-removed");
    document.activeElement = document.body;
    expect(closeRemoved).not.toThrow();
  });
});
