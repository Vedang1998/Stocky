import { describe, expect, it, vi } from "vitest";
import type { TenantAuthority } from "../../../tenant/authority.server";
import { ORDER_FACTS_NIGHTLY_MAX_ATTEMPTS } from "./constants";
import {
  dueNightlyDate,
  nightlyOffsetMinutes,
  nightlyReconcileKey,
  NIGHTLY_RECONCILE_SPREAD_MINUTES,
  runNightlyOrderFactsReconcile,
  type NightlyReconcileDeps,
} from "./nightly.server";

const shop = (shopId: string) => ({
  shopId,
  myshopifyDomain: `${shopId}.myshopify.com`,
  tenant: { shopId } as TenantAuthority,
});

function deps(
  overrides: Partial<NightlyReconcileDeps> = {},
): NightlyReconcileDeps {
  return {
    planShops: vi.fn(async () => [shop("shop-a")]),
    readTimeZone: vi.fn(async () => "America/New_York"),
    importSettled: vi.fn(async () => true),
    enqueue: vi.fn(async () => ({ enqueued: true })),
    ...overrides,
  };
}

// 2026-12-16 05:00 New York (UTC-5) = 10:00 UTC: past every slot (03:00–04:59).
const MORNING = new Date("2026-12-16T10:00:00Z");
// 2026-12-16 01:00 New York: before every slot.
const NIGHT = new Date("2026-12-16T06:00:00Z");

describe("nightly order reconcile slots", () => {
  it("spreads shops over the two hours after 03:00 local, the same slot every night", () => {
    const offsets = Array.from({ length: 200 }, (_unused, index) =>
      nightlyOffsetMinutes(`shop-${index}`),
    );
    expect(Math.min(...offsets)).toBeGreaterThanOrEqual(0);
    expect(Math.max(...offsets)).toBeLessThan(NIGHTLY_RECONCILE_SPREAD_MINUTES);
    expect(new Set(offsets).size).toBeGreaterThan(50);
    expect(nightlyOffsetMinutes("shop-7")).toBe(nightlyOffsetMinutes("shop-7"));
  });

  it("is due from the shop's slot to the end of its local day, in the shop's time zone", () => {
    expect(dueNightlyDate(NIGHT, "America/New_York", "shop-a")).toBeNull();
    expect(dueNightlyDate(MORNING, "America/New_York", "shop-a")).toBe(
      "2026-12-16",
    );
    // The same instant is midnight on the 16th in Honolulu (UTC-10): its slot
    // there has not come yet.
    expect(dueNightlyDate(MORNING, "Pacific/Honolulu", "shop-a")).toBeNull();
  });
});

describe("runNightlyOrderFactsReconcile", () => {
  it("queues one window sweep keyed by the shop and its local date", async () => {
    const d = deps();
    const summary = await runNightlyOrderFactsReconcile(d, MORNING);
    expect(summary).toEqual({
      shops: 1,
      enqueued: 1,
      notDue: 0,
      waiting: 0,
      stalled: 0,
      failed: 0,
    });
    expect(d.enqueue).toHaveBeenCalledWith(
      { shopId: "shop-a" },
      { reason: "nightly", mode: "incremental", localDate: "2026-12-16" },
      {
        idempotencyKey: nightlyReconcileKey("shop-a", "2026-12-16"),
        maxAttempts: ORDER_FACTS_NIGHTLY_MAX_ATTEMPTS,
      },
    );
  });

  it("queues nothing before the shop's slot, or when that night's job exists", async () => {
    const early = deps();
    expect((await runNightlyOrderFactsReconcile(early, NIGHT)).notDue).toBe(1);
    expect(early.importSettled).not.toHaveBeenCalled();
    expect(early.enqueue).not.toHaveBeenCalled();

    const done = deps({
      enqueue: vi.fn(async () => ({
        enqueued: false,
        reason: "already_created",
      })),
    });
    expect(await runNightlyOrderFactsReconcile(done, MORNING)).toMatchObject({
      enqueued: 0,
      notDue: 1,
    });
  });

  it("waits for a time zone, for the first import, and for a reconcile already running", async () => {
    const noZone = deps({ readTimeZone: vi.fn(async () => null) });
    expect((await runNightlyOrderFactsReconcile(noZone, MORNING)).waiting).toBe(
      1,
    );
    expect(noZone.enqueue).not.toHaveBeenCalled();

    const importing = deps({ importSettled: vi.fn(async () => false) });
    expect(
      (await runNightlyOrderFactsReconcile(importing, MORNING)).waiting,
    ).toBe(1);
    expect(importing.enqueue).not.toHaveBeenCalled();

    const busy = deps({
      enqueue: vi.fn(async () => ({
        enqueued: false,
        reason: "already_pending",
      })),
    });
    expect((await runNightlyOrderFactsReconcile(busy, MORNING)).waiting).toBe(
      1,
    );
  });

  it("logs a shop whose reconcile has been in the way for more than a day", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const blockedBy = (createdAt: string) =>
      deps({
        enqueue: vi.fn(async () => ({
          enqueued: false,
          reason: "already_pending",
          pending: { jobId: "job-9", state: "RUNNING", createdAt: new Date(createdAt) },
        })),
      });

    // Created last night: still within a day, nothing logged.
    expect(
      await runNightlyOrderFactsReconcile(blockedBy("2026-12-15T12:00:00Z"), MORNING),
    ).toMatchObject({ waiting: 1, stalled: 0 });
    expect(warn).not.toHaveBeenCalled();

    // Created two nights ago and still RUNNING: a stalled shop, logged.
    expect(
      await runNightlyOrderFactsReconcile(blockedBy("2026-12-14T09:00:00Z"), MORNING),
    ).toMatchObject({ waiting: 1, stalled: 1 });
    expect(warn).toHaveBeenCalledWith(
      "Nightly order reconcile for shop-a.myshopify.com is blocked by job job-9 (RUNNING) created 2026-12-14T09:00:00.000Z",
    );

    // Later passes that night count it but do not log it again.
    expect(
      await runNightlyOrderFactsReconcile(blockedBy("2026-12-14T09:00:00Z"), MORNING),
    ).toMatchObject({ stalled: 1 });
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it("goes on to the next shop when one fails", async () => {
    const error = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const d = deps({
      planShops: vi.fn(async () => [shop("shop-a"), shop("shop-b")]),
      readTimeZone: vi.fn(async (tenant: TenantAuthority) => {
        if (tenant.shopId === "shop-a") throw new Error("boom");
        return "America/New_York";
      }),
    });
    expect(await runNightlyOrderFactsReconcile(d, MORNING)).toMatchObject({
      shops: 2,
      failed: 1,
      enqueued: 1,
    });
    error.mockRestore();
  });
});
