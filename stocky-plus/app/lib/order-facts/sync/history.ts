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
 *
 * An order that cannot be written after a few passes is left out, so that one
 * order does not stop the import, and is read again by the next day's job
 * (`skipped-orders.ts`).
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
import { assertShopProcessingEnabled } from "./control-plane";
import {
  readFirstImportAt,
  readOrderHistoryState,
  saveOrderHistoryState,
  type OrderHistoryState,
} from "./history-state";
import { readGrantedAccessScopes, readShopTimezoneCurrencyOrThrow } from "./refetch";
import {
  keepSkippedOrders,
  readSkippedOrders,
  recordSkippedOrders,
} from "./skipped-orders";
import { processedBetweenQuery } from "./window-listing";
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

/**
 * - `written`: the order is stored.
 * - `held`: it could not be written now; another pass may.
 * - `refused`: Shopify's answer cannot be stored, so another pass now is no use.
 */
type OrderOutcome = "written" | "held" | "refused";

export async function runOrderHistoryStep(input: {
  db: OrderFactsTxnHost;
  admin: OrderAdminReadClient;
  shop: TrustedShopIdentity;
  shopId: string;
  durableJobId: string;
  correlationId: string;
  /** Read before every order, to end the pass in time. */
  clock?: () => Date;
  /** Aborted when another worker takes the job over: nothing more is written then. */
  signal?: AbortSignal;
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
  let state: OrderHistoryState = stored.state ?? {
    installedAt: stored.installedAt.toISOString(),
    timeZone,
    progress: "filling",
    // The first import since the install read a little further back than
    // this, and the orders since then arrived by webhook.
    from: addLocalDays(
      localDateOf(await readFirstImportAt(input.shopId, stored.installedAt), timeZone),
      -ORDER_HISTORY_WINDOW_DAYS,
    ),
    target: addLocalDays(localDateOf(now, timeZone), -ORDER_HISTORY_TARGET_DAYS),
    after: null,
    tries: 0,
  };
  const save = async (change: Partial<OrderHistoryState>) => {
    input.signal?.throwIfAborted();
    state = { ...state, ...change };
    await saveOrderHistoryState(input.shopId, state);
  };

  if (!scopesGrantReadAllOrders(shopReads.scopes)) {
    await save({ progress: "limited" });
    return { status: "SUCCEEDED" };
  }
  const progressFrom = (from: OrderHistoryState["from"]) =>
    from > state.target ? ("filling" as const) : ("complete" as const);
  await save({ progress: progressFrom(state.from) });

  let written = 0;
  const apply = async (
    listed: { id: string; updatedAt?: string },
    /** Whether an error on this order is the order's own and leaves it out. */
    leaveOutOnError: boolean,
  ): Promise<OrderOutcome> => {
    input.signal?.throwIfAborted();
    const receipt = nominatedReceipt({
      durableJobId: input.durableJobId,
      shopifyGid: listed.id,
      sourceJobType: ORDER_FACTS_HISTORY_JOB_TYPE,
      listedUpdatedAt: listed.updatedAt,
    });
    if ((await probeReceiptBeforeShopifyIo(input.db, input.shopId, receipt)) === "already_applied") {
      return "written";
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
      if (result.status === "blocked") return "refused";
      if (
        result.status !== "applied" &&
        result.status !== "already_applied" &&
        result.status !== "noop"
      ) {
        return "held";
      }
      written += 1;
      return "written";
    } catch (error) {
      // Another job is reading this order right now.
      if (error instanceof OrderObservationInFlightError) return "held";
      if (!leaveOutOnError) throw error;
      console.error(
        `Order history import left out ${listed.id}:`,
        error instanceof Error ? error.message : error,
      );
      return "held";
    }
  };
  /** Whether the pass is over. One that wrote nothing goes on, or it would never move. */
  const timeIsUp = () => written > 0 && clock().getTime() >= deadline;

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
    const lastTry = state.tries + 1 >= ORDER_HISTORY_PAGE_TRIES;
    const left: string[] = [];
    let worthWaiting = false;
    for (const listed of page.orders) {
      let outcome: OrderOutcome;
      try {
        outcome = await apply(listed, lastTry);
      } catch (error) {
        // Counted, so that an order which fails every time ends up left out.
        await save({ tries: state.tries + 1 });
        throw error;
      }
      if (outcome !== "written") left.push(listed.id);
      if (outcome === "held") worthWaiting = true;
      // The next pass lists the page again and skips the orders this job has
      // written by their receipts.
      if (listed !== page.orders.at(-1) && timeIsUp()) return nextPass();
    }
    if (left.length > 0) {
      if (worthWaiting && !lastTry) {
        await save({ tries: state.tries + 1 });
        return {
          status: "CONTINUE",
          backoffMs: ORDER_FACTS_OBSERVATION_WAIT_RECONCILE_RETRY_MS,
          reason: "order_history_orders_held_back",
        };
      }
      input.signal?.throwIfAborted();
      await recordSkippedOrders({
        shopId: input.shopId,
        durableJobId: input.durableJobId,
        day,
        orders: left,
      });
    }
    if (page.hasNextPage && page.endCursor) {
      await save({ after: page.endCursor, tries: 0 });
    } else {
      await save({ from: day, after: null, tries: 0, progress: progressFrom(day) });
    }
    if (clock().getTime() >= deadline && state.from > state.target) return nextPass();
  }

  for (const skipped of await readSkippedOrders(input.shopId, input.durableJobId)) {
    // Between days only, so that a pass always records what it tried.
    if (timeIsUp()) return nextPass();
    const left: string[] = [];
    for (const id of skipped.orders) {
      if ((await apply({ id }, true)) !== "written") left.push(id);
    }
    input.signal?.throwIfAborted();
    await keepSkippedOrders({
      shopId: input.shopId,
      durableJobId: input.durableJobId,
      skipped,
      left,
    });
  }
  return { status: "SUCCEEDED" };
}
