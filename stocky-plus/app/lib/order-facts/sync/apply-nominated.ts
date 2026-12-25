import { createHash } from "node:crypto";

import type { OrderAdminReadClient, TrustedShopIdentity } from "../admin-read";
import type { OrderApplyReceiptInput, OrderSnapshot, FullSyncOrderObservation } from "../apply/types";
import type { OrderSourceKind } from "../types";
import { scopesGrantReadOrders } from "../apply/existence";
import {
  applyCanonicalAndLegacy,
  asApplyDb,
  persistIncompleteWithoutReceipt,
  type OrderFactsTxnHost,
} from "./apply-composition";
import {
  ORDER_FACTS_DIRECT_LEASE_MS,
  ORDER_FACTS_GONE_BEFORE_STORED_REASON,
  ORDER_FACTS_READ_OLDER_THAN_LISTED_REASON,
} from "./constants";
import { recordOrderFactsDataIssue } from "./control-plane";
import { OrderFactsSyncError } from "./errors";
import {
  abandonActiveObservation,
  allocateResponseGeneration,
  beginDirectOrderObservation,
} from "./observations";
import {
  mapOrderReadToObservation,
  persistObservationScopesAndShopMetadata,
  readGrantedAccessScopes,
  readOrderFact,
  readShopTimezoneCurrencyOrThrow,
} from "./refetch";
import { isRetryableMappedReadIssue } from "./mapper";
import { loadStoredOrderFactExistence } from "./stored-fact";

export type NominatedApplyResult =
  | { status: "applied"; shopifyGid: string }
  | { status: "already_applied"; shopifyGid: string }
  | { status: "incomplete"; shopifyGid: string; reason: string }
  | { status: "first_confirmation_pending"; shopifyGid: string; reason: string }
  | { status: "blocked"; shopifyGid: string; reason: string }
  | { status: "noop"; shopifyGid: string; reason: string };

export type OrderShopReads = {
  scopes: readonly string[];
  shopMetadata: { ianaTimezone: string; currencyCode: string };
};

