/**
 * Fills in the orders older than the import at install reads, back to two
 * years (owner decision 2026-12-23), so each season can be compared with the
 * one a year before.
 *
 * It works back from the recent orders one shop-local day at a time, which
 * keeps every listing far below Shopify's 25,000-object limit. A pass runs
 * for a short time only, because one worker serves every shop, and the next
 * pass carries on from the saved position. Orders are written by the same
 * applicator as webhooks and the nightly reconcile, so an order that is read
 * twice is stored once. A day counts as covered only when it has been read
 * through (`OrderHistoryState.from`); until then sales figures do not use it
 * as if it were complete.
 */
import { addLocalDays, localDateOf, localRangeToUtc } from "../../analytics/shop-calendar";
import type { OrderAdminReadClient, TrustedShopIdentity } from "../admin-read";
import { ORDER_HISTORY_WINDOW_DAYS } from "../apply/constants";
import { scopesGrantReadAllOrders } from "../apply/existence";
import {
  OrderObservationInFlightError,
  probeReceiptBeforeShopifyIo,
  type OrderFactsTxnHost,
} from "./apply-composition";
import {
  applyNominatedOrderGid,
  nominatedReceipt,
  type OrderShopReads,
} from "./apply-nominated";
import {
  ORDER_FACTS_HISTORY_JOB_TYPE,
  ORDER_FACTS_OBSERVATION_WAIT_RECONCILE_RETRY_MS,
} from "./constants";
import { assertShopProcessingEnabled, recordOrderFactsDataIssue } from "./control-plane";
import {
  readFirstImportAt,
  readOrderHistoryState,
  saveOrderHistoryState,
  type OrderHistoryState,
} from "./history-state";
import { readGrantedAccessScopes, readShopTimezoneCurrencyOrThrow } from "./refetch";
import { processedBetweenQuery, type WindowListedOrder } from "./window-listing";
import { readOrderFactsWindowPage } from "./window-read";

/** Two years: as far back as a worksheet's sales period can go. */
export const ORDER_HISTORY_TARGET_DAYS = 730;
/** A pass starts no further order after this long. */
export const ORDER_HISTORY_PASS_MS = 20_000;
const NEXT_PASS_DELAY_MS = 1_000;
/** Passes that may fail to finish a page before the import goes on without the rest of it. */
export const ORDER_HISTORY_PAGE_TRIES = 5;

export type OrderHistoryStepResult =
  | { status: "SUCCEEDED" }
  | {
      status: "CONTINUE";
      backoffMs: number;
      reason: string;
    };

