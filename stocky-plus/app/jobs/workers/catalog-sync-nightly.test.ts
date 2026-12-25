import { describe, expect, it, vi } from "vitest";
import type { TenantAuthority } from "../../tenant/authority.server";
import { scheduleNightlyCatalogSyncs } from "./catalog-sync-nightly";

const shop = (shopId: string) => ({
  shopId,
  myshopifyDomain: `${shopId}.myshopify.com`,
  tenant: { shopId } as TenantAuthority,
});

function schedule(now: string, { shops = ["a"], timeZone = "America/New_York" as string | null } = {}) {
  const enqueue = vi.fn().mockResolvedValue({ enqueued: true });
  const run = scheduleNightlyCatalogSyncs(
    {
      planShops: async () => shops.map(shop),
      readTimeZone: async () => timeZone,
      enqueue,
    },
    new Date(now),
  );
  return { enqueue, run };
}

describe("scheduleNightlyCatalogSyncs", () => {
  it("queues a sync for the shop's own date once its night slot has come", async () => {
    // 01:00 in New York, before every slot (03:00 to 04:59).
    const early = schedule("2026-12-16T06:00:00Z");
    expect(await early.run).toBe(0);
    expect(early.enqueue).not.toHaveBeenCalled();

    // 05:00 in New York, past every slot.
    const due = schedule("2026-12-16T10:00:00Z");
    expect(await due.run).toBe(1);
    expect(due.enqueue).toHaveBeenCalledWith({ shopId: "a" }, "2026-12-16");
  });

  it("does not start every shop of a time zone at once", async () => {
    const shops = Array.from({ length: 100 }, (_unused, index) => `shop-${index}`);
    // 04:00 in New York, halfway through the slots.
    const started = await schedule("2026-12-16T09:00:00Z", { shops }).run;
    expect(started).toBeGreaterThan(25);
    expect(started).toBeLessThan(75);
  });

  it("goes by UTC for a shop whose time zone is not known", async () => {
    const { enqueue, run } = schedule("2026-12-16T05:00:00Z", { timeZone: null });
    expect(await run).toBe(1);
    expect(enqueue).toHaveBeenCalledWith({ shopId: "a" }, "2026-12-16");
  });

  it("goes on to the next shop when one fails", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const enqueue = vi
      .fn()
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValue({ enqueued: true });
    const queued = await scheduleNightlyCatalogSyncs(
      {
        planShops: async () => [shop("a"), shop("b")],
        readTimeZone: async () => "UTC",
        enqueue,
      },
      new Date("2026-12-16T10:00:00Z"),
    );
    expect(queued).toBe(1);
    expect(error).toHaveBeenCalledWith(
      "Nightly catalog sync could not be queued for a.myshopify.com:",
      "boom",
    );
    error.mockRestore();
  });
});
