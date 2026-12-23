/**
 * The first-run tour card on Home: a section, not an overlay, with its stop
 * count, and Back/Next/Done and a close action to move through it.
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { buildAppTour } from "../lib/app-tour";
import { AppTour } from "./AppTour";

const stops = buildAppTour({
  receipts: true,
  stocktakes: true,
  transfers: true,
});

const render = () =>
  renderToStaticMarkup(createElement(AppTour, { stops, onClose: vi.fn() }));

describe("AppTour", () => {
  it("opens on the first stop as a Home section with a close action", () => {
    const html = render();
    expect(html).toMatch(/^<s-section heading="Tour ProPo">/);
    // In the body: a section has no slot for actions, so a slotted button is
    // never drawn (R265-1).
    expect(html).toContain(
      '<s-button variant="tertiary">Close tour</s-button>',
    );
    expect(html).not.toContain("slot=");
    expect(html).toContain(`Stop 1 of ${stops.length}`);
    expect(html).toContain("<s-heading>Welcome to ProPo</s-heading>");
  });

  it("offers Next but no Back on the first stop", () => {
    const html = render();
    expect(html).toContain('<s-button variant="primary">Next</s-button>');
    expect(html).not.toContain(">Back<");
    expect(html).not.toContain(">Done<");
  });

  it("is not a modal or overlay", () => {
    expect(render()).not.toMatch(/s-modal|ui-modal|s-popover/);
  });
});
