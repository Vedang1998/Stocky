/**
 * Replenishment for a shop whose plan has ended: the Replenishment page and
 * level history still open, so the merchant can see what is theirs, while
 * generating or deleting a worksheet is refused on the server before anything
 * is read or changed.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { resolveEntitlements } from "../../billing/entitlements";
import { INITIAL_DEFAULTS } from "./settings.server";

const mocks = vi.hoisted(() => ({
  entitlements: vi.fn(),
  getReplenishmentDefaults: vi.fn(),
  loadSetupOptions: vi.fn(),
  listSuppliers: vi.fn(),
  listWorksheets: vi.fn(),
  getWorksheet: vi.fn(),
  deleteWorksheet: vi.fn(),
  generateWorksheet: vi.fn(),
  listLevelSaves: vi.fn(),
  getLevelSave: vi.fn(),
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

vi.mock("../../tenant/require-admin-tenant.server", () => ({
  requireAdminTenant: vi.fn(async () => context),
}));
vi.mock("../../billing/entitlements.server", async (original) => ({
  ...(await original<typeof import("../../billing/entitlements.server")>()),
  getShopEntitlements: mocks.entitlements,
}));
vi.mock("../../sync/sync-status.server", () => ({
  readOrderHistoryStatus: vi.fn(async () => "ready"),
}));
vi.mock("../../tenant/bootstrap.server", () => ({
  readShopReportingProfile: vi.fn(async () => ({
    ianaTimezone: "America/New_York",
    currencyCode: "USD",
    installedAt: new Date("2026-08-01T00:00:00Z"),
  })),
}));
vi.mock("./settings.server", async (original) => ({
  ...(await original<typeof import("./settings.server")>()),
  getReplenishmentDefaults: mocks.getReplenishmentDefaults,
}));
vi.mock("./worksheet/options.server", () => ({ loadSetupOptions: mocks.loadSetupOptions }));
vi.mock("./worksheet/purchasing.server", () => ({
  purchasingSources: { listSuppliers: mocks.listSuppliers },
}));
vi.mock("./worksheet/store.server", async (original) => ({
  ...(await original<typeof import("./worksheet/store.server")>()),
  listWorksheets: mocks.listWorksheets,
  getWorksheet: mocks.getWorksheet,
  deleteWorksheet: mocks.deleteWorksheet,
}));
vi.mock("./worksheet/generate.server", async (original) => ({
  ...(await original<typeof import("./worksheet/generate.server")>()),
  generateWorksheet: mocks.generateWorksheet,
}));
vi.mock("./level-history.server", async (original) => ({
  ...(await original<typeof import("./level-history.server")>()),
  listLevelSaves: mocks.listLevelSaves,
  getLevelSave: mocks.getLevelSave,
}));

import {
  action as replenishmentAction,
  loader as replenishmentLoader,
} from "../../routes/app.replenishment";
import { loader as levelHistoryLoader } from "../../routes/app.replenishment_.level-history";

const NO_PLAN = resolveEntitlements([]);

function get(path: string): LoaderFunctionArgs {
  return {
    request: new Request(`https://app.example${path}`),
    params: {},
    context: {},
  } as unknown as LoaderFunctionArgs;
}

function post(path: string, fields: Record<string, string>): ActionFunctionArgs {
  const body = new FormData();
  for (const [name, value] of Object.entries(fields)) body.set(name, value);
  return {
    request: new Request(`https://app.example${path}`, { method: "POST", body }),
    params: {},
    context: {},
  } as unknown as ActionFunctionArgs;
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
  mocks.entitlements.mockResolvedValue(NO_PLAN);
  mocks.getReplenishmentDefaults.mockResolvedValue({ ...INITIAL_DEFAULTS, updatedAt: null });
  mocks.loadSetupOptions.mockResolvedValue({ locations: [], vendors: [], productTypes: [] });
  mocks.listSuppliers.mockResolvedValue([]);
  mocks.listWorksheets.mockResolvedValue([
    {
      id: "ws_1",
      method: "LAST_X_DAYS",
      scopeKey: "SHOP",
      scopeName: null,
      settings: null,
      timeZone: "America/New_York",
      lineCount: 2,
      generatedAt: new Date("2026-11-10T15:00:00Z"),
    },
  ]);
  mocks.listLevelSaves.mockResolvedValue([]);
});

describe("Replenishment page without an active plan", () => {
  it("lists the shop's worksheets with changes locked", async () => {
    const data = await replenishmentLoader(get("/app/replenishment"));
    expect(data).toMatchObject({ locked: true, overLimit: null });
    expect(data.worksheets.map((worksheet) => worksheet.id)).toEqual(["ws_1"]);
  });

  it("refuses to generate a worksheet", async () => {
    const response = await thrown(() =>
      replenishmentAction(post("/app/replenishment", { method: "LAST_X_DAYS" })),
    );
    expect(response.status).toBe(403);
    expect(mocks.generateWorksheet).not.toHaveBeenCalled();
  });

  it("refuses to delete a worksheet", async () => {
    const response = await thrown(() =>
      replenishmentAction(post("/app/replenishment", { intent: "delete", worksheetId: "ws_1" })),
    );
    expect(response.status).toBe(403);
    expect(mocks.deleteWorksheet).not.toHaveBeenCalled();
  });
});

describe("level history without an active plan", () => {
  it("lists earlier level saves", async () => {
    const data = await levelHistoryLoader(get("/app/replenishment/level-history"));
    expect(data).toMatchObject({ kind: "list", saves: [] });
    expect(mocks.listLevelSaves).toHaveBeenCalledWith(context.db);
  });
});