export async function applyNominatedOrderGid(input: {
  db: OrderFactsTxnHost;
  admin: OrderAdminReadClient;
  shop: TrustedShopIdentity;
  shopId: string;
  shopifyGid: string;
  sourceKind: OrderSourceKind;
  observedAt: Date;
  receipt: OrderApplyReceiptInput;
  /**
   * The order's `updatedAt` as the listing that named it gave it, when the
   * receipt stands for that state (`nominatedReceipt` with
   * `listedUpdatedAt`). A read that returns an older state is not written:
   * stored under that receipt, it would be answered "already applied" when
   * the job comes back, and the newer state would never be written by it.
   */
  listedUpdatedAt?: string;
  durableJobId?: string | null;
  jobAttemptId?: string | null;
  correlationId?: string | null;
  leaseDurationMs?: number;
  /**
   * What the caller already read from Shopify for this pass, so a job that
   * applies many orders does not read it again for each one.
   */
  shopReads?: OrderShopReads;
  requestedCanonicalIdentitiesPerTransaction?: number;
  configuredWorstCaseConcurrentCanonicalTransactions?: number;
}): Promise<NominatedApplyResult> {
  const handle = await input.db.$transaction((tx) =>
    beginDirectOrderObservation(asApplyDb(tx), {
      shopId: input.shopId,
      resourceKind: "Order",
      shopifyGid: input.shopifyGid,
      leaseDurationMs: input.leaseDurationMs ?? ORDER_FACTS_DIRECT_LEASE_MS,
      durableJobId: input.durableJobId,
      jobAttemptId: input.jobAttemptId,
      correlationId: input.correlationId,
    }),
  );
  try {
    // Import fallback must pass the parent-budget wrapper already applied.
    // This function does not wrap a second Admin client or renew the allowance.
    const context = { admin: input.admin, shop: input.shop };
    const scopes =
      input.shopReads?.scopes ?? (await readGrantedAccessScopes(context));
    const shopMetadata =
      input.shopReads?.shopMetadata ??
      (await readShopTimezoneCurrencyOrThrow(context));
    await input.db.$transaction((tx) =>
      persistObservationScopesAndShopMetadata({
        db: asApplyDb(tx),
        shopId: input.shopId,
        handle,
        scopes,
        shopMetadata,
      }),
    );
    const read = await readOrderFact(context, input.shopifyGid);
    if (
      input.listedUpdatedAt !== undefined &&
      read.status === "complete" &&
      Date.parse(read.value.updatedAt) < Date.parse(input.listedUpdatedAt)
    ) {
      await input.db.$transaction((tx) =>
        abandonActiveObservation(asApplyDb(tx), {
          shopId: input.shopId,
          token: handle.token,
          requestGen: handle.requestGen,
          failureCode: ORDER_FACTS_READ_OLDER_THAN_LISTED_REASON,
        }),
      );
      return {
        status: "incomplete",
        shopifyGid: input.shopifyGid,
        reason: ORDER_FACTS_READ_OLDER_THAN_LISTED_REASON,
      };
    }
    if (
      read.status === "null_observed" &&
      scopesGrantReadOrders(scopes) &&
      (await input.db.$transaction((tx) =>
        loadStoredOrderFactExistence(
          asApplyDb(tx),
          input.shopId,
          input.shopifyGid,
        ),
      )) === null
    ) {
      await input.db.$transaction((tx) =>
        abandonActiveObservation(asApplyDb(tx), {
          shopId: input.shopId,
          token: handle.token,
          requestGen: handle.requestGen,
          failureCode: ORDER_FACTS_GONE_BEFORE_STORED_REASON,
        }),
      );
      return {
        status: "blocked",
        shopifyGid: input.shopifyGid,
        reason: ORDER_FACTS_GONE_BEFORE_STORED_REASON,
      };
    }
    const mapped = await input.db.$transaction((tx) =>
      mapOrderReadToObservation({
        db: asApplyDb(tx),
        shopId: input.shopId,
        handle,
        read,
        scopes,
        sourceKind: input.sourceKind,
        observedAt: input.observedAt,
      }),
    );
    if (mapped.status === "noop") {
      await input.db.$transaction((tx) =>
        abandonActiveObservation(asApplyDb(tx), {
          shopId: input.shopId,
          token: handle.token,
          requestGen: handle.requestGen,
          failureCode: mapped.reason,
        }),
      );
      return {
        status: "noop",
        shopifyGid: input.shopifyGid,
        reason: mapped.reason,
      };
    }
    if (mapped.status === "incomplete" || mapped.status === "failure") {
      if (isRetryableMappedReadIssue(mapped)) {
        const responseGen = await input.db.$transaction((tx) =>
          allocateResponseGeneration(asApplyDb(tx), handle.requestGen),
        );
        await persistIncompleteWithoutReceipt({
          db: input.db,
          shopId: input.shopId,
          token: handle.token,
          requestGen: handle.requestGen,
          responseGen,
        });
        return {
          status: "incomplete",
          shopifyGid: input.shopifyGid,
          reason: mapped.reason,
        };
      }
      await input.db.$transaction((tx) =>
        abandonActiveObservation(asApplyDb(tx), {
          shopId: input.shopId,
          token: handle.token,
          requestGen: handle.requestGen,
          failureCode: mapped.reason,
        }),
      );
      return {
        status: "blocked",
        shopifyGid: input.shopifyGid,
        reason: mapped.reason,
      };
    }
    if (mapped.status === "blocked") {
      if (mapped.code === "scope_continuity_denies_absence") {
        await recordOrderFactsDataIssue({
          shopId: input.shopId,
          reasonCode: "order_facts_scope_continuity",
          redactedEvidence: { shopifyGid: input.shopifyGid },
        });
      }
      await input.db.$transaction((tx) =>
        abandonActiveObservation(asApplyDb(tx), {
          shopId: input.shopId,
          token: handle.token,
          requestGen: handle.requestGen,
          failureCode: mapped.status,
        }),
      );
      return {
        status: "blocked",
        shopifyGid: input.shopifyGid,
        reason: mapped.reason,
      };
    }
    if (mapped.status !== "observation") {
      throw new OrderFactsSyncError(
        "order_facts_map_status_unknown",
        "Nominated mapper returned an unusable status",
      );
    }
    const applied = await applyCanonicalAndLegacy({
      db: input.db,
      shopId: input.shopId,
      observation: mapped.observation,
      receipt: input.receipt,
      topic: "orders/updated",
      projection: { id: input.shopifyGid },
      requestedCanonicalIdentitiesPerTransaction:
        input.requestedCanonicalIdentitiesPerTransaction,
      configuredWorstCaseConcurrentCanonicalTransactions:
        input.configuredWorstCaseConcurrentCanonicalTransactions,
    });
    if (applied.status === "already_applied") {
      return { status: "already_applied", shopifyGid: input.shopifyGid };
    }
    if (applied.status === "applied") {
      return { status: "applied", shopifyGid: input.shopifyGid };
    }
    if (applied.status === "first_confirmation_pending") {
      return {
        status: "first_confirmation_pending",
        shopifyGid: input.shopifyGid,
        reason: applied.reason,
      };
    }
    return {
      status: "incomplete",
      shopifyGid: input.shopifyGid,
      reason: applied.reason,
    };
  } catch (error) {
    await input.db.$transaction((tx) =>
      abandonActiveObservation(asApplyDb(tx), {
        shopId: input.shopId,
        token: handle.token,
        requestGen: handle.requestGen,
        failureCode:
          error instanceof Error ? error.name : "order_facts_sync_error",
      }),
    ).catch(() => undefined);
    throw error;
  }
}

