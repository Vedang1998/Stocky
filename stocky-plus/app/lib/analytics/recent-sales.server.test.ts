import { describe, expect, it, vi } from "vitest";
import type { TenantDb } from "../../tenant/tenant-db.server";
import { emptyNetUnitsDiagnostics } from "./net-units";
import { loadRecentVariantSales } from "./recent-sales.server";

const { loadSalesHistory, requireOrdersWithin } = vi.hoisted(() => ({
  loadSalesHistory: vi.fn(),
  requireOrdersWithin: vi.fn(),
}));
vi.mock("./sales-history.server", () => ({
  loadSalesHistory,
  requireOrdersWithin,
}));

const read = (variants: number) =>
  loadRecentVariantSales({} as TenantDb, {
    variantGids: Array.from(
      { length: variants },
      (_, index) => `gid://shopify/ProductVariant/${index}`,
    ),
    timeZone: "America/New_York",
    installedAt: null,
    now: new Date("2026-12-22T17:00:00Z"),
  });

describe("loadRecentVariantSales (R322-9)", () => {
  it("counts the orders it leaves out and those still syncing", async () => {
    loadSalesHistory.mockResolvedValue({
      daily: [],
      coverage: {
        historyStartLocalDate: "2026-01-01",
        latestOrderChangeAt: null,
      },
      diagnostics: {
        ...emptyNetUnitsDiagnostics(),
        ordersExcludedSignInconsistent: 2,
        ordersWithoutLedger: 10,
        salesWithoutLine: 20,
        salesWithoutAgreement: 40,
      },
    });
    expect((await read(1_000)).leftOut).toEqual({
      inconsistentOrders: 2,
      stillSyncing: 70,
    });
  });

  it("refuses more than 1,000 variants before reading anything", async () => {
    vi.clearAllMocks();
    await expect(read(1_001)).rejects.toThrow(RangeError);
    expect(requireOrdersWithin).not.toHaveBeenCalled();
    expect(loadSalesHistory).not.toHaveBeenCalled();
  });
});
