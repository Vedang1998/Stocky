/**
 * Every Replenishment loader checks the plan before it reads anything: an
 * active plan without Replenishment is refused (R295-1). No plan in the
 * catalog leaves it out today, so these tests are what notices a loader that
 * loses its check.
 */
import { describe, expect, it, vi } from "vitest";
import type { LoaderFunctionArgs } from "react-router";
import { SELF_SERVE_PLANS } from "../billing/plans";
import type { ShopEntitlements } from "../billing/entitlements";

const mocks = vi.hoisted(() => ({ entitlements: vi.fn() }));

vi.mock("../tenant/require-admin-tenant.server", () => ({
  // Nothing to read from: a loader that gets past the check fails differently.
  requireAdminTenant: vi.fn(async () => ({ admin: {}, tenant: {}, db: {} })),
}));
vi.mock("../billing/entitlements.server", async (original) => ({
  ...(await original<typeof import("../billing/entitlements.server")>()),
  getShopEntitlements: mocks.entitlements,
}));

import { loader as replenishment } from "../routes/app.replenishment";
import { loader as worksheet } from "../routes/app.replenishment_.$worksheetId";
import { loader as worksheetExport } from "../routes/app.replenishment_.$worksheetId_.export";
import { loader as liveForecast } from "../routes/app.replenishment_.live.$forecastId";
import { loader as live } from "../routes/app.replenishment_.live._index";
import { loader as levelHistory } from "../routes/app.replenishment_.level-history";
import { loader as levels } from "../routes/app.replenishment_.levels";
import { loader as settings } from "../routes/app.replenishment_.settings";
import { loader as smartForecast } from "../routes/app.replenishment_.smart-forecast";

describe("Replenishment loaders for a plan without Replenishment", () => {
  it.each<[string, (args: LoaderFunctionArgs) => unknown]>([
    ["the Replenishment page", replenishment],
    ["the live table", live],
    ["a forecast in the live table", liveForecast],
    ["a worksheet", worksheet],
    ["the worksheet export", worksheetExport],
    ["level history", levelHistory],
    ["a variant's levels", levels],
    ["settings", settings],
    ["the Smart Forecast panel", smartForecast],
  ])("refuses %s", async (_name, loader) => {
    const plan = SELF_SERVE_PLANS[0]!;
    mocks.entitlements.mockResolvedValue({
      state: "active",
      plan: { ...plan, capabilities: plan.capabilities.filter((key) => key !== "core.replenishment") },
    } as unknown as ShopEntitlements);

    const refused = await Promise.resolve(
      loader({
        request: new Request("https://app.example/app/replenishment"),
        params: { worksheetId: "ws_1" },
        context: {},
      } as unknown as LoaderFunctionArgs),
    ).then(
      () => "loaded",
      (error: unknown) => error,
    );

    expect(refused).toBeInstanceOf(Response);
    expect((refused as Response).status).toBe(403);
  });
});
