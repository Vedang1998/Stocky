/**
 * Finds orders that were deleted in Shopify while its `orders/delete` message
 * never arrived. The nightly listing cannot show them: it names orders that
 * changed, and a deleted order is not listed any more.
 *
 * Counting is cheap, so Shopify's number of orders is compared with ProPo's
 * for each stretch of time, and only a stretch where Shopify has fewer is
 * listed. The listing only nominates: each order missing from it is read by
 * its id, and leaves the sales only when Shopify answers that it is gone.
 */
import type { OrderAdminReadClient, TrustedShopIdentity } from "../admin-read";
import { ORDER_HISTORY_WINDOW_DAYS } from "../apply/constants";
import { scopesGrantReadAllOrders } from "../apply/existence";
import { queryRows } from "../apply/sql";
import { localRangeToUtc } from "../../analytics/shop-calendar";
import { applyNominatedOrderGid, nominatedReceipt } from "./apply-nominated";
import {
  asApplyDb,
  OrderObservationInFlightError,
  type OrderFactsTxnHost,
} from "./apply-composition";
import {
  ORDER_FACTS_INCREMENTAL_OVERLAP_MS,
  ORDER_FACTS_RECONCILE_JOB_TYPE,
} from "./constants";
import { readOrderHistoryState } from "./history-state";
import { readGrantedAccessScopes } from "./refetch";
import { processedBetweenQuery } from "./window-listing";
import { readOrderFactsWindowPage, readOrdersCount } from "./window-read";

const DAY_MS = 24 * 60 * 60 * 1000;
/** A deletion in one stretch is not hidden by an extra order in another. */
const STRETCH_MS = 30 * DAY_MS;
/** A stretch with this many stored orders is listed, a larger one is halved. */
const LIST_AT_MOST = 200;
/** Orders read by id in one run; the next night goes on with the rest. */
export const DELETED_ORDER_READS_PER_RUN = 500;

type Stretch = { start: Date; end: Date };

/**
 * From when on every order of the shop is stored and Shopify still shows it.
 * A day later than Shopify's own limit, so that no order falls out of its
 * answers while the check runs.
 */
async function checkedFrom(input: {
  shopId: string;
  scopes: readonly string[];
  now: Date;
}): Promise<Date> {
  const recent = new Date(
    input.now.getTime() - (ORDER_HISTORY_WINDOW_DAYS - 1) * DAY_MS,
  );
  if (!scopesGrantReadAllOrders(input.scopes)) return recent;
  const { state } = await readOrderHistoryState(input.shopId);
  if (!state) return recent;
  const { startUtc } = localRangeToUtc(state.from, state.from, state.timeZone);
  return startUtc < recent ? startUtc : recent;
}

export async function removeOrdersDeletedInShopify(input: {
  db: OrderFactsTxnHost;
  admin: OrderAdminReadClient;
  shop: TrustedShopIdentity;
  shopId: string;
  durableJobId: string;
  correlationId: string;
  now?: Date;
  requestedCanonicalIdentitiesPerTransaction?: number;
  configuredWorstCaseConcurrentCanonicalTransactions?: number;
}): Promise<{ read: number }> {
  const now = input.now ?? new Date();
  const storedOrders = (stretch: Stretch) =>
    input.db.$transaction((tx) =>
      queryRows<{ shopifyGid: string }>(asApplyDb(tx))`
        SELECT "shopifyGid"
        FROM "ShopifyOrderFact"
        WHERE "shopId" = ${input.shopId}
          AND "existenceState" = 'LIVE'
          AND "processedAt" >= ${stretch.start}
          AND "processedAt" < ${stretch.end}`,
    );
  const storedCount = async (stretch: Stretch) => {
    const [row] = await input.db.$transaction((tx) =>
      queryRows<{ n: number }>(asApplyDb(tx))`
        SELECT count(*)::int AS n
        FROM "ShopifyOrderFact"
        WHERE "shopId" = ${input.shopId}
          AND "existenceState" = 'LIVE'
          AND "processedAt" >= ${stretch.start}
          AND "processedAt" < ${stretch.end}`,
    );
    return row.n;
  };
  const listedIds = async (query: string) => {
    const ids = new Set<string>();
    let after: string | null = null;
    do {
      const page = await readOrderFactsWindowPage(input.admin, { query, after });
      for (const order of page.orders) ids.add(order.id);
      after = page.hasNextPage ? page.endCursor : null;
    } while (after);
    return ids;
  };

  const scopes = await readGrantedAccessScopes({ admin: input.admin, shop: input.shop });
  // The newest orders may not be in Shopify's search yet.
  const end = new Date(now.getTime() - ORDER_FACTS_INCREMENTAL_OVERLAP_MS);
  // Whole seconds, as Shopify keeps them.
  let at = Math.floor(
    (await checkedFrom({ shopId: input.shopId, scopes, now })).getTime() / 1000,
  ) * 1000;
  const open: Stretch[] = [];
  for (; at < end.getTime(); at += STRETCH_MS) {
    open.push({
      start: new Date(at),
      end: new Date(Math.min(at + STRETCH_MS, end.getTime())),
    });
  }

  let read = 0;
  // Newest first: recent sales matter most to a forecast.
  for (let stretch = open.pop(); stretch; stretch = open.pop()) {
    const stored = await storedCount(stretch);
    if (stored === 0) continue;
    const query = processedBetweenQuery(stretch.start, stretch.end);
    const inShopify = await readOrdersCount(input.admin, query);
    if (inShopify === null || inShopify >= stored) continue;

    const middle =
      Math.floor((stretch.start.getTime() + stretch.end.getTime()) / 2000) * 1000;
    if (stored > LIST_AT_MOST && middle > stretch.start.getTime()) {
      open.push(
        { start: stretch.start, end: new Date(middle) },
        { start: new Date(middle), end: stretch.end },
      );
      continue;
    }

    const listed = await listedIds(query);
    for (const { shopifyGid } of await storedOrders(stretch)) {
      if (listed.has(shopifyGid)) continue;
      if (read >= DELETED_ORDER_READS_PER_RUN) return { read };
      read += 1;
      try {
        await applyNominatedOrderGid({
          db: input.db,
          admin: input.admin,
          shop: input.shop,
          shopId: input.shopId,
          shopifyGid,
          sourceKind: "RECONCILE",
          observedAt: now,
          receipt: nominatedReceipt({
            durableJobId: input.durableJobId,
            shopifyGid,
            sourceJobType: ORDER_FACTS_RECONCILE_JOB_TYPE,
          }),
          durableJobId: input.durableJobId,
          correlationId: input.correlationId,
          requestedCanonicalIdentitiesPerTransaction:
            input.requestedCanonicalIdentitiesPerTransaction,
          configuredWorstCaseConcurrentCanonicalTransactions:
            input.configuredWorstCaseConcurrentCanonicalTransactions,
        });
      } catch (error) {
        // Another job is reading this order; the next night looks again.
        if (!(error instanceof OrderObservationInFlightError)) throw error;
      }
    }
  }
  return { read };
}
