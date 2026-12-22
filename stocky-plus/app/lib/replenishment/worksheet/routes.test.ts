/**
 * The worksheet page's loader and action and the CSV export, with storage
 * and purchasing replaced: who may reach them, what each form does with its
 * input, and how failures are reported to the merchant.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { Prisma } from "@prisma/client";
import { forgetPlanLimitCountsForTests } from "../../../billing/plan-limits.server";
import { resolveEntitlements } from "../../../billing/entitlements";
import { PurchasingError } from "../../../services/purchasing/errors";
import type { WorksheetHeader, WorksheetLine } from "./store.server";

const mocks = vi.hoisted(() => ({
  entitlements: vi.fn(),
  getWorksheet: vi.fn(),
  getWorksheetLine: vi.fn(),
  setFinalQuantity: vi.fn(),
  streamWorksheetLines: vi.fn(),
  getOrderGroups: vi.fn(),
  loadPendingSelection: vi.fn(),
  createDraftOrders: vi.fn(),
  checkPurchaseOrderAllowance: vi.fn(),
  previewLineSuggestion: vi.fn(),
  draftOrderPort: vi.fn(),
  saveWorksheetColumns: vi.fn(),
  listViewVariantGids: vi.fn(),
  applyRuleChanges: vi.fn(),
  loadWorksheetPage: vi.fn(),
  getWorksheetTotals: vi.fn(),
  loadSetupOptions: vi.fn(),
  getReplenishmentDefaults: vi.fn(),
  getWorksheetColumns: vi.fn(),
}));

const context = {
  admin: { graphql: vi.fn() },
  tenant: { shopId: "shop-a", myshopifyDomain: "shop-a.myshopify.com" },
  db: {
    authority: { shopId: "shop-a" },
    // Within every plan's location and active variant limits.
    shopifyLocationFact: { count: vi.fn(async () => 1) },
    shopifyVariantFact: { count: vi.fn(async () => 1) },
  },
};

vi.mock("../../../tenant/require-admin-tenant.server", () => ({
  requireAdminTenant: vi.fn(async () => context),
}));
vi.mock("../../../services/purchasing/actor.server", () => ({
  requirePurchasingContext: vi.fn(async () => ({
    ...context,
    actor: { type: "STAFF", id: "staff-1" },
  })),
}));
vi.mock("../../../billing/entitlements.server", async (original) => ({
  ...(await original<typeof import("../../../billing/entitlements.server")>()),
  getShopEntitlements: mocks.entitlements,
}));
vi.mock("../../../tenant/bootstrap.server", () => ({
  readShopReportingProfile: vi.fn(async () => ({
    ianaTimezone: "America/New_York",
    currencyCode: "USD",
    installedAt: new Date("2026-08-01T00:00:00Z"),
  })),
}));
vi.mock("./store.server", async (original) => ({
  ...(await original<typeof import("./store.server")>()),
  getWorksheet: mocks.getWorksheet,
  getWorksheetLine: mocks.getWorksheetLine,
  setFinalQuantity: mocks.setFinalQuantity,
  streamWorksheetLines: mocks.streamWorksheetLines,
  listViewVariantGids: mocks.listViewVariantGids,
  loadWorksheetPage: mocks.loadWorksheetPage,
  getWorksheetTotals: mocks.getWorksheetTotals,
}));
vi.mock("./options.server", () => ({
  // A promise of its own: a mock listens to the ones it returns, which would
  // hide a rejection the page left unhandled.
  loadSetupOptions: async () => mocks.loadSetupOptions(),
}));
vi.mock("../rules.server", async (original) => ({
  ...(await original<typeof import("../rules.server")>()),
  applyRuleChanges: mocks.applyRuleChanges,
}));
vi.mock("./orders.server", async (original) => ({
  ...(await original<typeof import("./orders.server")>()),
  getOrderGroups: mocks.getOrderGroups,
  loadPendingSelection: mocks.loadPendingSelection,
  createDraftOrders: mocks.createDraftOrders,
}));
vi.mock("./order-limit.server", () => ({
  checkPurchaseOrderAllowance: mocks.checkPurchaseOrderAllowance,
}));
vi.mock("./preview.server", () => ({ previewLineSuggestion: mocks.previewLineSuggestion }));
vi.mock("../settings.server", async (original) => ({
  ...(await original<typeof import("../settings.server")>()),
  saveWorksheetColumns: mocks.saveWorksheetColumns,
  getReplenishmentDefaults: mocks.getReplenishmentDefaults,
  getWorksheetColumns: mocks.getWorksheetColumns,
}));
vi.mock("./purchasing.server", () => ({
  draftOrderPort: mocks.draftOrderPort,
  purchasingSources: { listSuppliers: vi.fn(async () => []) },
}));

import { action, loader } from "../../../routes/app.replenishment_.$worksheetId";
import { loader as exportLoader } from "../../../routes/app.replenishment_.$worksheetId_.export";
import { WorksheetError } from "./generate.server";
import { WorksheetEditError } from "./store.server";
import { INITIAL_DEFAULTS } from "../settings.server";

const ACTIVE = resolveEntitlements([
  {
    id: "gid://shopify/AppSubscription/1",
    name: "Essentials",
    status: "ACTIVE",
    planHandle: "essentials",
    createdAt: "2026-10-02T00:00:00Z",
    currentPeriodEnd: "2026-12-01T00:00:00Z",
    trialEndsAt: null,
    endsAtPeriodEnd: false,
    billingInterval: "EVERY_30_DAYS",
    price: { amount: "29.0", currencyCode: "USD" },
  },
]);

const WORKSHEET: WorksheetHeader = {
  id: "ws_1",
  method: "LAST_X_DAYS",
  scopeKey: "SHOP",
  scopeName: null,
  settings: {
    params: { method: "LAST_X_DAYS", sampleDays: 30, suggestDays: 30 },
    scopeKey: "SHOP",
    incomingSource: "SHOPIFY_INCOMING",
    rounding: { applyMinimumOrderQuantity: false, roundUpToPackSize: false },
    selection: { vendor: null, productType: null, supplierId: null },
  },
  asOfLocalDate: "2026-11-10",
  timeZone: "America/New_York",
  summary: null,
  lineCount: 2,
  generatedAt: new Date("2026-11-10T15:00:00Z"),
};

function post(fields: Record<string, string | string[]>): ActionFunctionArgs {
  const body = new FormData();
  for (const [name, value] of Object.entries(fields)) {
    for (const entry of Array.isArray(value) ? value : [value]) body.append(name, entry);
  }
  return {
    request: new Request("https://app.example/app/replenishment/ws_1", { method: "POST", body }),
    params: { worksheetId: "ws_1" },
    context: {},
  } as unknown as ActionFunctionArgs;
}

/** A GET of the worksheet page, or of `path` below it such as the export. */
function get(path = ""): LoaderFunctionArgs {
  return {
    request: new Request(`https://app.example/app/replenishment/ws_1${path}`),
    params: { worksheetId: "ws_1" },
    context: {},
  } as unknown as LoaderFunctionArgs;
}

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
  mocks.entitlements.mockResolvedValue(ACTIVE);
  mocks.getWorksheet.mockResolvedValue(WORKSHEET);
  mocks.draftOrderPort.mockReturnValue({ maxLinesPerOrder: 1000, create: vi.fn() });
  mocks.checkPurchaseOrderAllowance.mockResolvedValue({ allowed: true });
});

