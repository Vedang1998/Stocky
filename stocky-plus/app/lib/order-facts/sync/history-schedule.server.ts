/**
 * Starts the history import (`history.ts`) for shops whose recent orders are
 * in, and starts it again when its job ended before the history was complete.
 */
import type { TenantAuthority } from "../../../tenant/authority.server";
import type { StoredOrderHistory } from "./history-state";

/** A shop without access to older orders is asked again after this long. */
const LIMITED_RECHECK_MS = 7 * 24 * 60 * 60_000;

export type HistoryScheduleDeps = {
  planShops: () => Promise<
    Array<{ shopId: string; myshopifyDomain: string; tenant: TenantAuthority }>
  >;
  readState: (shopId: string) => Promise<StoredOrderHistory>;
  importSettled: (tenant: TenantAuthority) => Promise<boolean>;
  enqueue: (
    tenant: TenantAuthority,
    options: { idempotencyKey: string },
  ) => Promise<{ enqueued: boolean }>;
};

function needsImport({ state, savedAt }: StoredOrderHistory, now: Date): boolean {
  if (!state || state.progress === "filling") return true;
  return (
    state.progress === "limited" &&
    now.getTime() - (savedAt?.getTime() ?? 0) >= LIMITED_RECHECK_MS
  );
}

/** Returns how many shops had an import queued. */
export async function scheduleOrderHistoryImports(
  deps: HistoryScheduleDeps,
  now: Date = new Date(),
): Promise<number> {
  let enqueued = 0;
  for (const shop of await deps.planShops()) {
    try {
      const stored = await deps.readState(shop.shopId);
      if (!needsImport(stored, now)) continue;
      if (!(await deps.importSettled(shop.tenant))) continue;
      // One job a day per install: a job that gave up is not started over
      // every few minutes.
      const day = now.toISOString().slice(0, 10);
      const result = await deps.enqueue(shop.tenant, {
        idempotencyKey: `order-facts-history:${shop.shopId}:${stored.installedAt.toISOString()}:${day}`,
      });
      if (result.enqueued) enqueued += 1;
    } catch (error) {
      console.error(
        `Order history import could not be queued for ${shop.myshopifyDomain}:`,
        error instanceof Error ? error.message : error,
      );
    }
  }
  return enqueued;
}
