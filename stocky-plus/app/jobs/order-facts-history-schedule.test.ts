import { describe, expect, it, vi } from "vitest";
import { scheduleOrderHistoryImports } from "../lib/order-facts/sync/history-schedule.server";
import type {
  OrderHistoryProgress,
  OrderHistoryState,
} from "../lib/order-facts/sync/history-state";
import type { TenantAuthority } from "../tenant/authority.server";

const NOW = new Date("2026-12-23T10:00:00Z");
const installedAt = new Date("2026-12-23T09:00:00Z");
const shop = (shopId: string) => ({
  shopId,
  myshopifyDomain: `${shopId}.myshopify.com`,
  tenant: { shopId } as TenantAuthority,
});
const state = (progress: OrderHistoryProgress): OrderHistoryState => ({
  installedAt: installedAt.toISOString(),
  timeZone: "UTC",
  progress,
  from: "2026-10-24",
  target: "2024-12-23",
  after: null,
  tries: 0,
});

function schedule(
  stored: OrderHistoryState | null,
  { settled = true, savedAt = NOW, skipped = false } = {},
) {
  const enqueue = vi.fn().mockResolvedValue({ enqueued: true });
  const run = scheduleOrderHistoryImports(
    {
      planShops: async () => [shop("a")],
      readState: async () => ({ installedAt, state: stored, savedAt }),
      hasSkippedOrders: async () => skipped,
      importSettled: async () => settled,
      enqueue,
    },
    NOW,
  );
  return { enqueue, run };
}

describe("scheduleOrderHistoryImports", () => {
  it("starts once the recent orders are in, one job a day per install", async () => {
    const { enqueue, run } = schedule(null);
    expect(await run).toBe(1);
    expect(enqueue).toHaveBeenCalledWith(
      { shopId: "a" },
      { idempotencyKey: "order-facts-history:a:2026-12-23T09:00:00.000Z:2026-12-23" },
    );
  });

  it("waits for the import of the recent orders", async () => {
    const { enqueue, run } = schedule(null, { settled: false });
    expect(await run).toBe(0);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it.each([
    ["an unfinished import", state("filling"), NOW, 1],
    ["a complete history", state("complete"), new Date(0), 0],
    ["a store without access to older orders", state("limited"), NOW, 0],
    ["such a store a week later", state("limited"), new Date("2026-12-16T10:00:00Z"), 1],
  ])("handles %s", async (_name, stored, savedAt, queued) => {
    expect(await schedule(stored, { savedAt }).run).toBe(queued);
  });

  it("queues a complete history again while orders are left out of it (R353-1)", async () => {
    expect(await schedule(state("complete"), { skipped: true }).run).toBe(1);
    // Without access to older orders they cannot be read again either.
    expect(await schedule(state("limited"), { skipped: true }).run).toBe(0);
  });

  it("goes on to the next shop when one fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const enqueue = vi.fn().mockResolvedValue({ enqueued: true });
    expect(
      await scheduleOrderHistoryImports(
        {
          planShops: async () => [shop("a"), shop("b")],
          readState: async (shopId) => {
            if (shopId === "a") throw new Error("down");
            return { installedAt, state: null, savedAt: null };
          },
          hasSkippedOrders: async () => false,
          importSettled: async () => true,
          enqueue,
        },
        NOW,
      ),
    ).toBe(1);
  });
});