describe("worksheet page loader", () => {
  beforeEach(() => {
    mocks.loadWorksheetPage.mockResolvedValue({ lines: [], page: 1, pageCount: 1, matching: 0 });
    mocks.getWorksheetTotals.mockResolvedValue(null);
    mocks.getOrderGroups.mockResolvedValue([]);
    mocks.loadSetupOptions.mockResolvedValue({ locations: [] });
    mocks.getReplenishmentDefaults.mockResolvedValue(INITIAL_DEFAULTS);
    mocks.getWorksheetColumns.mockResolvedValue([]);
  });

  it("shows the worksheet unlocked to a shop with an active plan", async () => {
    const data = await loader(get());
    expect(data).toMatchObject({ locked: false, overLimit: null });
    expect(data.worksheet.id).toBe("ws_1");
  });

  it("still shows the worksheet to a shop whose plan has ended, with changes locked", async () => {
    mocks.entitlements.mockResolvedValue(resolveEntitlements([]));
    const data = await loader(get());
    expect(data).toMatchObject({ locked: true, overLimit: null });
    expect(data.worksheet.id).toBe("ws_1");
    expect(mocks.loadWorksheetPage).toHaveBeenCalledWith(context.db, "ws_1", expect.anything());
  });
});

describe("worksheet page loader when a read fails", () => {
  it("answers with the failure and leaves no rejection unhandled, which would end the server", async () => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      mocks.loadSetupOptions.mockRejectedValue(new Error("options query failed"));
      // The plan check answers after the options read has already failed.
      forgetPlanLimitCountsForTests();
      vi.mocked(context.db.shopifyLocationFact.count).mockImplementationOnce(
        () => new Promise((resolve) => setTimeout(() => resolve(1), 30)),
      );
      await expect(loader(get())).rejects.toThrow("options query failed");
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });
});

