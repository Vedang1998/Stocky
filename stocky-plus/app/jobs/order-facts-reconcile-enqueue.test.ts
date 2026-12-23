/**
 * The nightly order-history reconcile: one job per shop-local day, never
 * while another reconcile is queued or running, and only once the shop's
 * order history has been imported since install.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  findFirst,
  findUnique,
  findMany,
  findShop,
  createDurableJob,
  dispatchPendingJobs,
} = vi.hoisted(() => ({
  findFirst: vi.fn(),
  findUnique: vi.fn(),
  findMany: vi.fn(),
  findShop: vi.fn(),
  createDurableJob: vi.fn(),
  dispatchPendingJobs: vi.fn(),
}));

vi.mock("../sync/control-plane-db.server", () => ({
  getControlPlanePrisma: () => ({
    durableJob: { findFirst, findUnique, findMany },
    shop: { findUnique: findShop },
  }),
}));
vi.mock("../sync/intake.server", () => ({ createDurableJob }));
vi.mock("../sync/dispatcher.server", () => ({ dispatchPendingJobs }));
vi.mock("../tenant/authority.server", () => ({
  isTenantAuthority: () => true,
}));

import type { TenantAuthority } from "../tenant/authority.server";
import {
  enqueueOrderFactsReconcile,
  orderFactsImportSettled,
} from "./queue.server";

const tenant = {
  shopId: "shop-a",
  myshopifyDomain: "shop-a.myshopify.com",
  source: "verified_scheduler",
  correlationId: "c-1",
} as TenantAuthority;
const KEY = "order-facts-reconcile:nightly:shop-a:2026-12-16";

beforeEach(() => {
  for (const mock of [
    findFirst,
    findUnique,
    findMany,
    findShop,
    createDurableJob,
    dispatchPendingJobs,
  ]) {
    mock.mockReset();
  }
  findFirst.mockResolvedValue(null);
  findUnique.mockResolvedValue(null);
  createDurableJob.mockResolvedValue({ id: "job-1" });
  dispatchPendingJobs.mockResolvedValue(undefined);
  findShop.mockResolvedValue({
    createdAt: new Date("2026-10-01T00:00:00Z"),
    reinstalledAt: null,
  });
});

describe("enqueueOrderFactsReconcile with a nightly key", () => {
  it("creates the job under the given key", async () => {
    expect(
      await enqueueOrderFactsReconcile(
        tenant,
        { reason: "nightly" },
        { idempotencyKey: KEY },
      ),
    ).toEqual({
      enqueued: true,
    });
    expect(createDurableJob).toHaveBeenCalledWith(
      expect.objectContaining({
        jobType: "order-facts-reconcile",
        idempotencyKey: KEY,
        sanitizedPayload: expect.objectContaining({ reason: "nightly" }),
      }),
    );
  });

  it("creates nothing when that night's job already exists, whatever its state", async () => {
    findUnique.mockResolvedValue({ id: "job-0" });
    expect(
      await enqueueOrderFactsReconcile(tenant, {}, { idempotencyKey: KEY }),
    ).toEqual({
      enqueued: false,
      reason: "already_created",
    });
    expect(createDurableJob).not.toHaveBeenCalled();
  });

  it("waits while another reconcile is queued or running", async () => {
    const createdAt = new Date("2026-12-15T08:00:00Z");
    findFirst.mockResolvedValue({ id: "job-2", state: "RUNNING", createdAt });
    expect(
      await enqueueOrderFactsReconcile(tenant, {}, { idempotencyKey: KEY }),
    ).toEqual({
      enqueued: false,
      reason: "already_pending",
      pending: { jobId: "job-2", state: "RUNNING", createdAt },
    });
    // With two in the way, the oldest: its age says whether the shop is stuck.
    expect(findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ orderBy: { createdAt: "asc" } }),
    );
    expect(createDurableJob).not.toHaveBeenCalled();
  });

  it("keeps the 15-minute bucket key when no key is given", async () => {
    await enqueueOrderFactsReconcile(tenant);
    expect(findUnique).not.toHaveBeenCalled();
    expect(createDurableJob).toHaveBeenCalledWith(
      expect.objectContaining({
        idempotencyKey: expect.stringMatching(
          /^order-facts-reconcile:shop-a:\d+$/,
        ),
      }),
    );
  });
});

describe("orderFactsImportSettled", () => {
  it("is true once an import succeeded since install and none is active", async () => {
    findMany.mockResolvedValue([{ state: "SUCCEEDED" }]);
    expect(await orderFactsImportSettled(tenant)).toBe(true);
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          shopId: "shop-a",
          jobType: "order-facts-sync",
        }),
      }),
    );
  });

  it("is false before any import succeeded, while one is running, or for a missing shop", async () => {
    findMany.mockResolvedValue([]);
    expect(await orderFactsImportSettled(tenant)).toBe(false);
    findMany.mockResolvedValue([{ state: "SUCCEEDED" }, { state: "RUNNING" }]);
    expect(await orderFactsImportSettled(tenant)).toBe(false);
    findShop.mockResolvedValue(null);
    expect(await orderFactsImportSettled(tenant)).toBe(false);
  });

  it("counts only imports since the last reinstall", async () => {
    findShop.mockResolvedValue({
      createdAt: new Date("2026-10-01T00:00:00Z"),
      reinstalledAt: new Date("2026-12-01T00:00:00Z"),
    });
    findMany.mockResolvedValue([]);
    await orderFactsImportSettled(tenant);
    const where = findMany.mock.calls[0]![0].where;
    expect(where.OR[1]).toEqual({
      state: "SUCCEEDED",
      createdAt: { gte: new Date("2026-12-01T00:00:00Z") },
    });
  });
});
