import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
  ActionFeedback,
  readActionFeedback,
  revealFeedback,
} from "./ActionFeedback";

const render = (data: unknown) =>
  renderToStaticMarkup(
    createElement(ActionFeedback, { data, errorHeading: "Transfer issue" }),
  );

describe("ActionFeedback", () => {
  it("renders nothing before any action has run", () => {
    expect(render(undefined)).toBe("");
    expect(render({ ok: true })).toBe("");
  });

  it("shows an action error in a critical banner", () => {
    const html = render({ error: "Source and destination must differ" });
    expect(html).toContain('tone="critical"');
    expect(html).toContain('heading="Transfer issue"');
    expect(html).toContain("Source and destination must differ");
  });

  it("links to Billing only when the plan rule refused the action", () => {
    const link = '<s-link href="/app/billing">Open Billing</s-link>';
    expect(render({ error: "A plan is needed.", needsPlan: true })).toContain(
      `A plan is needed. ${link}`,
    );
    expect(render({ error: "Nope" })).not.toContain(link);
  });

  it("lists the lines Shopify refused under the error", () => {
    const html = render({
      error: "Shopify did not accept 1 of 2 changes.",
      problems: [
        { title: "White wine", message: "The item is not stocked here." },
      ],
    });
    expect(html).toContain("White wine: The item is not stocked here.");
  });

  it("lists plain details, such as input lines that could not be read", () => {
    const html = render({
      error: "Some lines could not be read. Nothing was changed.",
      details: ["Line 2: a change of 0 does nothing.", "<b>Line 3</b>"],
    });
    expect(html).toContain("Line 2: a change of 0 does nothing.");
    expect(html).not.toContain("<b>");
  });

  it("shows the first 20 details and counts the rest", () => {
    const html = render({
      error: "Some lines could not be read.",
      details: Array.from({ length: 23 }, (_, i) => `Line ${i + 1}: bad.`),
    });
    expect(html).toContain("Line 20: bad.");
    expect(html).not.toContain("Line 21: bad.");
    expect(html).toContain("and 3 more");
  });

  it("escapes text that came back from Shopify or the merchant", () => {
    const html = render({
      error: "<img src=x onerror=alert(1)>",
      problems: [{ title: "<b>x</b>", message: "<script>1</script>" }],
    });
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<b>");
  });

  it("confirms a successful action", () => {
    const html = render({ ok: true, notice: "Transfer cancelled." });
    expect(html).toContain('tone="success"');
    expect(html).toContain("Transfer cancelled.");
  });

  it("prefers the error when an action returns both", () => {
    const html = render({ error: "Nope", notice: "Done" });
    expect(html).toContain("Nope");
    expect(html).not.toContain("Done");
  });
});

describe("readActionFeedback", () => {
  it("ignores values of the wrong shape", () => {
    expect(readActionFeedback(null)).toEqual({});
    expect(readActionFeedback("error")).toEqual({});
    expect(
      readActionFeedback({
        error: 5,
        notice: "",
        problems: "x",
        details: ["kept", 7, null],
      }),
    ).toEqual({
      error: undefined,
      notice: undefined,
      problems: [],
      details: ["kept"],
    });
  });
});

describe("revealFeedback", () => {
  const element = () => ({ scrollIntoView: vi.fn(), focus: vi.fn() });

  it("scrolls the refusal to the top and focuses it without a second scroll", () => {
    const box = element();
    revealFeedback(box, false);
    expect(box.scrollIntoView).toHaveBeenCalledWith({
      block: "start",
      behavior: "smooth",
    });
    expect(box.focus).toHaveBeenCalledWith({ preventScroll: true });
  });

  it("scrolls to a scan's refusal without taking focus from the scan field", () => {
    const box = element();
    revealFeedback(box, false, false);
    expect(box.scrollIntoView).toHaveBeenCalledTimes(1);
    expect(box.focus).not.toHaveBeenCalled();
  });

  it("jumps instead of gliding for people who ask for less motion", () => {
    const box = element();
    revealFeedback(box, true);
    expect(box.scrollIntoView).toHaveBeenCalledWith({
      block: "start",
      behavior: "auto",
    });
  });

  it("wraps only a refusal in a focus target, not a success or a quiet page", () => {
    const html = render({ error: "No" });
    expect(html).toContain('tabindex="-1"');
    // The wrapper keeps the 16 px the page puts under a banner.
    expect(html).toContain("padding-block-end:16px");
    expect(render({ notice: "Saved" })).not.toContain("tabindex");
    expect(render(undefined)).toBe("");
  });
});
