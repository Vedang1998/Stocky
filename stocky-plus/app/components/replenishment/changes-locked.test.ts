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
import { EVERY_DAY_COUNTS_HELP } from "../../lib/replenishment/types";
import { parseWorksheetView } from "../../lib/replenishment/worksheet/view";
import type { WorksheetLine } from "../../lib/replenishment/worksheet/store.server";
import Replenishment from "../../routes/app.replenishment";
import { renderRoute } from "../../test-utils/render-route";
import { ChangesLockedContext } from "./changes-locked";
import { ColumnsModal } from "./ColumnsModal";
import { LevelsBulkModal } from "./LevelsBulkModal";
import { LineDetailModal } from "./LineDetailModal";
import { OrderPanel } from "./OrderPanel";
import { WorksheetTable } from "./WorksheetTable";

/**
 * Whether a component's source can send a change: a fetcher typed with a
 * change result, a form or submit that posts, or useSubmit.
 */
function sendsChange(source: string): boolean {
  return (
    /useFetcher<(?:WorksheetActionResult|LevelsActionResult)>/.test(source) ||
    /method(?:=|:\s*)["']post["']/i.test(source) ||
    /\buseSubmit\(/.test(source)
  );
}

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

const supplier = (supplierId: string, supplierName: string) => ({
  supplierId,
  supplierName,
  vendorSku: null,
  moq: null,
  packSize: null,
  supplierCost: "8.50",
  currency: "USD",
  leadTimeDays: 7,
  leadTimeSource: "supplier_default" as const,
  isPreferred: false,
});

/** A row not yet ordered, its quantity edited, with two suppliers and none preferred. */
const LINE: WorksheetLine = {
  id: "line_1",
  variantGid: "gid://shopify/ProductVariant/201",
  productGid: "gid://shopify/Product/101",
  productTitle: "Merlot",
  variantTitle: "750 ml",
  sku: "MER-750",
  barcode: null,
  vendor: "Acme",
  productType: "Wine",
  imageUrl: null,
  priceAmount: "20",
  priceCurrencyCode: "USD",
  unitCostAmount: null,
  unitCostCurrencyCode: null,
  supplierCostAmount: null,
  supplierCostCurrencyCode: null,
  supplierId: null,
  supplierName: null,
  vendorSku: null,
  minimumOrderQuantity: null,
  packSize: null,
  supplierCount: 2,
  tracked: true,
  availableQuantity: 10,
  onHandQuantity: 12,
  committedQuantity: 2,
  incomingQuantity: 0,
  netUnits: 30,
  distinctOrders: 2,
  revenueAmount: "600",
  unitsPerDay: "1.00",
  abcClass: "B",
  stockStatus: "LOW",
  daysOfStock: "10.0",
  depletionDate: "2026-11-20",
  leadTimeDays: 7,
  leadTimeSource: "SUPPLIER_DEFAULT",
  reorderPoint: 7,
  reorderPointSource: "AUTOMATIC",
  forecastDemand: "30.00",
  parityQuantity: 17,
  suggestedQuantity: 17,
  finalQuantity: 20,
  orderQuantity: 20,
  warningCodes: [],
  detail: {
    trace: [],
    healthTrace: [],
    warnings: [],
    adjustments: [],
    lowStockReasons: [],
    baseNeed: "17.0000",
    levels: {
      minimumQuantity: null,
      shelfLimitQuantity: null,
      safetyStockQuantity: null,
      reorderPointQuantity: null,
    },
    suppliers: [
      supplier("sup_acme", "Acme Wines"),
      supplier("sup_bolt", "Bolt Imports"),
    ],
  },
  purchaseOrderId: null,
  purchaseOrderNumber: null,
};

/** Each form: what it does, the form, a label it shows, and its controls that send a change. */
const forms: Array<[string, ComponentType, RegExp, number]> = [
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
        lowQuantities: false,
      }),
    /Create (?:draft|all 2 draft purchase orders)/,
    3,
  ],
  [
    "saving the columns",
    () => createElement(ColumnsModal, { id: "columns", columns: [] }),
    /Save columns/,
    1,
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
    1,
  ],
  [
    "changing a row's order quantity",
    () =>
      createElement(WorksheetTable, {
        lines: [LINE],
        columns: [],
        currencyCode: "USD",
        salesDays: 30,
        smartForecast: { status: "OFF" },
        view: parseWorksheetView(new URLSearchParams()),
        path: "/app/replenishment/w1",
        detailModalId: "detail",
        onOpenDetail: () => {},
      }),
    /Use suggestion/,
    2,
  ],
  [
    "choosing a row's supplier and recalculating it",
    () =>
      createElement(LineDetailModal, {
        id: "detail",
        line: LINE,
        context: {
          worksheetId: "w1",
          currencyCode: "USD",
          salesPeriod: "Oct 12, 2026 to Nov 10, 2026",
          salesDays: 30,
          abcPeriod: null,
          scope: { key: "SHOP", name: "All locations" },
        },
        previewDefaults: {
          method: "LAST_X_DAYS",
          sampleDays: "30",
          suggestDays: "30",
          startDate: "",
          endDate: "",
          targetQuantity: "",
        },
      }),
    /Use this supplier[\s\S]*Calculate/,
    2,
  ],
];

describe("Replenishment forms over the plan's limits (R228-15)", () => {
  it.each(forms)("disables %s", async (_name, Component, label, controls) => {
    const open = await render(false, Component);
    const locked = await render(true, Component);

    expect(open).toMatch(label);
    expect(disabledControls(open)).toEqual([]);
    expect(disabledControls(locked)).toHaveLength(controls);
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
      orderHistory: "ready",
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
    // Said open or locked: what the average does not correct for.
    for (const page of [open, locked]) expect(page).toContain(EVERY_DAY_COUNTS_HELP);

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

  it("says beside another period that every day of the sales period counts", async () => {
    const [, RowDetails] = forms[forms.length - 1];
    expect(await render(false, RowDetails)).toContain(EVERY_DAY_COUNTS_HELP);
  });

  it("is read by every Replenishment component that sends a change", () => {
    const dir = __dirname;
    const forChanges = readdirSync(dir)
      .filter((file) => file.endsWith(".tsx"))
      .filter((file) => sendsChange(readFileSync(join(dir, file), "utf8")));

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

  it("counts any way a component can post as sending a change (R238-2)", () => {
    for (const source of [
      "const fetcher = useFetcher<WorksheetActionResult>();",
      "const save = useFetcher<LevelsActionResult>();",
      '<fetcher.Form method="post">',
      '<Form method="post" action="/app/replenishment">',
      '<form method="POST">',
      'fetcher.submit(form, { method: "post" });',
      "const submit = useSubmit();",
    ]) {
      expect(sendsChange(source), source).toBe(true);
    }
    for (const source of [
      "const stored = useFetcher<LevelsLoaderResult>(); stored.load(path);",
      '<Form method="get">',
    ]) {
      expect(sendsChange(source), source).toBe(false);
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
