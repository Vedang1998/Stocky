/**
 * Which steps a shop without an active plan may still take (owner decision
 * 2026-12-11, decision 5), and exactly where the code lets one through
 * (R222-2): a new place that skips the plan check fails here until someone
 * decides it on purpose.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ADJUSTMENT_FINISH_STEPS,
  PURCHASE_ORDER_FINISH_STEPS,
  STOCKTAKE_FINISH_STEPS,
  TRANSFER_FINISH_STEPS,
  adjustmentPlanStep,
  purchaseOrderPlanStep,
  receiptPlanStep,
  stocktakePlanStep,
  transferPlanStep,
} from "./plan-steps";

describe("steps a lapsed plan may still take", () => {
  it("on a transfer: counting it in, posting the receipt, closing it short and cancelling, and nothing else", () => {
    expect([...TRANSFER_FINISH_STEPS].sort()).toEqual([
      "cancel",
      "close",
      "countIn",
      "countInAll",
      "postReceipt",
      "receiveAll",
      "reject",
      "scan",
    ]);
  });

  it("on a count: every step of a count already started, and nothing else", () => {
    expect([...STOCKTAKE_FINISH_STEPS].sort()).toEqual([
      "addItems",
      "cancel",
      "clearZeroFill",
      "complete",
      "count",
      "keepCount",
      "recount",
      "resolveMovement",
      "scan",
      "zeroFill",
    ]);
  });

  it("on the adjustments page: finishing an adjustment that stopped partway, and nothing else", () => {
    expect([...ADJUSTMENT_FINISH_STEPS]).toEqual(["resume"]);
    expect(adjustmentPlanStep("submit")).toBe("start");
    expect(adjustmentPlanStep("reverse")).toBe("start");
  });

  it("on a purchase order: finishing a receipt, approving, closing it short and cancelling, and nothing else", () => {
    expect([...PURCHASE_ORDER_FINISH_STEPS].sort()).toEqual([
      "approve",
      "cancel",
      "close",
      "resumeReceipt",
    ]);
  });

  it.each([
    ["saveDetails"],
    ["addLine"],
    ["importLines"],
    ["saveLine"],
    ["removeLine"],
    ["cancelUnits"],
    ["saveCharges"],
    ["markSent"],
    ["markOrdered"],
    ["archive"],
    ["unarchive"],
    ["delete"],
    ["duplicate"],
    ["reverseReceipt"],
  ])("needs a plan for %s on a purchase order", (intent) => {
    expect(purchaseOrderPlanStep(intent)).toBe("start");
  });

  it.each([
    ["addItem"],
    ["addItems"],
    ["setQuantity"],
    ["pick"],
    ["remove"],
    ["ship"],
    ["shipsInParts"],
    ["shipNext"],
    ["create"],
  ])("needs a plan for %s on a transfer", (intent) => {
    expect(transferPlanStep(intent)).toBe("start");
  });

  it("needs a plan for starting a count", () => {
    expect(stocktakePlanStep("create")).toBe("start");
  });

  it.each([
    ["no step", null],
    ["an empty step", ""],
    ["a step in other capitals", "Close"],
    ["a step with a space", "close "],
    ["a file where the step should be", new File(["close"], "close")],
    ["a list", ["close"]],
    ["a name every object has", "constructor"],
  ])("needs a plan for %s", (_label, intent) => {
    expect(transferPlanStep(intent)).toBe("start");
    expect(stocktakePlanStep(intent)).toBe("start");
    expect(adjustmentPlanStep(intent)).toBe("start");
    expect(purchaseOrderPlanStep(intent)).toBe("start");
  });

  it("receives what the order still expects as finishing, and extra units as new work (R237-1)", () => {
    expect(receiptPlanStep(false)).toBe("finish");
    expect(receiptPlanStep(true)).toBe("start");
  });

  it("lets each listed step through as a finishing step", () => {
    for (const intent of TRANSFER_FINISH_STEPS) {
      expect(transferPlanStep(intent), intent).toBe("finish");
    }
    for (const intent of STOCKTAKE_FINISH_STEPS) {
      expect(stocktakePlanStep(intent), intent).toBe("finish");
    }
    for (const intent of ADJUSTMENT_FINISH_STEPS) {
      expect(adjustmentPlanStep(intent), intent).toBe("finish");
    }
    for (const intent of PURCHASE_ORDER_FINISH_STEPS) {
      expect(purchaseOrderPlanStep(intent), intent).toBe("finish");
    }
  });
});

describe("where the plan check is skipped for a finishing step (R222-2)", () => {
  const appDir = join(__dirname, "..", "..");
  const sources = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) {
        return name === "node_modules" || name === "types" ? [] : sources(path);
      }
      return /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) ? [path] : [];
    });
  const files = sources(appDir).map((path) => ({
    file: relative(appDir, path).replaceAll("\\", "/"),
    source: readFileSync(path, "utf8"),
  }));
  const callsOf = (pattern: RegExp): Record<string, number> =>
    Object.fromEntries(
      files
        .map(({ file, source }) => [file, source.match(pattern)?.length ?? 0])
        .filter(([, count]) => count !== 0),
    );

  it("reads the app's source", () => {
    expect(files.length).toBeGreaterThan(300);
  });

  it("names the finishing step outright only at POS, in the one call that counts and the one that receives, each of which works on a count already started or a transfer in transit", () => {
    expect(callsOf(/\brequire(?:Pos)?PlanFor\(\s*["'`]finish["'`]/g)).toEqual({
      "lib/pos/stocktake-api.server.ts": 1,
      "lib/pos/transfer-receiving-api.server.ts": 1,
    });
  });

  it("works the step out from the form only on the transfer page, the count page, the adjustments page and the purchase order page, each from its own list", () => {
    expect(callsOf(/\badjustmentPlanStep\(/g)).toEqual({
      "routes/app.adjustments.tsx": 1,
    });
    // The purchase order page's action, shared by its two layouts.
    expect(callsOf(/\bpurchaseOrderPlanStep\(/g)).toEqual({
      "services/purchasing/purchase-order-page.server.ts": 1,
    });
    // Receiving a delivery: finishing, unless it accepts extra units (R237-1).
    expect(callsOf(/\breceiptPlanStep\(/g)).toEqual({
      "lib/pos/receiving-api.server.ts": 1,
      "routes/app.purchase-orders_.$id_.receive.tsx": 1,
    });
    expect(callsOf(/\btransferPlanStep\(/g)).toEqual({
      "routes/app.transfers_.$id.tsx": 1,
    });
    expect(callsOf(/\bstocktakePlanStep\(/g)).toEqual({
      "routes/app.stocktakes_.$id.tsx": 1,
    });
  });

  it("passes the plan rule a step it did not name in the source nowhere else", () => {
    // Every call of the two gates, by its first argument as written.
    const firstArguments = files.flatMap(({ file, source }) =>
      [
        ...source.matchAll(
          /(?<!function )\brequire(?:Pos)?PlanFor\(\s*([^,)\s]+)/g,
        ),
      ].map((call) => `${file}: ${call[1]}`),
    );

    expect(firstArguments.sort()).toEqual([
      "lib/pos/pos-plan.server.ts: step",
      "lib/pos/receiving-api.server.ts: step",
      'lib/pos/stocktake-api.server.ts: "finish"',
      'lib/pos/transfer-receiving-api.server.ts: "finish"',
      'routes/api.pos.scan.ts: "start"',
      'routes/api.pos.stock.ts: "start"',
      "routes/app.adjustments.tsx: step",
      "routes/app.purchase-orders_.$id_.receive.tsx: step",
      "routes/app.stocktakes_.$id.tsx: step",
      "routes/app.transfers_.$id.tsx: step",
      "services/purchasing/purchase-order-page.server.ts: step",
    ]);
  });
});
