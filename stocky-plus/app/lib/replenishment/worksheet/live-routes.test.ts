/**
 * The replenishment table's two routes, with storage, purchasing and the
 * worksheet engine replaced: which forecast opens, the empty state, Run
 * forecast, and that the table's forms reach the worksheet's own handlers
 * under the same plan and permission checks.
 */
import { createElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { resolveEntitlements } from "../../../billing/entitlements";
import { TickedOrderBar } from "../../../components/replenishment/LiveForecast";
import type { WorksheetHeader } from "./store.server";

const mocks = vi.hoisted(() => ({
  entitlements: vi.fn(),
  getWorksheet: vi.fn(),
  listWorksheets: vi.fn(),
  loadWorksheetPage: vi.fn(),
  getWorksheetTotals: vi.fn(),
  getOrderGroups: vi.fn(),
  loadPendingSelection: vi.fn(),
  createDraftOrders: vi.fn(),
  draftOrderPort: vi.fn(),
  generateWorksheet: vi.fn(),
  getReplenishmentDefaults: vi.fn(),
  getWorksheetColumns: vi.fn(),
  orderHistory: vi.fn(),
  profile: vi.fn(),
  requirePurchasingContext: vi.fn(),
  getOpenOrderNumbers: vi.fn(),
  locations: vi.fn(),
}));

const context = {
  admin: { graphql: vi.fn() },
  tenant: { shopId: "shop-a", myshopifyDomain: "shop-a.myshopify.com" },
  db: {
    authority: { shopId: "shop-a" },
    shopifyLocationFact: { count: vi.fn(async () => 1) },
    shopifyVariantFact: { count: vi.fn(async () => 1) },
  },
};

vi.mock("../../../tenant/require-admin-tenant.server", () => ({
  requireAdminTenant: vi.fn(async () => context),
}));
vi.mock("../../../services/purchasing/actor.server", () => ({
  requirePurchasingContext: mocks.requirePurchasingContext,
}));
vi.mock("../../../billing/entitlements.server", async (original) => ({
  ...(await original<typeof import("../../../billing/entitlements.server")>()),
  getShopEntitlements: mocks.entitlements,
}));
vi.mock("../../../sync/sync-status.server", () => ({
  readOrderHistoryStatus: mocks.orderHistory,
}));
vi.mock("../../../tenant/bootstrap.server", () => ({
  readShopReportingProfile: mocks.profile,
}));
vi.mock("./store.server", async (original) => ({
  ...(await original<typeof import("./store.server")>()),
  getWorksheet: mocks.getWorksheet,
  listWorksheets: mocks.listWorksheets,
  loadWorksheetPage: mocks.loadWorksheetPage,
  getWorksheetTotals: mocks.getWorksheetTotals,
}));
vi.mock("./options.server", () => ({
  loadSetupOptions: vi.fn(async () => ({ locations: mocks.locations(), vendors: ["Acme"], productTypes: [] })),
}));
vi.mock("./orders.server", async (original) => ({
  ...(await original<typeof import("./orders.server")>()),
  getOrderGroups: mocks.getOrderGroups,
  loadPendingSelection: mocks.loadPendingSelection,
  createDraftOrders: mocks.createDraftOrders,
}));
vi.mock("./generate.server", async (original) => ({
  ...(await original<typeof import("./generate.server")>()),
  generateWorksheet: mocks.generateWorksheet,
}));
vi.mock("../settings.server", async (original) => ({
  ...(await original<typeof import("../settings.server")>()),
  getReplenishmentDefaults: mocks.getReplenishmentDefaults,
  getWorksheetColumns: mocks.getWorksheetColumns,
}));
vi.mock("./purchasing.server", () => ({
  draftOrderPort: mocks.draftOrderPort,
  getOpenOrderNumbers: mocks.getOpenOrderNumbers,
  purchasingSources: { listSuppliers: vi.fn(async () => [{ id: "sup_1", name: "Acme Wines" }]) },
}));

import {
  default as StartPage,
  action as startAction,
  loader as startLoader,
} from "../../../routes/app.replenishment_.live._index";
import {
  default as TablePage,
  action as tableAction,
  loader as tableLoader,
} from "../../../routes/app.replenishment_.live.$forecastId";
import WorksheetPage, {
  loader as worksheetLoader,
} from "../../../routes/app.replenishment_.$worksheetId";
import { renderRoute } from "../../../test-utils/render-route";
import { WorksheetError, type WorksheetSummary } from "./generate.server";
import { INITIAL_DEFAULTS } from "../settings.server";

const ACTIVE = resolveEntitlements([
  {
    id: "gid://shopify/AppSubscription/1",
    name: "Essentials",
    status: "ACTIVE",
    planHandle: "essentials",
    createdAt: "2026-10-02T00:00:00Z",
    currentPeriodEnd: "2027-12-01T00:00:00Z",
    trialEndsAt: null,
    endsAtPeriodEnd: false,
    billingInterval: "EVERY_30_DAYS",
    price: { amount: "29.0", currencyCode: "USD" },
  },
]);

const MAIN = "gid://shopify/Location/1";

function forecast(id: string, overrides: Partial<WorksheetHeader> = {}): WorksheetHeader {
  return {
    id,
    method: "LAST_X_DAYS",
    scopeKey: "SHOP",
    scopeName: null,
    settings: {
      params: { method: "LAST_X_DAYS", sampleDays: 60, suggestDays: 30 },
      scopeKey: "SHOP",
      incomingSource: "SHOPIFY_INCOMING",
      rounding: { applyMinimumOrderQuantity: true, roundUpToPackSize: false },
      selection: { vendor: null, productType: null, supplierId: null },
    },
    asOfLocalDate: "2026-12-22",
    timeZone: "America/New_York",
    summary: null,
    lineCount: 2,
    generatedAt: new Date("2026-12-22T15:00:00Z"),
    ...overrides,
  };
}

function request(path: string, fields?: Record<string, string | string[]>) {
  const url = `https://app.example${path}`;
  if (!fields) return new Request(url);
  const body = new FormData();
  for (const [name, value] of Object.entries(fields)) {
    for (const entry of Array.isArray(value) ? value : [value]) body.append(name, entry);
  }
  return new Request(url, { method: "POST", body });
}

const startGet = (search = "") =>
  ({
    request: request(`/app/replenishment/live${search}`),
    params: {},
    context: {},
  }) as unknown as LoaderFunctionArgs;
const startPost = (fields: Record<string, string>) =>
  ({
    request: request("/app/replenishment/live", fields),
    params: {},
    context: {},
  }) as unknown as ActionFunctionArgs;
const tableGet = (id = "ws_1", search = "") =>
  ({
    request: request(`/app/replenishment/live/${id}${search}`),
    params: { forecastId: id },
    context: {},
  }) as unknown as LoaderFunctionArgs;
const tablePost = (fields: Record<string, string | string[]>, id = "ws_1") =>
  ({
    request: request(`/app/replenishment/live/${id}`, fields),
    params: { forecastId: id },
    context: {},
  }) as unknown as ActionFunctionArgs;

async function thrown(run: () => Promise<unknown>): Promise<Response> {
  try {
    await run();
  } catch (error) {
    if (error instanceof Response) return error;
    throw error;
  }
  throw new Error("Expected a Response to be thrown");
}

beforeEach(() => {
  for (const mock of Object.values(mocks)) mock.mockReset();
  vi.useRealTimers();
  mocks.entitlements.mockResolvedValue(ACTIVE);
  mocks.orderHistory.mockResolvedValue("ready");
  mocks.requirePurchasingContext.mockResolvedValue({
    ...context,
    actor: { type: "STAFF", id: "staff-1" },
  });
  mocks.profile.mockResolvedValue({
    ianaTimezone: "America/New_York",
    currencyCode: "USD",
    installedAt: new Date("2026-08-01T00:00:00Z"),
  });
  mocks.getReplenishmentDefaults.mockResolvedValue(INITIAL_DEFAULTS);
  mocks.getWorksheetColumns.mockResolvedValue([]);
  mocks.loadWorksheetPage.mockResolvedValue({ lines: [], page: 1, pageCount: 1, matching: 0 });
  mocks.getWorksheetTotals.mockResolvedValue(null);
  mocks.getOpenOrderNumbers.mockResolvedValue({});
  mocks.locations.mockReturnValue([]);
  mocks.getOrderGroups.mockResolvedValue({ groups: [], linesWithoutSupplier: 0 });
  mocks.draftOrderPort.mockReturnValue({ maxLinesPerOrder: 1000, create: vi.fn() });
});

describe("opening the replenishment table", () => {
  it("opens the newest forecast when nothing is chosen", async () => {
    mocks.listWorksheets.mockResolvedValue([forecast("ws_new"), forecast("ws_old")]);
    const response = await thrown(() => startLoader(startGet()));
    expect(response.headers.get("Location")).toBe("/app/replenishment/live/ws_new");
  });

  it("opens the newest forecast for the chosen location and supplier", async () => {
    const forSupplier = forecast("ws_supplier", {
      scopeKey: MAIN,
      settings: {
        ...forecast("x").settings!,
        scopeKey: MAIN,
        selection: { vendor: null, productType: null, supplierId: "sup_1" },
      },
    });
    mocks.listWorksheets.mockResolvedValue([forecast("ws_new"), forSupplier]);
    const response = await thrown(() =>
      startLoader(startGet(`?scope=${encodeURIComponent(MAIN)}&supplier=sup_1`)),
    );
    expect(response.headers.get("Location")).toBe(
      `/app/replenishment/live/ws_supplier?scope=${encodeURIComponent(MAIN)}&supplier=sup_1`,
    );
  });

  it("keeps the parameters Shopify opens the app with, so a direct link is not a blank page", async () => {
    const shopify = "?embedded=1&host=YWRtaW4&id_token=token&shop=shop-a.myshopify.com";
    mocks.listWorksheets.mockResolvedValue([forecast("ws_new")]);
    const opened = await thrown(() => startLoader(startGet(shopify)));
    expect(opened.headers.get("Location")).toBe(`/app/replenishment/live/ws_new${shopify}`);

    mocks.getWorksheet.mockResolvedValue(null);
    const gone = await thrown(() => tableLoader(tableGet("ws_gone", shopify)));
    expect(gone.headers.get("Location")).toBe(`/app/replenishment/live${shopify}`);
  });

  it("offers one Run forecast button with the default settings when there is no forecast", async () => {
    mocks.listWorksheets.mockResolvedValue([]);
    const data = (await startLoader(startGet())) as Exclude<
      Awaited<ReturnType<typeof startLoader>>,
      Response
    >;
    expect(data).toMatchObject({
      choice: { scopeKey: "SHOP", supplierId: null, vendor: null },
      method: "Sales from the last 30 days, to cover 30 days",
      hasForecasts: false,
      storeDetailsMissing: false,
      locked: false,
    });
    expect(data.suppliers).toEqual([{ id: "sup_1", name: "Acme Wines" }]);
  });

  it("still opens for a shop whose plan has ended, with changes locked", async () => {
    mocks.entitlements.mockResolvedValue(resolveEntitlements([]));
    mocks.listWorksheets.mockResolvedValue([]);
    await expect(startLoader(startGet())).resolves.toMatchObject({ locked: true });
  });
});

describe("Run forecast from the empty table", () => {
  it("runs the defaults for the chosen products and opens the new forecast", async () => {
    mocks.generateWorksheet.mockResolvedValue({ id: "ws_made", lineCount: 3 });
    const response = (await startAction(startPost({ vendor: "Acme" }))) as Response;
    expect(response.headers.get("Location")).toBe("/app/replenishment/live/ws_made");
    expect(mocks.generateWorksheet).toHaveBeenCalledWith(
      context.db,
      expect.anything(),
      expect.objectContaining({
        settings: expect.objectContaining({
          params: { method: "LAST_X_DAYS", sampleDays: 30, suggestDays: 30 },
          scopeKey: "SHOP",
          selection: { vendor: "Acme", productType: null, supplierId: null },
        }),
        shop: { timeZone: "America/New_York", currencyCode: "USD", installedAt: expect.any(Date) },
      }),
    );
  });

  it("tells a store above the forecast limit to forecast one supplier or vendor at a time", async () => {
    mocks.generateWorksheet.mockRejectedValue(
      new WorksheetError("too_many_variants", "This selection has more than 5,000 variants."),
    );
    await expect(startAction(startPost({}))).resolves.toEqual({
      ok: false,
      message:
        "These products have more than 5,000 variants, more than one forecast can hold, so no forecast was made. Choose one supplier or vendor under Products and run the forecast for each in turn.",
    });
  });

  it("asks for a target first when the default method is a target with none saved", async () => {
    mocks.getReplenishmentDefaults.mockResolvedValue({
      ...INITIAL_DEFAULTS,
      defaultMethod: "TARGET_STOCK_LEVEL",
      targetQuantity: null,
    });
    await expect(startAction(startPost({}))).resolves.toMatchObject({ ok: false });
    expect(mocks.generateWorksheet).not.toHaveBeenCalled();
  });

  it("explains that store details are still syncing", async () => {
    mocks.profile.mockResolvedValue({ ianaTimezone: null, currencyCode: null, installedAt: null });
    await expect(startAction(startPost({}))).resolves.toMatchObject({
      ok: false,
      message: expect.stringContaining("have not synced from Shopify yet"),
    });
    expect(mocks.generateWorksheet).not.toHaveBeenCalled();
  });

  it("is refused without a plan that includes replenishment", async () => {
    mocks.entitlements.mockResolvedValue(resolveEntitlements([]));
    const response = await thrown(() => startAction(startPost({})));
    expect(response.status).toBe(403);
    expect(mocks.generateWorksheet).not.toHaveBeenCalled();
  });
});

describe("the forecast table", () => {
  it("says when the forecast has its own filters instead of naming all products", async () => {
    const mixed = forecast("ws_1");
    mixed.settings!.selection = { vendor: "Acme", productType: null, supplierId: "sup_1" };
    mocks.listWorksheets.mockResolvedValue([mixed]);
    mocks.getWorksheet.mockResolvedValue(mixed);
    await expect(tableLoader(tableGet())).resolves.toMatchObject({ picker: { ownProducts: true } });

    mocks.getWorksheet.mockResolvedValue(forecast("ws_1"));
    await expect(tableLoader(tableGet())).resolves.toMatchObject({ picker: { ownProducts: false } });
  });

  it("tells whose sales a location's forecast counted", async () => {
    const locations = [
      { gid: MAIN, name: "Main Street" },
      { gid: "gid://shopify/Location/2", name: "Harbor East" },
    ];
    mocks.locations.mockReturnValue(locations);
    mocks.listWorksheets.mockResolvedValue([]);
    const counted = async (overrides: Partial<WorksheetHeader>) => {
      mocks.getWorksheet.mockResolvedValue(forecast("ws_1", overrides));
      return ((await tableLoader(tableGet())) as { worksheet: { salesFrom: string | null } })
        .worksheet.salesFrom;
    };
    expect(await counted({ scopeKey: MAIN, scopeName: "Main Street" })).toBe("WHOLE_STORE");
    const own = { ...forecast("ws_1").settings!, scopeKey: MAIN, salesFrom: "LOCATION" as const };
    expect(await counted({ scopeKey: MAIN, settings: own })).toBe("LOCATION");
    expect(await counted({})).toBeNull();

    // With a single location, its sales are the whole store's.
    mocks.locations.mockReturnValue(locations.slice(0, 1));
    expect(await counted({ scopeKey: MAIN })).toBeNull();
  });

  it("sends an old link for a replaced forecast to the newest one", async () => {
    mocks.getWorksheet.mockResolvedValue(null);
    const response = await thrown(() => tableLoader(tableGet("ws_gone")));
    expect(response.headers.get("Location")).toBe("/app/replenishment/live");
  });

  it("says how old the forecast is and marks it out of date from the next day", async () => {
    vi.useFakeTimers({ now: new Date("2026-12-25T17:00:00Z"), toFake: ["Date"] });
    mocks.getWorksheet.mockResolvedValue(forecast("ws_1"));
    mocks.listWorksheets.mockResolvedValue([forecast("ws_1")]);
    const data = await tableLoader(tableGet());
    expect(data.age).toEqual({ label: "3 days ago", badge: "3 days ago", stale: true });
    expect(data.newerForecastId).toBeNull();
    expect(data.tab).toBe("product");
  });

  it("marks variants that are already on an open purchase order", async () => {
    mocks.getWorksheet.mockResolvedValue(forecast("ws_1"));
    mocks.listWorksheets.mockResolvedValue([forecast("ws_1")]);
    mocks.loadWorksheetPage.mockResolvedValue({
      lines: [{ id: "line_a", variantGid: "gid://shopify/ProductVariant/1" }],
      page: 1,
      pageCount: 1,
      matching: 1,
    });
    const openOrders = { "gid://shopify/ProductVariant/1": ["PO-1016"] };
    mocks.getOpenOrderNumbers.mockResolvedValue(openOrders);
    await expect(tableLoader(tableGet())).resolves.toMatchObject({ openOrders });
    expect(mocks.getOpenOrderNumbers).toHaveBeenCalledWith(context.db, [
      "gid://shopify/ProductVariant/1",
    ]);
  });

  it("points to a newer forecast for the same choice", async () => {
    mocks.getWorksheet.mockResolvedValue(forecast("ws_1"));
    mocks.listWorksheets.mockResolvedValue([forecast("ws_2"), forecast("ws_1")]);
    const data = await tableLoader(tableGet("ws_1", "?tab=supplier"));
    expect(data.newerForecastId).toBe("ws_2");
    expect(data.tab).toBe("supplier");
  });

  it("re-runs the shown forecast with exactly its settings", async () => {
    const shown = forecast("ws_1", {
      settings: {
        ...forecast("x").settings!,
        selection: { vendor: null, productType: "Wine", supplierId: null },
      },
    });
    mocks.getWorksheet.mockResolvedValue(shown);
    mocks.generateWorksheet.mockResolvedValue({ id: "ws_2", lineCount: 2 });
    const response = (await tableAction(tablePost({ intent: "runForecast" }))) as Response;
    expect(response.headers.get("Location")).toBe("/app/replenishment/live/ws_2");
    expect(mocks.generateWorksheet.mock.calls[0][2].settings).toEqual(shown.settings);
  });

  it("reports a forecast that could not be run", async () => {
    mocks.getWorksheet.mockResolvedValue(forecast("ws_1"));
    mocks.generateWorksheet.mockRejectedValue(
      new WorksheetError("no_variants", "No products match this selection."),
    );
    await expect(tableAction(tablePost({ intent: "runForecast" }))).resolves.toEqual({
      intent: "runForecast",
      ok: false,
      message: "No products match this selection.",
    });
  });

  it("creates purchase orders from the ticked rows through the worksheet's own handler", async () => {
    mocks.getWorksheet.mockResolvedValue(forecast("ws_1"));
    mocks.loadPendingSelection.mockResolvedValue({
      bySupplier: new Map([["sup_1", [{ id: "line_a" }]]]),
      withoutSupplier: 0,
    });
    mocks.createDraftOrders.mockResolvedValue([{ purchaseOrderNumber: "PO-1001" }]);
    await expect(
      tableAction(
        tablePost({ intent: "createOrders", orderLineId: ["line_a"], locationGid: MAIN }),
      ),
    ).resolves.toEqual({
      intent: "createOrders",
      ok: true,
      orders: [{ purchaseOrderNumber: "PO-1001" }],
    });
    expect(mocks.loadPendingSelection).toHaveBeenCalledWith(context.db, "ws_1", {
      kind: "lines",
      lineIds: ["line_a"],
    });
  });

  it("changes nothing on a forecast the shop does not have", async () => {
    mocks.getWorksheet.mockResolvedValue(null);
    for (const intent of ["runForecast", "createOrders"]) {
      const response = await thrown(() => tableAction(tablePost({ intent })));
      expect(response.status).toBe(404);
    }
    expect(mocks.generateWorksheet).not.toHaveBeenCalled();
    expect(mocks.createDraftOrders).not.toHaveBeenCalled();
  });

  it("refuses every change without a plan, before the forecast is read", async () => {
    mocks.entitlements.mockResolvedValue(resolveEntitlements([]));
    const response = await thrown(() =>
      tableAction(tablePost({ intent: "createOrders", orderLineId: ["line_a"] })),
    );
    expect(response.status).toBe(403);
    expect(mocks.getWorksheet).not.toHaveBeenCalled();
    expect(mocks.createDraftOrders).not.toHaveBeenCalled();
  });

  it("changes nothing when the request fails sign-in", async () => {
    mocks.requirePurchasingContext.mockRejectedValue(new Response("Forbidden", { status: 403 }));
    const response = await thrown(() => tableAction(tablePost({ intent: "runForecast" })));
    expect(response.status).toBe(403);
    expect(mocks.generateWorksheet).not.toHaveBeenCalled();
  });
});

describe("a new store whose first orders are still being imported (R1)", () => {
  const IMPORTING = "Your order history is still being imported";
  const NOT_STARTED = "Your order history has not been imported";
  const ARRIVED = "The forecast was run before your order history was in";
  const LOW = "These quantities can be too low";

  /** Coverage says FULL during the import: it only looks at how far back the history starts. */
  const summary = (orderHistory: WorksheetSummary["orderHistory"]): WorksheetSummary => ({
    currencyCode: "USD",
    salesWindow: { start: "2026-11-22", end: "2026-12-21", days: 30 },
    coverage: { kind: "FULL" },
    historyStartLocalDate: "2026-10-21",
    orderHistory,
    abcWindow: null,
    notStockedAtLocation: 0,
    excludedOrders: { test: 0, cancelled: 0, inconsistentUnits: 0, missingSalesRecords: 0 },
  });

  beforeEach(() => {
    mocks.listWorksheets.mockResolvedValue([]);
    mocks.getWorksheetTotals.mockResolvedValue({
      variants: 1,
      toOrder: 1,
      unitsToOrder: 5,
      lowStock: 1,
      withWarnings: 0,
      edited: 0,
      ordered: 0,
    });
    mocks.getOrderGroups.mockResolvedValue({
      groups: [
        {
          supplierId: "sup_1",
          supplierName: "Acme Wines",
          lines: 1,
          units: 5,
          costByCurrency: [],
          linesWithoutCost: 1,
        },
      ],
      linesWithoutSupplier: 0,
    });
  });

  const start = async () => renderRoute(StartPage, await startLoader(startGet()));
  const table = async (search = "") =>
    renderRoute(TablePage, await tableLoader(tableGet("ws_1", search)));
  const custom = async () =>
    renderRoute(
      WorksheetPage,
      await worksheetLoader({
        ...tableGet(),
        params: { worksheetId: "ws_1" },
      } as unknown as LoaderFunctionArgs),
    );

  it("warns before the first forecast is run", async () => {
    mocks.orderHistory.mockResolvedValue("importing");
    expect(await start()).toContain(IMPORTING);
    mocks.orderHistory.mockResolvedValue("not_started");
    expect(await start()).toContain(NOT_STARTED);
    mocks.orderHistory.mockResolvedValue("ready");
    expect(await start()).not.toContain("order history");
  });

  it.each([
    ["the live table", table],
    ["a custom worksheet", custom],
  ])("warns on %s until a forecast is run with every order", async (_page, open) => {
    mocks.getWorksheet.mockResolvedValue(forecast("ws_1", { summary: summary("importing") }));
    mocks.orderHistory.mockResolvedValue("importing");
    expect(await open()).toContain(IMPORTING);

    // The import is done, but the saved numbers are still the low ones.
    mocks.orderHistory.mockResolvedValue("ready");
    expect(await open()).toContain(ARRIVED);

    mocks.getWorksheet.mockResolvedValue(forecast("ws_1", { summary: summary("ready") }));
    const complete = await open();
    expect(complete).not.toContain(IMPORTING);
    expect(complete).not.toContain(ARRIVED);
  });

  it.each([
    ["the live table by supplier", () => table("?tab=supplier")],
    ["a custom worksheet", custom],
  ])("warns beside the purchase order buttons on %s", async (_page, open) => {
    mocks.getWorksheet.mockResolvedValue(forecast("ws_1", { summary: summary("importing") }));
    expect(await open()).toContain(LOW);

    // Shelf limits do not come from sales, so these quantities are right.
    mocks.getWorksheet.mockResolvedValue(
      forecast("ws_1", { method: "FILL_SHELVES", summary: summary("importing") }),
    );
    const shelves = await open();
    expect(shelves).toContain(ARRIVED);
    expect(shelves).not.toContain(LOW);

    mocks.getWorksheet.mockResolvedValue(forecast("ws_1", { summary: summary("ready") }));
    expect(await open()).not.toContain(LOW);
  });

  it("warns beside the button that orders ticked rows", async () => {
    const bar = (lowQuantities: boolean) =>
      renderRoute(
        () =>
          createElement(TickedOrderBar, {
            ticks: { current: null },
            destination: null,
            locations: [{ gid: MAIN, name: "Main street" }],
            lowQuantities,
            rowsKey: "",
          }),
        null,
      );
    expect(await bar(true)).toContain(LOW);
    expect(await bar(false)).not.toContain(LOW);
  });
});