export { nominatedImportReceipt } from "./import-receipt-binding";

/**
 * The receipt of one order written by one job. A second write under the same
 * receipt is answered "already applied" and writes nothing.
 *
 * `listedUpdatedAt` is the order's `updatedAt` as the job's listing gave it.
 * With it the receipt stands for that state of the order only: when a job
 * lists the order again after Shopify changed it, the change is written.
 */
export function nominatedReceipt(input: {
  durableJobId: string;
  shopifyGid: string;
  sourceJobType: string;
  fenceGeneration?: bigint;
  listedUpdatedAt?: string;
}): OrderApplyReceiptInput {
  const key = `${input.sourceJobType}:${input.durableJobId}:${input.shopifyGid}`;
  const applicationKey =
    input.listedUpdatedAt === undefined
      ? key
      : `${key}:${input.listedUpdatedAt}`;
  const digest = createHash("sha256")
    .update(`${applicationKey}:${input.fenceGeneration ?? ""}`)
    .digest("hex");
  return {
    applicationKey,
    sourceJobType: input.sourceJobType,
    rootDurableJobId: input.durableJobId,
    applyingDurableJobId: input.durableJobId,
    payloadDigest: digest,
  };
}

export async function applyBulkAssembledOrder(input: {
  db: OrderFactsTxnHost;
  shopId: string;
  snapshot: OrderSnapshot;
  fenceGeneration: bigint;
  epochId: string;
  observedAt: Date;
  accessScopeSnapshot: readonly string[];
  receipt: OrderApplyReceiptInput;
  requestedCanonicalIdentitiesPerTransaction?: number;
  configuredWorstCaseConcurrentCanonicalTransactions?: number;
  nestedRefunds?: import("../apply/types").RefundSnapshot[];
}): Promise<NominatedApplyResult> {
  const observation: FullSyncOrderObservation = {
    observationKind: "full_sync",
    fenceGeneration: input.fenceGeneration,
    epochId: input.epochId,
    identity: {
      shopId: input.shopId,
      resourceKind: "Order",
      shopifyGid: input.snapshot.shopifyGid,
    },
    existenceKind: "LIVE_FULL_SYNC_PRESENT",
    existenceObservedAt: input.observedAt,
    sourceKind: "FULL_SYNC",
    accessScopeSnapshot: input.accessScopeSnapshot,
    snapshotComplete: true,
    order: input.snapshot,
    nestedRefunds: input.nestedRefunds ?? [],
  };
  const applied = await applyCanonicalAndLegacy({
    db: input.db,
    shopId: input.shopId,
    observation,
    receipt: input.receipt,
    topic: "orders/updated",
    projection: { id: input.snapshot.shopifyGid },
    requestedCanonicalIdentitiesPerTransaction:
      input.requestedCanonicalIdentitiesPerTransaction,
    configuredWorstCaseConcurrentCanonicalTransactions:
      input.configuredWorstCaseConcurrentCanonicalTransactions,
  });
  if (applied.status === "already_applied") {
    return { status: "already_applied", shopifyGid: input.snapshot.shopifyGid };
  }
  if (applied.status === "applied") {
    return { status: "applied", shopifyGid: input.snapshot.shopifyGid };
  }
  if (applied.status === "first_confirmation_pending") {
    return {
      status: "first_confirmation_pending",
      shopifyGid: input.snapshot.shopifyGid,
      reason: applied.reason,
    };
  }
  return {
    status: "incomplete",
    shopifyGid: input.snapshot.shopifyGid,
    reason: applied.reason,
  };
}
