import { dueNightlyDate } from "../../lib/order-facts/sync/nightly.server";
import type { TenantAuthority } from "../../tenant/authority.server";

export type NightlyCatalogSyncDeps = {
  planShops: () => Promise<
    Array<{ shopId: string; myshopifyDomain: string; tenant: TenantAuthority }>
  >;
  readTimeZone: (tenant: TenantAuthority) => Promise<string | null>;
  enqueue: (
    tenant: TenantAuthority,
    localDate: string,
  ) => Promise<{ enqueued: boolean }>;
};

/**
 * Queues each shop's nightly catalog sync, in the same slot of its own night as
 * its order reconcile. Shopify does not promise to deliver every webhook, and
 * sends none when only committed stock changes, so products, locations and
 * stock are read in full once a night. A shop whose time zone is not known yet
 * goes by UTC. Returns how many shops had a sync queued.
 */
export async function scheduleNightlyCatalogSyncs(
  deps: NightlyCatalogSyncDeps,
  now: Date = new Date(),
): Promise<number> {
  let enqueued = 0;
  for (const shop of await deps.planShops()) {
    try {
      const timeZone = (await deps.readTimeZone(shop.tenant)) ?? "UTC";
      const localDate = dueNightlyDate(now, timeZone, shop.shopId);
      if (!localDate) continue;
      const result = await deps.enqueue(shop.tenant, localDate);
      if (result.enqueued) enqueued += 1;
    } catch (error) {
      console.error(
        `Nightly catalog sync could not be queued for ${shop.myshopifyDomain}:`,
        error instanceof Error ? error.message : error,
      );
    }
  }
  return enqueued;
}
