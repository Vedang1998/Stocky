/**
 * applyRuleChanges against a stubbed transaction: what happens when another
 * save changes the same rules between this save's read and its writes. The
 * database tests cover the ordinary paths; these cover the races, which a
 * single connection cannot produce on demand.
 */
import { describe, expect, it, vi } from "vitest";
import type { TenantDb } from "../../tenant/tenant-db.server";
import { describeLevelsOutcome } from "../../components/replenishment/LevelsBulkModal";
import { applyRuleChanges } from "./rules.server";

const A = "gid://shopify/ProductVariant/1";
const B = "gid://shopify/ProductVariant/2";

type Counts = {
  /** Variants that already have a rule when the save reads. */
  ruled?: string[];
  /** Variants still in the synced catalog. */
  live?: string[];
  deleted?: number;
  updated?: number[];
  created?: number;
  /**
   * What each read of the rules returns, in order, before the read's own
   * variant filter; replaces `ruled` when given.
   */
  reads?: Array<Array<Record<string, unknown> & { variantGid: string }>>;
};

type UpdateArgs = {
  where: Record<string, unknown>;
  data: Record<string, unknown>;
};

/** The save's first write only locks the chunk's rules; it changes no level. */
function isLock(args: UpdateArgs): boolean {
  return Object.keys(args.data).join() === "updatedAt";
}

function stub(counts: Counts) {
  const updates = [...(counts.updated ?? [])];
  const reads = [...(counts.reads ?? [])];
  const tx = {
    $queryRaw: vi.fn(async () => []),
    shopifyLocationFact: { findFirst: vi.fn(async () => ({ id: "loc" })) },
    shopifyVariantFact: {
      findMany: vi.fn(async () =>
        (counts.live ?? []).map((shopifyGid) => ({ shopifyGid })),
      ),
    },
    replenishmentVariantRule: {
      findMany: vi.fn(async (args: { where: { variantGid: { in: string[] } } }) => {
        const rows = counts.reads
          ? (reads.shift() ?? [])
          : (counts.ruled ?? []).map((variantGid) => ({ variantGid }));
        return rows.filter((row) => args.where.variantGid.in.includes(row.variantGid));
      }),
      deleteMany: vi.fn(async () => ({ count: counts.deleted ?? 0 })),
      updateMany: vi.fn(async (args: UpdateArgs) => ({
        count: isLock(args) ? 0 : args.where ? (updates.shift() ?? 0) : 0,
      })),
      createMany: vi.fn(async () => ({ count: counts.created ?? 0 })),
    },
    replenishmentLevelChange: {
      createMany: vi.fn(async (args: { data: Array<Record<string, unknown>> }) => ({
        count: args.data.length,
      })),
    },
  };
  const db = {
    $transaction: vi.fn(async (run: (client: typeof tx) => Promise<unknown>) =>
      run(tx),
    ),
  } as unknown as TenantDb;
  const firstUpdate = (): UpdateArgs => {
    const args = tx.replenishmentVariantRule.updateMany.mock.calls
      .map(([call]) => call)
      .find((call) => !isLock(call));
    if (!args) throw new Error("no update was made");
    return args;
  };
  return { db, tx, firstUpdate };
}

