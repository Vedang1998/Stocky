/**
 * The plan banner says why changes are refused: no plan, or a plan that was
 * set to end with its billing period and has passed that end (R172-1).
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { PLAN_ENDED_MESSAGE } from "../billing/entitlements";
import { PlanRequiredBanner } from "./PlanRequiredBanner";

const render = (ended?: boolean) =>
  renderToStaticMarkup(
    createElement(PlanRequiredBanner, { records: "Stocktakes", ended }),
  );

describe("PlanRequiredBanner", () => {
  it("asks a shop without a plan to choose one", () => {
    const html = render();
    expect(html).toContain("An active ProPo plan is needed to make changes");
    expect(html).toContain("Choose a plan");
    expect(html).not.toContain(PLAN_ENDED_MESSAGE);
  });

  it("tells a shop that had a plan that it has ended, and that its records stay", () => {
    const html = renderToStaticMarkup(
      createElement(PlanRequiredBanner, {
        records: "Stocktakes",
        lapsed: true,
      }),
    );
    expect(html).toContain("Your ProPo plan has ended");
    expect(html).toContain("Stocktakes can still be viewed and exported.");
    expect(html).toContain(
      '<s-link href="/app/billing">Choose a plan</s-link>',
    );
  });

  it("does not tell a shop with an unknown subscription that its plan ended (R219-6)", () => {
    const html = renderToStaticMarkup(
      createElement(PlanRequiredBanner, {
        records: "Stocktakes",
        unrecognized: true,
      }),
    );
    expect(html).toContain('heading="Subscription not recognized"');
    expect(html).toContain("Stocktakes can still be viewed and exported.");
    expect(html).toContain('<s-link href="/app/billing">Open Billing</s-link>');
    expect(html).not.toContain("has ended");
    expect(html).not.toContain("Choose a plan");
  });

  it("tells a shop whose plan ended that it ended and sends it to Billing", () => {
    const html = render(true);
    expect(html).toContain("Your ProPo plan&#x27;s end date has passed");
    expect(html).toContain(PLAN_ENDED_MESSAGE);
    expect(html).toContain("Stocktakes can still be viewed and exported.");
    expect(html).toContain('href="/app/billing"');
    expect(html).toContain("Open Billing");
    expect(html).not.toContain("Choose a plan");
  });
});

describe("PlanRequiredBanner on a record that can still be finished (owner decision 5)", () => {
  const FINISHING =
    "This count has been started, so it can still be completed.";
  const banner = (props: { ended?: boolean; overLimit?: string | null }) =>
    renderToStaticMarkup(
      createElement(PlanRequiredBanner, {
        records: "This count",
        finishing: FINISHING,
        ...props,
      }),
    );

  it.each([
    ["without a plan", {}],
    ["with a plan that has ended", { ended: true }],
    ["over the plan's limits", { overLimit: "Over the Essentials plan." }],
  ])("says what can still be done %s", (_case, props) => {
    expect(banner(props)).toContain(FINISHING);
  });

  it("says it after the over-limit reason and before the link to Billing", () => {
    expect(banner({ overLimit: "Over the Essentials plan." })).toContain(
      `Over the Essentials plan. This count can still be viewed and exported. ${FINISHING} <s-link href="/app/billing">Open Billing</s-link>`,
    );
  });
});

describe("PlanRequiredBanner on records with no export", () => {
  it.each([
    ["without a plan", {}],
    ["with a plan that has ended", { ended: true }],
    ["over the plan's limits", { overLimit: "Over the Essentials plan." }],
  ])("does not promise an export %s", (_case, props) => {
    const html = renderToStaticMarkup(
      createElement(PlanRequiredBanner, { records: "Your settings", exportable: false, ...props }),
    );
    expect(html).toContain("Your settings can still be viewed.");
    expect(html).not.toContain("exported");
  });
});

describe("pages with the plan banner", () => {
  const routesDir = join(__dirname, "..", "routes");
  const pages = readdirSync(routesDir)
    .filter((file) => file.endsWith(".tsx"))
    .map((file) => ({
      file,
      source: readFileSync(join(routesDir, file), "utf8"),
    }))
    .filter(({ source }) => source.includes("<PlanRequiredBanner"));

  it("are found", () => {
    expect(pages.length).toBeGreaterThan(10);
  });

  it.each(pages.map(({ file, source }) => [file, source]))(
    "%s tells a shop over its plan's limits why, and a shop whose plan ended that it ended",
    (_file, source) => {
      const banners = source.match(/<PlanRequiredBanner[\s\S]*?\/>/g) ?? [];
      for (const banner of banners) {
        // Without the reason an over-limit shop with an active plan is told
        // it has no plan (R228-13, R232-6).
        expect(banner).toContain("overLimit={overLimit}");
        // A page behind requireCapability refuses a shop without a plan
        // outright, so its banner only ever explains the plan's limits.
        if (!source.includes("requireCapability(")) {
          expect(banner).toContain("ended={planEnded}");
        }
      }
    },
  );
});