describe("worksheet page action", () => {
  it("is refused without a plan that includes replenishment, before anything is read", async () => {
    mocks.entitlements.mockResolvedValue(resolveEntitlements([]));
    const response = await thrown(() => action(post({ intent: "setQuantity", lineId: "l1", quantity: "5" })));
    expect(response.status).toBe(403);
    expect(mocks.getWorksheet).not.toHaveBeenCalled();
    expect(mocks.setFinalQuantity).not.toHaveBeenCalled();
  });

  it("answers 404 for a worksheet the shop does not have", async () => {
    mocks.getWorksheet.mockResolvedValue(null);
    const response = await thrown(() => action(post({ intent: "createOrders", supplierId: "sup_1" })));
    expect(response.status).toBe(404);
    expect(mocks.createDraftOrders).not.toHaveBeenCalled();
  });

  it("rejects a form it does not know", async () => {
    const response = await thrown(() => action(post({ intent: "deleteEverything" })));
    expect(response.status).toBe(400);
  });

  describe("saveColumns", () => {
    it("saves the ticked columns for the shop and returns what was stored", async () => {
      mocks.saveWorksheetColumns.mockResolvedValue(["sku", "abc"]);
      await expect(
        action(post({ intent: "saveColumns", column: ["abc", "sku", "notAColumn"] })),
      ).resolves.toEqual({ intent: "saveColumns", ok: true, columns: ["sku", "abc"] });
      expect(mocks.saveWorksheetColumns).toHaveBeenCalledWith(context.db, [
        "abc",
        "sku",
        "notAColumn",
      ]);
    });

    it("saves an empty choice when every optional column is unticked", async () => {
      mocks.saveWorksheetColumns.mockResolvedValue([]);
      await action(post({ intent: "saveColumns" }));
      expect(mocks.saveWorksheetColumns).toHaveBeenCalledWith(context.db, []);
    });

    it("is refused without a plan that includes replenishment", async () => {
      mocks.entitlements.mockResolvedValue(resolveEntitlements([]));
      const response = await thrown(() => action(post({ intent: "saveColumns", column: "sku" })));
      expect(response.status).toBe(403);
      expect(mocks.saveWorksheetColumns).not.toHaveBeenCalled();
    });
  });

  describe("setLevels", () => {
    const GIDS = ["gid://shopify/ProductVariant/1", "gid://shopify/ProductVariant/2"];

    it("applies the chosen levels to the rows the filter and search show, in the worksheet's scope", async () => {
      mocks.listViewVariantGids.mockResolvedValue(GIDS);
      const outcome = { updated: 1, created: 1, cleared: 0, skipped: 0, missed: 0, batchId: "b1" };
      mocks.applyRuleChanges.mockResolvedValue(outcome);
      await expect(
        action(
          post({
            intent: "setLevels",
            show: "LOW_STOCK",
            q: "shoe",
            expectedCount: "2",
            minimumQuantityMode: "set",
            minimumQuantity: "4",
            leadTimeDaysMode: "clear",
            safetyStockQuantityMode: "keep",
            safetyStockQuantity: "999",
          }),
        ),
      ).resolves.toEqual({ intent: "setLevels", ok: true, variants: 2, outcome });
      expect(mocks.listViewVariantGids).toHaveBeenCalledWith(
        context.db,
        "ws_1",
        expect.objectContaining({ show: "LOW_STOCK", query: "shoe" }),
      );
      expect(mocks.applyRuleChanges).toHaveBeenCalledWith(context.db, {
        variantGids: GIDS,
        scopeKey: "SHOP",
        changes: { minimumQuantity: 4, leadTimeDays: null },
        byUserId: "staff-1",
      });
    });

    it("changes nothing when the filter is unknown or missing, never falling back to every row", async () => {
      mocks.listViewVariantGids.mockResolvedValue(GIDS);
      for (const show of [undefined, "", "EVERYTHING"]) {
        const fields: Record<string, string> = {
          intent: "setLevels",
          expectedCount: "2",
          minimumQuantityMode: "clear",
        };
        if (show !== undefined) fields.show = show;
        await expect(action(post(fields))).resolves.toEqual({
          intent: "setLevels",
          ok: false,
          errors: {},
          message: "The rows this would change are not the ones the dialog showed. Reload the page and try again.",
        });
      }
      expect(mocks.listViewVariantGids).not.toHaveBeenCalled();
      expect(mocks.applyRuleChanges).not.toHaveBeenCalled();
    });

    it("changes nothing when the rows no longer match the count the dialog showed", async () => {
      mocks.listViewVariantGids.mockResolvedValue(GIDS);
      for (const expectedCount of [undefined, "1", "3"]) {
        const fields: Record<string, string> = {
          intent: "setLevels",
          show: "ALL",
          minimumQuantityMode: "clear",
        };
        if (expectedCount !== undefined) fields.expectedCount = expectedCount;
        await expect(action(post(fields))).resolves.toMatchObject({
          intent: "setLevels",
          ok: false,
          message: expect.stringContaining("Reload the page"),
        });
      }
      expect(mocks.applyRuleChanges).not.toHaveBeenCalled();
    });

    it("says nothing was saved when the save runs out of time or loses a conflict", async () => {
      mocks.listViewVariantGids.mockResolvedValue(GIDS);
      for (const code of ["P2028", "P2034"]) {
        mocks.applyRuleChanges.mockRejectedValueOnce(
          new Prisma.PrismaClientKnownRequestError("transaction gave up", { code, clientVersion: "test" }),
        );
        await expect(
          action(post({ intent: "setLevels", show: "ALL", expectedCount: "2", minimumQuantityMode: "clear" })),
        ).resolves.toEqual({
          intent: "setLevels",
          ok: false,
          errors: {},
          message: "Levels were not saved. Try again.",
        });
      }
    });

    it("saves nothing when a level is out of range or nothing is chosen", async () => {
      await expect(
        action(post({ intent: "setLevels", leadTimeDaysMode: "set", leadTimeDays: "400" })),
      ).resolves.toMatchObject({ intent: "setLevels", ok: false, errors: { leadTimeDays: expect.any(String) } });
      await expect(action(post({ intent: "setLevels" }))).resolves.toMatchObject({
        intent: "setLevels",
        ok: false,
        errors: { form: "Choose at least one level to set or clear." },
      });
      expect(mocks.listViewVariantGids).not.toHaveBeenCalled();
      expect(mocks.applyRuleChanges).not.toHaveBeenCalled();
    });

    it("is refused without a plan that includes replenishment", async () => {
      mocks.entitlements.mockResolvedValue(resolveEntitlements([]));
      const response = await thrown(() =>
        action(post({ intent: "setLevels", minimumQuantityMode: "clear" })),
      );
      expect(response.status).toBe(403);
      expect(mocks.applyRuleChanges).not.toHaveBeenCalled();
    });
  });

  describe("setQuantity", () => {
    it("saves a whole number and returns what the row now orders", async () => {
      mocks.setFinalQuantity.mockResolvedValue({ finalQuantity: 12, orderQuantity: 12 });
      await expect(
        action(post({ intent: "setQuantity", lineId: "l1", quantity: " 12 " })),
      ).resolves.toEqual({
        intent: "setQuantity",
        lineId: "l1",
        ok: true,
        finalQuantity: 12,
        orderQuantity: 12,
      });
      expect(mocks.setFinalQuantity).toHaveBeenCalledWith(context.db, {
        worksheetId: "ws_1",
        lineId: "l1",
        quantity: 12,
      });
    });

    it("treats an empty quantity as a return to the suggestion", async () => {
      mocks.setFinalQuantity.mockResolvedValue({ finalQuantity: null, orderQuantity: 17 });
      await action(post({ intent: "setQuantity", lineId: "l1", quantity: "" }));
      expect(mocks.setFinalQuantity).toHaveBeenCalledWith(
        context.db,
        expect.objectContaining({ quantity: null }),
      );
    });

    it.each(["-1", "1.5", "1e3", "12 units", "0x10", "123456789"])(
      "does not store %s",
      async (quantity) => {
        await expect(
          action(post({ intent: "setQuantity", lineId: "l1", quantity })),
        ).resolves.toEqual({
          intent: "setQuantity",
          lineId: "l1",
          ok: false,
          message: "Enter a whole number from 0 to 10,000,000.",
        });
        expect(mocks.setFinalQuantity).not.toHaveBeenCalled();
      },
    );

    it("reports a row that is already on a purchase order", async () => {
      mocks.setFinalQuantity.mockRejectedValue(
        new WorksheetEditError("already_ordered", "This row is already on a purchase order."),
      );
      await expect(
        action(post({ intent: "setQuantity", lineId: "l1", quantity: "3" })),
      ).resolves.toMatchObject({ ok: false, message: "This row is already on a purchase order." });
    });
  });

  describe("preview", () => {
    it("returns field errors without reading sales when the period is not valid", async () => {
      const result = await action(
        post({ intent: "preview", lineId: "l1", method: "LAST_X_DAYS", sampleDays: "0", suggestDays: "30" }),
      );
      expect(result).toMatchObject({ intent: "preview", ok: false, errors: { sampleDays: expect.any(String) } });
      expect(mocks.previewLineSuggestion).not.toHaveBeenCalled();
    });

    it("explains a row that has gone", async () => {
      mocks.getWorksheetLine.mockResolvedValue(null);
      const result = await action(
        post({ intent: "preview", lineId: "gone", method: "FILL_SHELVES" }),
      );
      expect(result).toMatchObject({
        ok: false,
        message: "That row is no longer on this worksheet.",
      });
    });

    it("does not recalculate a worksheet whose settings cannot be read", async () => {
      mocks.getWorksheet.mockResolvedValue({ ...WORKSHEET, settings: null });
      const result = await action(post({ intent: "preview", lineId: "l1", method: "FILL_SHELVES" }));
      expect(result).toMatchObject({ ok: false, errors: {} });
      expect(mocks.previewLineSuggestion).not.toHaveBeenCalled();
    });

    it("calculates against the worksheet's own date and settings", async () => {
      const line = { id: "l1" } as WorksheetLine;
      const suggestion = { suggestedQuantity: 9 };
      mocks.getWorksheetLine.mockResolvedValue(line);
      mocks.previewLineSuggestion.mockResolvedValue(suggestion);

      const result = await action(
        post({ intent: "preview", lineId: "l1", method: "TARGET_STOCK_LEVEL", targetQuantity: "40" }),
      );
      expect(result).toEqual({ intent: "preview", lineId: "l1", ok: true, suggestion });
      expect(mocks.previewLineSuggestion).toHaveBeenCalledWith(context.db, {
        worksheet: {
          asOfLocalDate: "2026-11-10",
          timeZone: "America/New_York",
          settings: WORKSHEET.settings,
          currencyCode: "USD",
        },
        line,
        params: { method: "TARGET_STOCK_LEVEL", targetQuantity: 40 },
        installedAt: new Date("2026-08-01T00:00:00Z"),
      });
    });
  });

  describe("createOrders", () => {
    /** Pending rows per supplier, `rows[i]` rows for supplier i + 1. */
    const selection = (rows: number[], withoutSupplier = 0) => ({
      bySupplier: new Map(
        rows.map((count, index) => [
          `sup_${index + 1}`,
          Array.from({ length: count }, (_, row) => ({ id: `line_${index}_${row}` })),
        ]),
      ),
      withoutSupplier,
    });

    it("creates orders for the chosen suppliers at the chosen location", async () => {
      const pending = selection([3, 2]);
      mocks.loadPendingSelection.mockResolvedValue(pending);
      mocks.createDraftOrders.mockResolvedValue([{ purchaseOrderNumber: "PO-1001" }]);

      const result = await action(
        post({ intent: "createOrders", supplierId: ["sup_1", "sup_2"], locationGid: "gid://shopify/Location/1" }),
      );
      expect(result).toEqual({
        intent: "createOrders",
        ok: true,
        orders: [{ purchaseOrderNumber: "PO-1001" }],
      });
      expect(mocks.loadPendingSelection).toHaveBeenCalledWith(context.db, "ws_1", {
        kind: "suppliers",
        supplierIds: ["sup_1", "sup_2"],
      });
      expect(mocks.createDraftOrders).toHaveBeenCalledWith(context.db, mocks.draftOrderPort.mock.results[0].value, {
        worksheet: { id: "ws_1", scopeKey: "SHOP" },
        selection: pending,
        locationGid: "gid://shopify/Location/1",
      });
      expect(mocks.draftOrderPort).toHaveBeenCalledWith(
        context.db,
        expect.objectContaining({ actor: { type: "STAFF", id: "staff-1" }, today: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/) }),
      );
    });

    it("orders only the ticked rows when rows are ticked", async () => {
      mocks.loadPendingSelection.mockResolvedValue(selection([1, 1]));
      mocks.createDraftOrders.mockResolvedValue([]);
      await action(
        post({
          intent: "createOrders",
          orderLineId: ["line_a", "line_b"],
          supplierId: "sup_9",
          locationGid: "gid://shopify/Location/1",
        }),
      );
      expect(mocks.loadPendingSelection).toHaveBeenCalledWith(context.db, "ws_1", {
        kind: "lines",
        lineIds: ["line_a", "line_b"],
      });
      expect(mocks.checkPurchaseOrderAllowance).toHaveBeenCalledWith(context.db, ACTIVE, 2, expect.any(Date));
    });

    it("creates nothing when a ticked row has no supplier", async () => {
      mocks.loadPendingSelection.mockResolvedValue(selection([1], 2));
      await expect(
        action(post({ intent: "createOrders", orderLineId: ["line_a", "line_b", "line_c"] })),
      ).resolves.toEqual({
        intent: "createOrders",
        ok: false,
        message:
          "2 ticked rows have no supplier. If a row's details list several suppliers, choose one there. Otherwise add the variant to a supplier and run the forecast again, or untick them to order the rest.",
      });
      expect(mocks.checkPurchaseOrderAllowance).not.toHaveBeenCalled();
      expect(mocks.createDraftOrders).not.toHaveBeenCalled();
    });

    it("counts every order the request would create against the plan allowance", async () => {
      // 2,500 rows for one supplier need three orders at 1,000 lines each.
      mocks.loadPendingSelection.mockResolvedValue(selection([2500, 1]));
      mocks.createDraftOrders.mockResolvedValue([]);
      await action(post({ intent: "createOrders", supplierId: ["sup_1", "sup_2"], locationGid: "gid://shopify/Location/1" }));
      expect(mocks.checkPurchaseOrderAllowance).toHaveBeenCalledWith(
        context.db,
        ACTIVE,
        4,
        expect.any(Date),
      );
    });

    it("skips the allowance check when nothing is left to order", async () => {
      mocks.loadPendingSelection.mockResolvedValue(selection([]));
      mocks.createDraftOrders.mockResolvedValue([]);
      await expect(
        action(post({ intent: "createOrders", orderLineId: "line_on_po" })),
      ).resolves.toEqual({ intent: "createOrders", ok: true, orders: [] });
      expect(mocks.checkPurchaseOrderAllowance).not.toHaveBeenCalled();
    });

    it("creates nothing when the allowance would be passed", async () => {
      mocks.loadPendingSelection.mockResolvedValue(selection([1]));
      mocks.checkPurchaseOrderAllowance.mockResolvedValue({ allowed: false, message: "None are left." });
      await expect(
        action(post({ intent: "createOrders", supplierId: "sup_1" })),
      ).resolves.toEqual({ intent: "createOrders", ok: false, message: "None are left." });
      expect(mocks.createDraftOrders).not.toHaveBeenCalled();
    });

    it.each([
      new WorksheetError("location_not_found", "Choose the location the stock will be delivered to."),
      new PurchasingError("invalid_state", "This supplier is archived. Restore it before creating purchase orders."),
    ])("reports a problem the merchant can fix: $message", async (error) => {
      mocks.loadPendingSelection.mockResolvedValue(selection([1]));
      mocks.createDraftOrders.mockRejectedValue(error);
      await expect(
        action(post({ intent: "createOrders", supplierId: "sup_1" })),
      ).resolves.toEqual({ intent: "createOrders", ok: false, message: error.message });
    });

    it("reports too many ticked rows without creating anything", async () => {
      mocks.loadPendingSelection.mockRejectedValue(
        new WorksheetError("invalid_settings", "Tick up to 500 rows at a time."),
      );
      await expect(
        action(post({ intent: "createOrders", orderLineId: "line_a" })),
      ).resolves.toEqual({ intent: "createOrders", ok: false, message: "Tick up to 500 rows at a time." });
      expect(mocks.createDraftOrders).not.toHaveBeenCalled();
    });

    it("lets an unexpected failure reach the error boundary", async () => {
      mocks.loadPendingSelection.mockResolvedValue(selection([1]));
      mocks.createDraftOrders.mockRejectedValue(new Error("database unavailable"));
      await expect(action(post({ intent: "createOrders", supplierId: "sup_1" }))).rejects.toThrow(
        "database unavailable",
      );
    });
  });
});

