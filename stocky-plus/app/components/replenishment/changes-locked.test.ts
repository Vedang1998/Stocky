/**
 * Over the plan's limits every Replenishment action is refused on the server
 * (owner decision 4), so the forms that send one are disabled (R228-15).
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createElement, type ComponentType } from "react";
import { describe, expect, it } from "vitest";
import { INITIAL_DEFAULTS } from "../../lib/replenishment/settings.server";
import { setupFormFromDefaults } from "../../lib/replenishment/worksheet/settings";
import Replenishment from "../../routes/app.replenishment";
import { renderRoute } from "../../test-utils/render-route";
import { ChangesLockedContext } from "./changes-locked";
import { ColumnsModal } from "./ColumnsModal";
import { LevelsBulkModal } from "./LevelsBulkModal";
import { OrderPanel } from "./OrderPanel";

/** The buttons and fields of the rendered markup that carry `disabled`. */
function disabledControls(html: string): string[] {
  return (html.match(/<s-(?:button|number-field)\b[^>]*>/g) ?? []).filter(
    (tag) => /\sdisabled(?:=|\s|>)/.test(tag),
  );
}

function render(locked: boolean, Component: ComponentType): Promise<string> {
  return renderRoute(
    () =>
      createElement(
        ChangesLockedContext.Provider,
        { value: locked },
        createElement(Component),
      ),
    {},
  );
}

const forms: Array<[string, ComponentType, RegExp]> = [
  [
    "creating draft purchase orders",
    () =>
      createElement(OrderPanel, {
        groups: ["s1", "s2"].map((supplierId) => ({
          supplierId,
          supplierName: `Supplier ${supplierId}`,
          lines: 1,
          units: 5,
          costByCurrency: [],
          linesWithoutCost: 1,
        })),
        linesWithoutSupplier: 0,
        destination: { gid: "gid://shopify/Location/1", name: "Warehouse" },
        locations: [{ gid: "gid://shopify/Location/1", name: "Warehouse" }],
      }),
    /Create (?:draft|all 2 draft purchase orders)/,
  ],
  [
    "saving the columns",
    () => createElement(ColumnsModal, { id: "columns", columns: [] }),
    /Save columns/,
  ],
  [
    "setting planning levels",
    () =>
      createElement(LevelsBulkModal, {
        id: "levels",
        matching: 3,
        scopeName: "Warehouse",
        show: "all",
        query: "",
      }),
    /Apply to 3 variants/,
  ],
];

describe("Replenishment forms over the plan's limits (R228-15)", () => {
  it.each(forms)("disables %s", async (_name, Component, label) => {
    const open = await render(false, Component);
    const locked = await render(true, Component);

    expect(open).toMatch(label);
    expect(disabledControls(open)).toEqual([]);
    expect(disabledControls(locked).length).toBeGreaterThan(0);
  });

  it("disables generating and deleting a worksheet on the Replenishment page", async () => {
    const data = (overLimit: string | null, locked = overLimit !== null) => ({
      overLimit,
      locked,
      form: setupFormFromDefaults(INITIAL_DEFAULTS),
      options: {
        locations: [{ gid: "gid://shopify/Location/1", name: "Warehouse" }],
        vendors: [],
        productTypes: [],
      },
      suppliers: [],
      storeDetailsMissing: false,
      worksheets: [
        {
          id: "w1",
          generatedAt: "Dec 17, 2026",
          method: "Last 60 days",
          scope: "Warehouse",
          selection: "All products",
          lineCount: 3,
        },
      ],
    });
    const named = (html: string, label: RegExp) =>
      (html.match(/<s-button\b[^>]*>[^<]*/g) ?? []).filter((tag) =>
        label.test(tag),
      );

    const open = await renderRoute(Replenishment, data(null));
    const locked = await renderRoute(
      Replenishment,
      data("Over the Essentials plan."),
    );
    // No active plan: the worksheets stay listed, the forms are locked.
    const noPlan = await renderRoute(Replenishment, data(null, true));
    expect(noPlan).toContain(
      'heading="An active ProPo plan is needed to make changes"',
    );
    expect(noPlan).toContain('href="/app/replenishment/w1"');

    for (const label of [
      /Generate worksheet/,
      /Delete the worksheet generated/,
      // The delete dialog's confirm button (R295 store test).
      /tone="critical"[^>]*>Delete worksheet/,
    ]) {
      expect(named(open, label).length, String(label)).toBe(1);
      expect(
        disabledControls(named(open, label).join("")),
        String(label),
      ).toEqual([]);
      for (const page of [locked, noPlan]) {
        expect(
          disabledControls(named(page, label).join("")).length,
          String(label),
        ).toBe(1);
      }
    }
  });

  it("is read by every Replenishment component that sends a change", () => {
    const dir = __dirname;
    const senders = readdirSync(dir)
      .filter((file) => file.endsWith(".tsx"))
      .filter((file) =>
        readFileSync(join(dir, file), "utf8").includes("useFetcher<"),
      );
    const forChanges = senders.filter((file) =>
      /useFetcher<(?:WorksheetActionResult|LevelsActionResult)>/.test(
        readFileSync(join(dir, file), "utf8"),
      ),
    );

    expect(forChanges.sort()).toEqual([
      "ColumnsModal.tsx",
      "LevelsBulkModal.tsx",
      "LineDetailModal.tsx",
      "LiveForecast.tsx",
      "OrderPanel.tsx",
      "SmartForecastPanel.tsx",
      "WorksheetTable.tsx",
    ]);
    for (const file of forChanges) {
      expect(readFileSync(join(dir, file), "utf8"), file).toContain(
        "useChangesLocked()",
      );
    }
  });

  it.each([
    "app.replenishment_.$worksheetId.tsx",
    "app.replenishment_.live.$forecastId.tsx",
  ])(
    "is provided by %s from its plan lock (no active plan, or over its limits)",
    (route) => {
      const page = readFileSync(
        join(__dirname, "..", "..", "routes", route),
        "utf8",
      );
      expect(page).toContain(
        "<ChangesLockedContext.Provider value={locked}>",
      );
    },
  );
});