describe("applyRuleChanges under concurrent saves", () => {
  it("applies the change to rules another save created after the read, instead of skipping them", async () => {
    // Neither variant had a rule when read; another save created B's first,
    // so the insert adds only A and the follow-up update covers both.
    const { db, tx } = stub({ live: [A, B], created: 1, updated: [2] });
    const outcome = await applyRuleChanges(db, {
      variantGids: [A, B],
      scopeKey: "SHOP",
      changes: { safetyStockQuantity: 6 },
    });
    expect(tx.replenishmentVariantRule.updateMany).toHaveBeenCalledWith({
      where: { variantGid: { in: [A, B] }, scopeKey: "SHOP" },
      data: { safetyStockQuantity: 6 },
    });
    expect(outcome).toEqual({
      updated: 1,
      created: 1,
      cleared: 0,
      skipped: 0,
      missed: 0,
      batchId: null,
    });
  });

  it("counts a rule deleted by another save before the update as missed, so the merchant is told", async () => {
    // Both had rules when read; another save removed B's before the update.
    const { db } = stub({ ruled: [A, B], updated: [1] });
    const outcome = await applyRuleChanges(db, {
      variantGids: [A, B],
      scopeKey: "SHOP",
      changes: { minimumQuantity: 4 },
    });
    expect(outcome).toEqual({
      updated: 1,
      created: 0,
      cleared: 0,
      skipped: 0,
      missed: 1,
      batchId: null,
    });
    expect(describeLevelsOutcome(2, outcome)).toBe(
      "Levels applied to 2 variants: 1 variant changed. 1 variant was not changed because someone else saved levels at the same moment. Try again.",
    );
  });

  it("never updates a clear-only change into an empty rule, and counts the rule it left as missed", async () => {
    // A clear of lead time only: the guard keeps the update to rules that
    // still hold another level.
    const { db, firstUpdate } = stub({
      ruled: [A, B],
      deleted: 1,
      updated: [0],
    });
    const outcome = await applyRuleChanges(db, {
      variantGids: [A, B],
      scopeKey: "SHOP",
      changes: { leadTimeDays: null },
    });
    const { where } = firstUpdate();
    expect(where.OR).toEqual([
      { minimumQuantity: { not: null } },
      { shelfLimitQuantity: { not: null } },
      { reorderPointQuantity: { not: null } },
      { safetyStockQuantity: { not: null } },
    ]);
    expect(outcome).toEqual({
      updated: 0,
      created: 0,
      cleared: 1,
      skipped: 0,
      missed: 1,
      batchId: null,
    });
  });

  it("treats an undefined field as not changed, like an absent one", async () => {
    const { db, tx, firstUpdate } = stub({ ruled: [A], updated: [1] });
    await applyRuleChanges(db, {
      variantGids: [A],
      scopeKey: "SHOP",
      changes: { minimumQuantity: 4, leadTimeDays: undefined },
    });
    expect(firstUpdate().data).toEqual({
      minimumQuantity: 4,
    });
    expect(tx.replenishmentVariantRule.deleteMany).not.toHaveBeenCalled();
  });
});

const LEVELS: Record<string, number | null> = {
  minimumQuantity: null,
  shelfLimitQuantity: null,
  reorderPointQuantity: null,
  safetyStockQuantity: null,
  leadTimeDays: null,
};

function rule(variantGid: string, levels: Record<string, number | null>) {
  return { variantGid, scopeKey: "SHOP", ...LEVELS, ...levels };
}

function historyRows(tx: ReturnType<typeof stub>["tx"]) {
  return tx.replenishmentLevelChange.createMany.mock.calls.flatMap(
    ([call]) => call.data,
  );
}

describe("level history under concurrent saves", () => {
  it("records nothing for a variant a clear-only save did not write, even if another save gave it a rule meanwhile", async () => {
    // A has a rule; B has none. While the bulk save clears lead time,
    // someone saves B's minimum from the row panel.
    const { db, tx } = stub({
      reads: [
        [rule(A, { minimumQuantity: 3, leadTimeDays: 5 })],
        [rule(A, { minimumQuantity: 3 }), rule(B, { minimumQuantity: 7 })],
      ],
      updated: [1],
    });
    const outcome = await applyRuleChanges(db, {
      variantGids: [A, B],
      scopeKey: "SHOP",
      changes: { leadTimeDays: null },
    });
    expect(historyRows(tx)).toEqual([
      expect.objectContaining({
        variantGid: A,
        beforeMinimumQuantity: 3,
        beforeLeadTimeDays: 5,
        afterMinimumQuantity: 3,
        afterLeadTimeDays: null,
      }),
    ]);
    expect(outcome.batchId).not.toBeNull();
  });

  it("shows the levels another save gave a rule it created after the read, not \"before: none\"", async () => {
    // Neither had a rule when read. Another save created B with a minimum
    // of 7, so the insert adds only A and the update covers both.
    const { db, tx } = stub({
      reads: [
        [],
        [rule(A, { safetyStockQuantity: 6 }), rule(B, { minimumQuantity: 7 })],
        [
          rule(A, { safetyStockQuantity: 6 }),
          rule(B, { minimumQuantity: 7, safetyStockQuantity: 6 }),
        ],
      ],
      live: [A, B],
      created: 1,
      updated: [2],
    });
    await applyRuleChanges(db, {
      variantGids: [A, B],
      scopeKey: "SHOP",
      changes: { safetyStockQuantity: 6 },
    });
    expect(historyRows(tx)).toEqual([
      expect.objectContaining({
        variantGid: A,
        beforeMinimumQuantity: null,
        beforeSafetyStockQuantity: null,
        afterSafetyStockQuantity: 6,
      }),
      expect.objectContaining({
        variantGid: B,
        beforeMinimumQuantity: 7,
        beforeSafetyStockQuantity: null,
        afterMinimumQuantity: 7,
        afterSafetyStockQuantity: 6,
      }),
    ]);
  });
});
