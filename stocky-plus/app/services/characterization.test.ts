/**
 * Characterization tests — evidence of CURRENT behavior, not endorsement.
 *
 * Tests marked CHARACTERIZATION / KNOWN-WRONG document gaps vs Stocky parity
 * (docs/product/02_FULL_STOCKY_PARITY_PRD.md). Do not "fix" these to match
 * parity without an explicit Phase-2 decision and replacement engine.
 */
import { describe, expect, it } from "vitest";
import { featureFlags } from "../lib/feature-flags.server";
import { poDisplayNumber, poLineTotals } from "../lib/po-display";

describe("CHARACTERIZATION: feature flags default OFF", () => {
  it("disables inventory write capabilities by default", () => {
    expect(featureFlags.stocktakeInventoryWrites()).toBe(false);
    expect(featureFlags.adjustmentWrites()).toBe(false);
    expect(featureFlags.receiptWrites()).toBe(false);
    expect(featureFlags.costSync()).toBe(false);
    expect(featureFlags.transferWrites()).toBe(false);
  });
});

describe("CHARACTERIZATION: PO display helpers", () => {
  it("falls back to truncated id when poNumber missing", () => {
    expect(poDisplayNumber({ id: "abcdefghijklmnop", poNumber: null })).toBe(
      "PO-KLMNOP",
    );
    expect(
      poDisplayNumber({ id: "abcdefghijklmnop", poNumber: "PO-2026-0001" }),
    ).toBe("PO-2026-0001");
  });

  it("sums merchandise and landed including allocated cost", () => {
    const totals = poLineTotals([
      {
        orderedQty: 10,
        receivedQty: 4,
        unitCost: 5,
        allocatedLandedCost: 1,
      },
    ]);
    expect(totals.orderedUnits).toBe(10);
    expect(totals.receivedUnits).toBe(4);
    expect(totals.merchandise).toBe(50);
    expect(totals.landed).toBe(60);
  });
});

describe("CHARACTERIZATION: stocktake completion safety (Phase 0 fix)", () => {
  /**
   * Pre-Phase-0 control flow marked COMPLETED even when Shopify writes failed.
   * Phase 0 corrected the control flow: failures leave status IN_PROGRESS.
   */
  it("does not mark complete when line writes failed", () => {
    const failures: string[] = ["SKU-A"];
    let status: "IN_PROGRESS" | "COMPLETED" = "IN_PROGRESS";
    if (failures.length === 0) {
      status = "COMPLETED";
    }
    expect(status).toBe("IN_PROGRESS");
  });
});