describe("worksheet CSV export", () => {
  it("still downloads for a shop whose plan has ended, since it only reads the shop's records", async () => {
    mocks.entitlements.mockResolvedValue(resolveEntitlements([]));
    mocks.streamWorksheetLines.mockImplementation(async function* () {
      yield [];
    });
    const response = await exportLoader(get("/export"));
    expect(response.status).toBe(200);
    expect(mocks.streamWorksheetLines).toHaveBeenCalledWith(context.db, "ws_1", expect.anything());
  });

  it("answers 404 for a worksheet the shop does not have", async () => {
    mocks.getWorksheet.mockResolvedValue(null);
    const response = await exportLoader(get("/export"));
    expect(response.status).toBe(404);
    expect(mocks.streamWorksheetLines).not.toHaveBeenCalled();
  });

  it("downloads the rows of the view being looked at as a private file", async () => {
    mocks.streamWorksheetLines.mockImplementation(async function* () {
      yield [];
    });
    const response = await exportLoader(get("/export?show=TO_ORDER&q=merlot&sort=order&dir=desc&page=3"));

    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("text/csv; charset=utf-8");
    expect(response.headers.get("Content-Disposition")).toBe(
      'attachment; filename="replenishment-2026-11-10.csv"',
    );
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect((await response.text()).startsWith("Product,Variant,SKU,")).toBe(true);
    expect(mocks.streamWorksheetLines).toHaveBeenCalledWith(
      context.db,
      "ws_1",
      expect.objectContaining({
        show: "TO_ORDER",
        query: "merlot",
        sort: { key: "order", direction: "desc" },
      }),
    );
  });
});