export async function runOrderHistoryStep(input: {
  db: OrderFactsTxnHost;
  admin: OrderAdminReadClient;
  shop: TrustedShopIdentity;
  shopId: string;
  durableJobId: string;
  correlationId: string;
  /** Read before every order, to end the pass in time. */
  clock?: () => Date;
  requestedCanonicalIdentitiesPerTransaction?: number;
  configuredWorstCaseConcurrentCanonicalTransactions?: number;
}): Promise<OrderHistoryStepResult> {
  const clock = input.clock ?? (() => new Date());
  await assertShopProcessingEnabled(input.shopId);
  const now = clock();
  const deadline = now.getTime() + ORDER_HISTORY_PASS_MS;
  const context = { admin: input.admin, shop: input.shop };
  const shopReads: OrderShopReads = {
    scopes: await readGrantedAccessScopes(context),
    shopMetadata: await readShopTimezoneCurrencyOrThrow(context),
  };
  const stored = await readOrderHistoryState(input.shopId);
  const timeZone = stored.state?.timeZone ?? shopReads.shopMetadata.ianaTimezone;
  let state: OrderHistoryState = {
    ...(stored.state ?? {
      installedAt: stored.installedAt.toISOString(),
      timeZone,
      // The first import since the install read a little further back than
      // this, and the orders since then arrived by webhook.
      from: addLocalDays(
        localDateOf(await readFirstImportAt(input.shopId, stored.installedAt), timeZone),
        -ORDER_HISTORY_WINDOW_DAYS,
      ),
      target: addLocalDays(localDateOf(now, timeZone), -ORDER_HISTORY_TARGET_DAYS),
      after: null,
      tries: 0,
    }),
    progress: "filling",
  };
  const save = async (change: Partial<OrderHistoryState>) => {
    state = { ...state, ...change };
    await saveOrderHistoryState(input.shopId, state);
  };

  if (!scopesGrantReadAllOrders(shopReads.scopes)) {
    await save({ progress: "limited" });
    return { status: "SUCCEEDED" };
  }
  await save({});

  let written = 0;
  /** False when the order could not be written now. */
  const apply = async (listed: WindowListedOrder): Promise<boolean> => {
    const receipt = nominatedReceipt({
      durableJobId: input.durableJobId,
      shopifyGid: listed.id,
      sourceJobType: ORDER_FACTS_HISTORY_JOB_TYPE,
      listedUpdatedAt: listed.updatedAt,
    });
    if ((await probeReceiptBeforeShopifyIo(input.db, input.shopId, receipt)) === "already_applied") {
      return true;
    }
    try {
      const result = await applyNominatedOrderGid({
        db: input.db,
        admin: input.admin,
        shop: input.shop,
        shopId: input.shopId,
        shopifyGid: listed.id,
        sourceKind: "RECONCILE",
        observedAt: clock(),
        receipt,
        listedUpdatedAt: listed.updatedAt,
        durableJobId: input.durableJobId,
        correlationId: input.correlationId,
        shopReads,
        requestedCanonicalIdentitiesPerTransaction:
          input.requestedCanonicalIdentitiesPerTransaction,
        configuredWorstCaseConcurrentCanonicalTransactions:
          input.configuredWorstCaseConcurrentCanonicalTransactions,
      });
      const settled =
        result.status === "applied" ||
        result.status === "already_applied" ||
        result.status === "noop";
      if (settled) written += 1;
      return settled;
    } catch (error) {
      // Another job is reading this order right now.
      if (error instanceof OrderObservationInFlightError) return false;
      throw error;
    }
  };

  const nextPass = (): OrderHistoryStepResult => ({
    status: "CONTINUE",
    backoffMs: NEXT_PASS_DELAY_MS,
    reason: "order_history_days_remaining",
  });

  while (state.from > state.target) {
    const day = addLocalDays(state.from, -1);
    const { startUtc, endUtcExclusive } = localRangeToUtc(day, day, timeZone);
    const page = await readOrderFactsWindowPage(input.admin, {
      query: processedBetweenQuery(startUtc, endUtcExclusive),
      after: state.after,
    });
    const left: string[] = [];
    for (const listed of page.orders) {
      if (!(await apply(listed))) left.push(listed.id);
      // The next pass lists the page again and skips the orders this job has
      // written by their receipts. A pass that wrote none goes on to the end
      // of the page, so that orders which cannot be written do not stop it here
      // every time.
      if (written > 0 && clock().getTime() >= deadline && listed !== page.orders.at(-1)) {
        return nextPass();
      }
    }
    if (left.length > 0) {
      if (state.tries + 1 < ORDER_HISTORY_PAGE_TRIES) {
        await save({ tries: state.tries + 1 });
        return {
          status: "CONTINUE",
          backoffMs: ORDER_FACTS_OBSERVATION_WAIT_RECONCILE_RETRY_MS,
          reason: "order_history_orders_held_back",
        };
      }
      await recordOrderFactsDataIssue({
        shopId: input.shopId,
        reasonCode: "order_facts_history_orders_skipped",
        severity: "WARNING",
        redactedEvidence: { day, orders: left },
      });
    }
    if (page.hasNextPage && page.endCursor) {
      await save({ after: page.endCursor, tries: 0 });
    } else {
      await save({ from: day, after: null, tries: 0 });
    }
    if (clock().getTime() >= deadline && state.from > state.target) return nextPass();
  }
  await save({ progress: "complete" });
  return { status: "SUCCEEDED" };
}
