import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TenantAuthority } from "../../../tenant/authority.server";
import type { PresenceAuthorityDomain } from "./absence";
import {
  CATALOG_DIAGNOSTICS_DELAY_MS,
  createDiagnosticRequests,
} from "./diagnostic-requests";

const shop = (shopId: string) => ({ shopId }) as TenantAuthority;

describe("recounting sync health after webhooks (issue 363)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("counts once for all changes that arrive together", async () => {
    const recount = vi.fn(async () => {});
    const request = createDiagnosticRequests(recount);

    for (let change = 0; change < 500; change++) {
      request(shop("a"), "inventory_levels");
    }
    await vi.advanceTimersByTimeAsync(CATALOG_DIAGNOSTICS_DELAY_MS);

    expect(recount).toHaveBeenCalledTimes(1);
    expect(recount).toHaveBeenCalledWith(shop("a"), "inventory_levels");
  });

  it("counts each store and each kind of data on its own", async () => {
    const recount = vi.fn(async () => {});
    const request = createDiagnosticRequests(recount);

    request(shop("a"), "inventory_levels");
    request(shop("a"), "catalog");
    request(shop("b"), "catalog");
    await vi.advanceTimersByTimeAsync(CATALOG_DIAGNOSTICS_DELAY_MS);

    expect(recount.mock.calls).toEqual([
      [shop("a"), "inventory_levels"],
      [shop("a"), "catalog"],
      [shop("b"), "catalog"],
    ]);
  });

  it("counts again for a change that arrives while a count is running", async () => {
    let finish = () => {};
    const recount = vi.fn(
      () => new Promise<void>((resolve) => (finish = resolve)),
    );
    const request = createDiagnosticRequests(recount);

    request(shop("a"), "catalog");
    await vi.advanceTimersByTimeAsync(CATALOG_DIAGNOSTICS_DELAY_MS);
    request(shop("a"), "catalog");
    await vi.advanceTimersByTimeAsync(CATALOG_DIAGNOSTICS_DELAY_MS);
    // One at a time: the second waits for the first to end.
    expect(recount).toHaveBeenCalledTimes(1);

    finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(recount).toHaveBeenCalledTimes(2);
  });

  it("still counts later changes after a count that failed", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const recount = vi
      .fn<
        (a: TenantAuthority, d: PresenceAuthorityDomain) => Promise<unknown>
      >()
      .mockRejectedValueOnce(new Error("database away"))
      .mockResolvedValue(undefined);
    const request = createDiagnosticRequests(recount);

    request(shop("a"), "catalog");
    await vi.advanceTimersByTimeAsync(CATALOG_DIAGNOSTICS_DELAY_MS);
    request(shop("a"), "catalog");
    await vi.advanceTimersByTimeAsync(CATALOG_DIAGNOSTICS_DELAY_MS);

    expect(recount).toHaveBeenCalledTimes(2);
    expect(error).toHaveBeenCalledTimes(1);
  });
});
