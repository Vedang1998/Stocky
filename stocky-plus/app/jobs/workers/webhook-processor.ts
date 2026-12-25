import { DelayedError, type Job } from "bullmq";
import { randomUUID } from "node:crypto";
import { unauthenticated } from "../../shopify.server";
import type { WebhookJobData } from "../queue.server";
import {
  resolveTenantJobContext,
  TENANT_JOB_ENVELOPE_VERSION,
  type TenantJobContext,
} from "../../tenant/job-envelope.server";
import {
  resolveTenantJobContextV2,
  TENANT_JOB_ENVELOPE_V2_VERSION,
} from "../../sync/envelope-v2.server";
import {
  resolveTenantJobContextV3,
  TENANT_JOB_ENVELOPE_V3_VERSION,
} from "../../sync/envelope-v3.server";
import { applyWithApplicationReceipt } from "../../sync/application-receipt.server";
import { finalizeApplicationAfterRollback } from "../../sync/application-finalize.server";
import {
  APPLICATION_ALREADY_APPLIED,
  APPLICATION_DIGEST_CONFLICT,
  APPLICATION_OUTCOME_UNCERTAIN,
  resolveApplicationKey,
} from "../../sync/execution-strategy.server";
import { getControlPlanePrisma } from "../../sync/control-plane-db.server";
import {
  claimAttempt,
  completeAttemptFail,
  completeAttemptRetry,
  completeAttemptSuccess,
} from "../../sync/lifecycle.server";
import { SyncControlPlaneError } from "../../sync/errors";
import type { TenantDb } from "../../tenant/tenant-db.server";
import { TenantAuthorityError } from "../../tenant/errors";
import { ExportUnavailableError } from "../../lib/catalog-facts/ingest/export-unavailable";
import { keepAttemptLease } from "./attempt-lease";
import type { FailedPass } from "./job-log";
import { requestCatalogDiagnostics } from "./catalog-facts/diagnostic-requests";
import {
  CATALOG_REFETCH_LEASE_MS,
  CatalogFactNotStoredError,
  applyCatalogFactWebhookRefetch,
  catalogRefetchApplicationDigest,
  catalogRefetchRetryDelayMs,
  isCatalogFactAtomicWebhookTopic,
  resolveCatalogWebhookIdentity,
} from "./catalog-facts/resource-refetch";
import {
  runCatalogFactsSyncStep,
  runInventoryStateReconcileStep,
} from "./catalog-facts/catalog-sync";
import { assertCanonicalWriterCapacityAtStartup } from "./catalog-facts/capacity";
import { signalBulkOperationContinuation } from "./catalog-facts/bulk-finish";
import {
  isOrderFactsWebhookTopic,
  processOrderFactsWebhookJob,
} from "../../lib/order-facts/sync";
import {
  ORDER_FACTS_DIRECT_LEASE_MS,
  ORDER_FACTS_FIRST_CONFIRMATION_RETRY_MS,
  ORDER_FACTS_OBSERVATION_WAIT_REASON,
  ORDER_FACTS_OBSERVATION_WAIT_FREE_RETRIES,
  ORDER_FACTS_OBSERVATION_WAIT_WEBHOOK_RETRY_MS,
} from "../../lib/order-facts/sync/constants";
import type { OrderFactsMerchantHost } from "../../lib/order-facts/sync/types";
import {
  runOrderFactsHistoryJob,
  runOrderFactsReconcileJob,
  runOrderFactsSyncJob,
} from "./order-facts/sync-jobs";

function startOfDay(date: Date): Date {
  const d = new Date(date);
  d.setHours(0, 0, 0, 0);
  return d;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function expandBomSale(
  db: OrderFactsMerchantHost,
  bundleVariantId: string,
  quantitySold: number,
) {
  const components = await db.bomComponent.findMany({
    where: { bundleVariantId },
  });
  return components.map(
    (component: {
      componentVariantId: string;
      quantity: { toString(): string } | number;
    }) => ({
      componentVariantId: component.componentVariantId,
      quantityToDecrement: Number(component.quantity) * quantitySold,
    }),
  );
}

async function handleOrderCreate(
  db: OrderFactsMerchantHost,
  payload: Record<string, unknown>,
) {
  const shop = db.authority.myshopifyDomain;
  const order = payload as {
    id: number;
    line_items?: Array<{
      variant_id: number | null;
      quantity: number;
      price: string;
      location_id?: number | null;
    }>;
  };

  const today = startOfDay(new Date());
  const locationId = "default";

  for (const item of order.line_items ?? []) {
    if (!item.variant_id) continue;
    const variantGid = `gid://shopify/ProductVariant/${item.variant_id}`;

    await db.salesDailyAggregate.upsert({
      where: {
        shop_shopifyVariantId_locationId_date: {
          shop,
          shopifyVariantId: variantGid,
          locationId,
          date: today,
        },
      },
      create: {
        shop,
        shopifyVariantId: variantGid,
        locationId,
        date: today,
        unitsSold: item.quantity,
        revenue: parseFloat(item.price) * item.quantity,
      },
      update: {
        unitsSold: { increment: item.quantity },
        revenue: { increment: parseFloat(item.price) * item.quantity },
      },
    });

    const bomComponents = await expandBomSale(db, variantGid, item.quantity);
    if (bomComponents.length > 0) {
      for (const comp of bomComponents) {
        await db.salesDailyAggregate.upsert({
          where: {
            shop_shopifyVariantId_locationId_date: {
              shop,
              shopifyVariantId: comp.componentVariantId,
              locationId,
              date: today,
            },
          },
          create: {
            shop,
            shopifyVariantId: comp.componentVariantId,
            locationId,
            date: today,
            unitsSold: comp.quantityToDecrement,
            revenue: 0,
          },
          update: {
            unitsSold: { increment: comp.quantityToDecrement },
          },
        });
      }
    }
  }
}

async function handleOrderCancelled(
  db: OrderFactsMerchantHost,
  payload: Record<string, unknown>,
) {
  const shop = db.authority.myshopifyDomain;
  const order = payload as {
    line_items?: Array<{
      variant_id: number | null;
      quantity: number;
      price: string;
    }>;
  };

  const today = startOfDay(new Date());
  const locationId = "default";

  for (const item of order.line_items ?? []) {
    if (!item.variant_id) continue;
    const variantGid = `gid://shopify/ProductVariant/${item.variant_id}`;

    const existing = await db.salesDailyAggregate.findUnique({
      where: {
        shop_shopifyVariantId_locationId_date: {
          shop,
          shopifyVariantId: variantGid,
          locationId,
          date: today,
        },
      },
    });

    if (existing) {
      await db.salesDailyAggregate.update({
        where: { id: existing.id },
        data: {
          unitsSold: Math.max(0, existing.unitsSold - item.quantity),
          revenue: Math.max(
            0,
            Number(existing.revenue) - parseFloat(item.price) * item.quantity,
          ),
        },
      });
    }
  }
}

async function handleRefundCreate(
  db: OrderFactsMerchantHost,
  payload: Record<string, unknown>,
) {
  const shop = db.authority.myshopifyDomain;
  const refund = payload as {
    refund_line_items?: Array<{
      line_item?: {
        variant_id: number | null;
        quantity: number;
        price: string;
      };
      quantity: number;
    }>;
  };

  const today = startOfDay(new Date());
  const locationId = "default";

  for (const item of refund.refund_line_items ?? []) {
    const lineItem = item.line_item;
    if (!lineItem?.variant_id) continue;
    const variantGid = `gid://shopify/ProductVariant/${lineItem.variant_id}`;
    const qty = item.quantity;

    const existing = await db.salesDailyAggregate.findUnique({
      where: {
        shop_shopifyVariantId_locationId_date: {
          shop,
          shopifyVariantId: variantGid,
          locationId,
          date: today,
        },
      },
    });

    if (existing) {
      await db.salesDailyAggregate.update({
        where: { id: existing.id },
        data: {
          unitsSold: Math.max(0, existing.unitsSold - qty),
          revenue: Math.max(
            0,
            Number(existing.revenue) - parseFloat(lineItem.price) * qty,
          ),
        },
      });
    }
  }
}

/** How long a delivery that arrived before its dispatch was recorded waits between tries. */
export const DISPATCH_ACK_RETRY_MS = 500;
/**
 * How long such a delivery keeps waiting. It covers a dispatcher that stalls
 * or dies between queueing and recording: its lease (30 s) expires, the next
 * dispatcher run finds this delivery still queued and records it.
 */
export const DISPATCH_ACK_WAIT_MS = 2 * 60_000;

/**
 * Claim the attempt for a dispatched delivery. The dispatcher queues a
 * dispatch before it records it as enqueued, so a worker can pick it up a
 * moment early (#122). Dispatches are delivered once, so failing that
 * delivery would strand the job: it goes back to the queue for a short wait
 * instead.
 */
async function claimDispatchedAttempt(
  job: Job,
  token: string | undefined,
  input: Parameters<typeof claimAttempt>[0],
) {
  try {
    return await claimAttempt(input);
  } catch (error) {
    if (
      error instanceof SyncControlPlaneError &&
      error.code === "dispatch_not_acknowledged" &&
      token &&
      Date.now() - job.timestamp < DISPATCH_ACK_WAIT_MS
    ) {
      console.warn(
        `Delivery ${job.id} arrived before its dispatch was recorded; trying again in ${DISPATCH_ACK_RETRY_MS}ms`,
      );
      await job.moveToDelayed(Date.now() + DISPATCH_ACK_RETRY_MS, token);
      throw new DelayedError();
    }
    throw error;
  }
}

async function requireJobContext(
  rawTenant: unknown,
  options?: { payloadShop?: string; expectedJobNameOrTopic?: string },
): Promise<TenantJobContext> {
  return resolveTenantJobContext(rawTenant, options);
}

async function assertShopProcessingEnabled(shopId: string): Promise<void> {
  const shop = await getControlPlanePrisma().shop.findUnique({
    where: { id: shopId },
    select: { processingEnabled: true },
  });
  if (!shop?.processingEnabled) {
    throw new SyncControlPlaneError(
      "shop_processing_disabled",
      "Shop processing is disabled — worker fails closed",
    );
  }
}

async function runLegacyWebhookHandler(
  topic: string,
  db: OrderFactsMerchantHost,
  payload: Record<string, unknown>,
): Promise<void> {
  switch (topic) {
    case "orders/create":
      await handleOrderCreate(db, payload);
      break;
    case "orders/cancelled":
      await handleOrderCancelled(db, payload);
      break;
    case "refunds/create":
      await handleRefundCreate(db, payload);
      break;
    default:
      throw new SyncControlPlaneError(
        "topic_unsupported",
        `Legacy webhook handler does not own topic: ${topic}`,
      );
  }
}

type OrderFactsRetryClassification =
  | "first_confirmation_pending"
  | "observation_wait"
  | "incomplete";

/**
 * How the worker retries an order webhook job that could not finish yet.
 * A job held back by another job's open read of the same order waits past
 * that read's lease. When Shopify did not give the order, the delay doubles as
 * for any other error, so the attempts last for hours, not for minutes.
 */
function orderFactsRetryPlan(retry: {
  reason: string;
  classification: OrderFactsRetryClassification;
}) {
  const waitingOnObservation = retry.classification === "observation_wait";
  return {
    errorCode: `order_facts_${retry.classification}`,
    failureSummary: retry.reason,
    backoffMs: {
      observation_wait: ORDER_FACTS_OBSERVATION_WAIT_WEBHOOK_RETRY_MS,
      first_confirmation_pending: ORDER_FACTS_FIRST_CONFIRMATION_RETRY_MS,
      incomplete: undefined,
    }[retry.classification],
    retryClassification: retry.classification,
    // Being held back is not a failure of this job, so it does not cost one
    // of its few attempts, up to a limit.
    freeRetryLimit: waitingOnObservation
      ? ORDER_FACTS_OBSERVATION_WAIT_FREE_RETRIES
      : undefined,
  };
}

/** A wait for another job, or for the second confirmation, is not a failure. */
function failedUnlessWaiting(retry: {
  reason: string;
  classification: OrderFactsRetryClassification;
}): FailedPass | undefined {
  return retry.classification === "incomplete"
    ? { failed: retry.reason }
    : undefined;
}

async function applyOrderFactsWebhookIfOwned(input: {
  topic: string;
  ctx: TenantJobContext | { tenant: { shopId: string; myshopifyDomain: string }; db: TenantDb };
  durable: {
    id: string;
    shopId: string;
    jobType: string;
    payloadDigest: string;
    payloadSchemaVersion: string;
    sanitizedPayload: unknown;
    causationId: string | null;
    correlationId: string | null;
    webhookDeliveryId: string | null;
    createdAt: Date;
  };
  attemptId: string;
  handlerPayload: Record<string, unknown>;
  applicationKey: string;
}): Promise<
  | { handled: false }
  | {
      handled: true;
      applicationStatus: string;
      retry?: { reason: string; classification: OrderFactsRetryClassification };
      fail?: { code: string; reason: string };
    }
> {
  if (!isOrderFactsWebhookTopic(input.topic)) {
    return { handled: false };
  }
  const writerConfig = await assertCanonicalWriterCapacityAtStartup();
  const { admin } = await unauthenticated.admin(
    input.ctx.tenant.myshopifyDomain,
  );
  const result = await processOrderFactsWebhookJob({
    db: input.ctx.db,
    admin,
    shop: {
      id: input.ctx.tenant.shopId,
      myshopifyDomain: input.ctx.tenant.myshopifyDomain,
    },
    work: {
      shopId: input.durable.shopId,
      topic: input.topic,
      payloadSchemaVersion: input.durable.payloadSchemaVersion,
      projection: input.handlerPayload,
      applicationKey: input.applicationKey,
      payloadDigest: input.durable.payloadDigest,
      sourceJobType: input.durable.jobType,
      rootDurableJobId: input.durable.causationId ?? input.durable.id,
      applyingDurableJobId: input.durable.id,
      durableJobId: input.durable.id,
      jobAttemptId: input.attemptId,
      correlationId: input.durable.correlationId,
      receivedAt: input.durable.createdAt,
      leaseDurationMs: ORDER_FACTS_DIRECT_LEASE_MS,
    },
    runLegacy: runLegacyWebhookHandler,
    requestedCanonicalIdentitiesPerTransaction:
      writerConfig.effectiveCanonicalIdentitiesPerTransaction,
    configuredWorstCaseConcurrentCanonicalTransactions:
      writerConfig.configuredWorstCaseConcurrentCanonicalTransactions,
  });
  if (
    result.status === "incomplete" ||
    result.status === "first_confirmation_pending"
  ) {
    return {
      handled: true,
      applicationStatus: result.status,
      retry: {
        reason: result.reason,
        classification:
          result.status === "first_confirmation_pending"
            ? "first_confirmation_pending"
            : result.reason === ORDER_FACTS_OBSERVATION_WAIT_REASON
              ? "observation_wait"
              : "incomplete",
      },
    };
  }
  if (result.status === "blocked") {
    return {
      handled: true,
      applicationStatus: result.status,
      fail: {
        code:
          result.reason === "scope_continuity_denies_absence"
            ? "order_facts_scope_continuity"
            : "order_facts_blocked",
        reason: result.reason,
      },
    };
  }
  return { handled: true, applicationStatus: result.status };
}

/**
 * Process a webhook BullMQ job with exactly-once merchant application (F-PR4-01)
 * and envelope/dispatch identity assertions (F-PR4-16).
 */
export async function processWebhookJob(
  job: Job<WebhookJobData>,
  token?: string,
): Promise<FailedPass | void> {
  const { topic, payload, payloadShop, tenant: envelope } = job.data;
  const workerId = `webhook-worker:${process.pid}:${randomUUID().slice(0, 8)}`;

  if (!isRecord(envelope)) {
    throw new TenantAuthorityError(
      "missing_envelope",
      "Webhook job missing tenant envelope",
    );
  }

  if (envelope.schemaVersion === TENANT_JOB_ENVELOPE_V3_VERSION) {
    const durableJobId =
      job.data.durableJobId ??
      (typeof envelope.durableJobId === "string"
        ? envelope.durableJobId
        : null);
    if (!durableJobId) {
      throw new SyncControlPlaneError(
        "job_not_found",
        "v3 webhook job missing durableJobId",
      );
    }

    const durable = await getControlPlanePrisma().durableJob.findUnique({
      where: { id: durableJobId },
    });
    if (!durable) {
      throw new SyncControlPlaneError("job_not_found", "DurableJob not found");
    }

    await assertShopProcessingEnabled(durable.shopId);

    const bullmqJobId = String(job.id ?? job.data.queueJobId ?? "");
    const ctx = await resolveTenantJobContextV3(envelope, {
      payloadShop,
      expectedJobNameOrTopic: topic,
      expectedDurableJobId: durable.id,
      expectedPayloadDigest: durable.payloadDigest,
      expectedQueueJobId: job.data.queueJobId ?? bullmqJobId,
      expectedDispatchId: job.data.dispatchId,
      expectedDispatchSequence: job.data.dispatchSequence,
    });

    // F-PR4-16 — explicit identity assertions before merchant access.
    if (durable.shopId !== ctx.envelope.shopId) {
      throw new SyncControlPlaneError(
        "envelope_shop_mismatch",
        "durable.shopId !== envelope.shopId",
      );
    }
    if (durable.payloadDigest !== ctx.envelope.payloadDigest) {
      throw new SyncControlPlaneError(
        "payload_digest_mismatch",
        "durable.payloadDigest !== envelope.payloadDigest",
      );
    }
    if (durable.id !== ctx.envelope.durableJobId) {
      throw new SyncControlPlaneError(
        "envelope_durable_job_mismatch",
        "durable.id !== envelope.durableJobId",
      );
    }
    if (
      job.data.queueJobId &&
      job.data.queueJobId !== ctx.envelope.queueJobId
    ) {
      throw new SyncControlPlaneError(
        "envelope_queue_job_mismatch",
        "dispatch queueJobId does not match envelope",
      );
    }
    if (bullmqJobId && bullmqJobId !== ctx.envelope.queueJobId) {
      throw new SyncControlPlaneError(
        "envelope_queue_job_mismatch",
        "BullMQ job ID does not match envelope queueJobId",
      );
    }

    if (durable.state === "CANCELLED") {
      throw new SyncControlPlaneError(
        "illegal_job_transition",
        "DurableJob was cancelled",
      );
    }

    if (durable.state === "SUCCEEDED" || durable.state === "DEAD_LETTERED") {
      // A late copy of a delivery whose job has already finished. There is
      // nothing left to run, and failing it would only invite the queue to
      // deliver it again.
      console.warn(
        `Dropped ${topic} delivery ${bullmqJobId}: durable job ${durable.id} is already ${durable.state}`,
      );
      return;
    }

    const { attempt } = await claimDispatchedAttempt(job, token, {
      durableJobId: durable.id,
      shopId: durable.shopId,
      workerId,
      jobDispatchId: job.data.dispatchId ?? ctx.envelope.dispatchId,
    });

    if (!durable.webhookDeliveryId) {
      await completeAttemptFail({
        durableJobId: durable.id,
        shopId: durable.shopId,
        attemptId: attempt.id,
        errorCode: APPLICATION_OUTCOME_UNCERTAIN,
        failureSummary:
          "Webhook job missing webhookDeliveryId for application key",
      });
      throw new SyncControlPlaneError(
        APPLICATION_OUTCOME_UNCERTAIN,
        "Webhook job missing webhookDeliveryId for application key",
      );
    }

    const applicationKey = resolveApplicationKey({
      jobType: durable.jobType,
      webhookDeliveryId: durable.webhookDeliveryId,
      idempotencyKey: durable.idempotencyKey,
    });
    let expectedApplicationDigest = durable.payloadDigest;
    const lease = keepAttemptLease({
      attemptId: attempt.id,
      shopId: durable.shopId,
      workerId,
    });

    try {
      const handlerPayload =
        (durable.sanitizedPayload as Record<string, unknown>) ?? payload;

      if (topic === "bulk_operations/finish") {
        const signaled = await signalBulkOperationContinuation({
          shopId: durable.shopId,
          payload: handlerPayload,
        });
        await completeAttemptSuccess({
          durableJobId: durable.id,
          shopId: durable.shopId,
          attemptId: attempt.id,
          workerId,
          resultMetadata: {
            controlStatus: signaled.signaled ? "signaled" : "unmatched",
          },
        });
        return;
      }

      if (isCatalogFactAtomicWebhookTopic(topic)) {
        const { admin } = await unauthenticated.admin(
          ctx.tenant.myshopifyDomain,
        );
        const writerConfig = await assertCanonicalWriterCapacityAtStartup();
        const identity = resolveCatalogWebhookIdentity(
          durable.shopId,
          topic,
          handlerPayload,
        );
        expectedApplicationDigest = catalogRefetchApplicationDigest({
          applyingDurableJobId: durable.id,
          topic,
          shopId: durable.shopId,
          resolvedIdentities: [identity],
        });
        const result = await applyCatalogFactWebhookRefetch({
          authority: ctx.tenant,
          admin,
          topic,
          payload: handlerPayload,
          durableJobId: durable.id,
          rootDurableJobId: durable.causationId ?? durable.id,
          attemptId: attempt.id,
          correlationId: durable.correlationId,
          signalDeliveryId: durable.webhookDeliveryId,
          signalReceivedAt: durable.createdAt,
          applicationKey,
          applicationPayloadDigest: expectedApplicationDigest,
          leaseDurationMs: CATALOG_REFETCH_LEASE_MS,
          canonicalBatchSize:
            writerConfig.effectiveCanonicalIdentitiesPerTransaction,
          configuredWorstCaseConcurrentCanonicalTransactions:
            writerConfig.configuredWorstCaseConcurrentCanonicalTransactions,
          refreshDiagnostics: requestCatalogDiagnostics,
        });
        await completeAttemptSuccess({
          durableJobId: durable.id,
          shopId: durable.shopId,
          attemptId: attempt.id,
          workerId,
          resultMetadata: result,
        });
        return;
      }

      const orderFacts = await applyOrderFactsWebhookIfOwned({
        topic,
        ctx,
        durable,
        attemptId: attempt.id,
        handlerPayload,
        applicationKey,
      });
      if (orderFacts.handled) {
        if (orderFacts.retry) {
          await completeAttemptRetry({
            durableJobId: durable.id,
            shopId: durable.shopId,
            attemptId: attempt.id,
            workerId,
            ...orderFactsRetryPlan(orderFacts.retry),
          });
          return failedUnlessWaiting(orderFacts.retry);
        }
        if (orderFacts.fail) {
          await completeAttemptFail({
            durableJobId: durable.id,
            shopId: durable.shopId,
            attemptId: attempt.id,
            errorCode: orderFacts.fail.code,
            failureSummary: orderFacts.fail.reason,
          });
          return { failed: orderFacts.fail.reason };
        }
        await completeAttemptSuccess({
          durableJobId: durable.id,
          shopId: durable.shopId,
          attemptId: attempt.id,
          workerId,
          resultMetadata: { applicationStatus: orderFacts.applicationStatus },
        });
        return;
      }

      // Atomic merchant application: all writes + receipt in one tenant tx.
      const applyResult = await ctx.db.$transaction(async (tx) => {
        return applyWithApplicationReceipt(
          tx,
          {
            applicationKey,
            sourceJobType: durable.jobType,
            rootDurableJobId: durable.causationId ?? durable.id,
            applyingDurableJobId: durable.id,
            payloadDigest: durable.payloadDigest,
          },
          async (tdb) => {
            await runLegacyWebhookHandler(topic, tdb, handlerPayload);
            return { applied: true as const };
          },
        );
      });

      await completeAttemptSuccess({
        durableJobId: durable.id,
        shopId: durable.shopId,
        attemptId: attempt.id,
        workerId,
        resultMetadata: { applicationStatus: applyResult.status },
      });
    } catch (err) {
      if (
        err instanceof SyncControlPlaneError &&
        (err.code === APPLICATION_ALREADY_APPLIED ||
          err.code === APPLICATION_DIGEST_CONFLICT ||
          err.code === APPLICATION_OUTCOME_UNCERTAIN)
      ) {
        // NEW-PR4-SC01: never finalize SUCCEEDED from the error code alone.
        // Merchant tx has rolled back; verify receipt in a new tenant transaction.
        const ended = await finalizeApplicationAfterRollback({
          db: ctx.db,
          applicationKey,
          expectedPayloadDigest: expectedApplicationDigest,
          durableJobId: durable.id,
          shopId: durable.shopId,
          attemptId: attempt.id,
          workerId,
        });
        return ended.outcome === "dead_lettered"
          ? { failed: ended.errorCode }
          : undefined;
      }

      const message = err instanceof Error ? err.message : String(err);
      const retryable =
        !(err instanceof SyncControlPlaneError) &&
        !(err instanceof TenantAuthorityError);
      if (retryable) {
        await completeAttemptRetry({
          durableJobId: durable.id,
          shopId: durable.shopId,
          attemptId: attempt.id,
          workerId,
          errorCode:
            err instanceof CatalogFactNotStoredError
              ? err.code
              : "processor_error",
          failureSummary: message,
          backoffMs: isCatalogFactAtomicWebhookTopic(topic)
            ? catalogRefetchRetryDelayMs(attempt.attemptNumber)
            : undefined,
        });
      } else {
        await completeAttemptFail({
          durableJobId: durable.id,
          shopId: durable.shopId,
          attemptId: attempt.id,
          errorCode:
            err instanceof SyncControlPlaneError
              ? err.code
              : "non_retryable_processor_error",
          failureSummary: message,
        });
      }
      throw err;
    } finally {
      lease.release();
    }
    return;
  }

  if (envelope.schemaVersion === TENANT_JOB_ENVELOPE_V2_VERSION) {
    // NEW-PR4-C04: v2 may execute only with durable identity sufficient for
    // the same application receipt as v3. Missing webhookDeliveryId → fail closed
    // on the control plane BEFORE opening a merchant-domain tenant transaction.
    const durableJobId =
      job.data.durableJobId ??
      (typeof envelope.durableJobId === "string"
        ? envelope.durableJobId
        : null);
    if (!durableJobId) {
      throw new SyncControlPlaneError(
        "job_not_found",
        "v2 webhook job missing durableJobId",
      );
    }

    const durable = await getControlPlanePrisma().durableJob.findUnique({
      where: { id: durableJobId },
    });
    if (!durable) {
      throw new SyncControlPlaneError("job_not_found", "DurableJob not found");
    }

    await assertShopProcessingEnabled(durable.shopId);

    if (durable.state === "CANCELLED") {
      throw new SyncControlPlaneError(
        "illegal_job_transition",
        "DurableJob was cancelled",
      );
    }

    // Fail closed without resolveTenantJobContextV2 / createTenantDb when the
    // durable webhook identity required for SyncApplicationReceipt is absent.
    if (!durable.webhookDeliveryId) {
      const { attempt } = await claimAttempt({
        durableJobId: durable.id,
        shopId: durable.shopId,
        workerId,
      });
      await completeAttemptFail({
        durableJobId: durable.id,
        shopId: durable.shopId,
        attemptId: attempt.id,
        errorCode: APPLICATION_OUTCOME_UNCERTAIN,
        failureSummary:
          "v2 webhook missing webhookDeliveryId — refuse merchant write outside receipt",
      });
      throw new SyncControlPlaneError(
        APPLICATION_OUTCOME_UNCERTAIN,
        "v2 webhook missing webhookDeliveryId",
      );
    }

    const ctx = await resolveTenantJobContextV2(envelope, {
      payloadShop,
      expectedJobNameOrTopic: topic,
      expectedDurableJobId: durable.id,
      expectedPayloadDigest: durable.payloadDigest,
    });

    if (durable.shopId !== ctx.envelope.shopId) {
      throw new SyncControlPlaneError(
        "envelope_shop_mismatch",
        "durable.shopId !== envelope.shopId",
      );
    }

    const { attempt } = await claimAttempt({
      durableJobId: durable.id,
      shopId: durable.shopId,
      workerId,
    });

    const applicationKey = resolveApplicationKey({
      jobType: durable.jobType,
      webhookDeliveryId: durable.webhookDeliveryId,
      idempotencyKey: durable.idempotencyKey,
    });
    const lease = keepAttemptLease({
      attemptId: attempt.id,
      shopId: durable.shopId,
      workerId,
    });

    try {
      const handlerPayload =
        (durable.sanitizedPayload as Record<string, unknown>) ?? payload;
      const orderFacts = await applyOrderFactsWebhookIfOwned({
        topic,
        ctx,
        durable,
        attemptId: attempt.id,
        handlerPayload,
        applicationKey,
      });
      if (orderFacts.handled) {
        if (orderFacts.retry) {
          await completeAttemptRetry({
            durableJobId: durable.id,
            shopId: durable.shopId,
            attemptId: attempt.id,
            workerId,
            ...orderFactsRetryPlan(orderFacts.retry),
          });
          return failedUnlessWaiting(orderFacts.retry);
        }
        if (orderFacts.fail) {
          await completeAttemptFail({
            durableJobId: durable.id,
            shopId: durable.shopId,
            attemptId: attempt.id,
            errorCode: orderFacts.fail.code,
            failureSummary: orderFacts.fail.reason,
          });
          return { failed: orderFacts.fail.reason };
        }
        await completeAttemptSuccess({
          durableJobId: durable.id,
          shopId: durable.shopId,
          attemptId: attempt.id,
          workerId,
          resultMetadata: { applicationStatus: orderFacts.applicationStatus },
        });
        return;
      }
      await ctx.db.$transaction(async (tx) => {
        await applyWithApplicationReceipt(
          tx,
          {
            applicationKey,
            sourceJobType: durable.jobType,
            rootDurableJobId: durable.causationId ?? durable.id,
            applyingDurableJobId: durable.id,
            payloadDigest: durable.payloadDigest,
          },
          async (tdb) => {
            await runLegacyWebhookHandler(topic, tdb, handlerPayload);
            return { applied: true as const };
          },
        );
      });
      await completeAttemptSuccess({
        durableJobId: durable.id,
        shopId: durable.shopId,
        attemptId: attempt.id,
        workerId,
        resultMetadata: { applicationStatus: "applied" },
      });
    } catch (err) {
      if (
        err instanceof SyncControlPlaneError &&
        (err.code === APPLICATION_ALREADY_APPLIED ||
          err.code === APPLICATION_DIGEST_CONFLICT ||
          err.code === APPLICATION_OUTCOME_UNCERTAIN)
      ) {
        // NEW-PR4-SC01: align v2 with v3 — verify receipt after rollback.
        const ended = await finalizeApplicationAfterRollback({
          db: ctx.db,
          applicationKey,
          expectedPayloadDigest: durable.payloadDigest,
          durableJobId: durable.id,
          shopId: durable.shopId,
          attemptId: attempt.id,
          workerId,
        });
        return ended.outcome === "dead_lettered"
          ? { failed: ended.errorCode }
          : undefined;
      }
      const message = err instanceof Error ? err.message : String(err);
      const retryable =
        !(err instanceof SyncControlPlaneError) &&
        !(err instanceof TenantAuthorityError);
      if (retryable) {
        await completeAttemptRetry({
          durableJobId: durable.id,
          shopId: durable.shopId,
          attemptId: attempt.id,
          workerId,
          errorCode: "processor_error",
          failureSummary: message,
        });
      } else {
        await completeAttemptFail({
          durableJobId: durable.id,
          shopId: durable.shopId,
          attemptId: attempt.id,
          errorCode:
            err instanceof SyncControlPlaneError
              ? err.code
              : "non_retryable_processor_error",
          failureSummary: message,
        });
      }
      throw err;
    } finally {
      lease.release();
    }
    return;
  }

  // NEW-PR4-C04: v1 must not call merchant-domain handlers. Fail closed.
  const v1Schema = (envelope as { schemaVersion?: string }).schemaVersion;
  if (v1Schema === TENANT_JOB_ENVELOPE_VERSION) {
    throw new SyncControlPlaneError(
      "legacy_envelope_unsupported",
      "tenant-job-envelope-v1 cannot apply merchant writes; drain or migrate queues before enabling processing",
    );
  }

  throw new TenantAuthorityError(
    "unknown_envelope_version",
    `Unsupported envelope version: ${String(v1Schema)}`,
  );
}

export async function processCronJob(
  job: Job,
  token?: string,
): Promise<FailedPass | void> {
  const workerId = `cron-worker:${process.pid}:${randomUUID().slice(0, 8)}`;

  const data = job.data as {
    tenant?: unknown;
    durableJobId?: string;
    dispatchId?: string;
    dispatchSequence?: number;
    queueJobId?: string;
  };

  if (
    job.name === "catalog-sync" ||
    job.name === "inventory-state-reconcile" ||
    job.name === "order-facts-sync" ||
    job.name === "order-facts-reconcile" ||
    job.name === "order-facts-history"
  ) {
    if (!isRecord(data.tenant)) {
      throw new TenantAuthorityError(
        "missing_envelope",
        "Cron job missing tenant envelope",
      );
    }

    const isV3 = data.tenant.schemaVersion === TENANT_JOB_ENVELOPE_V3_VERSION;
    const isV2 = data.tenant.schemaVersion === TENANT_JOB_ENVELOPE_V2_VERSION;

    if (isV3 || isV2) {
      const durableJobId =
        data.durableJobId ??
        (typeof data.tenant.durableJobId === "string"
          ? data.tenant.durableJobId
          : null);
      if (!durableJobId) {
        throw new SyncControlPlaneError(
          "job_not_found",
          "cron job missing durableJobId",
        );
      }
      const durable = await getControlPlanePrisma().durableJob.findUnique({
        where: { id: durableJobId },
      });
      if (!durable) {
        throw new SyncControlPlaneError(
          "job_not_found",
          "DurableJob not found",
        );
      }
      await assertShopProcessingEnabled(durable.shopId);

      const ctx = isV3
        ? await resolveTenantJobContextV3(data.tenant, {
            expectedJobNameOrTopic: job.name,
            expectedDurableJobId: durable.id,
            expectedPayloadDigest: durable.payloadDigest,
            expectedQueueJobId: data.queueJobId ?? String(job.id ?? ""),
            expectedDispatchId: data.dispatchId,
            expectedDispatchSequence: data.dispatchSequence,
          })
        : await resolveTenantJobContextV2(data.tenant, {
            expectedJobNameOrTopic: job.name,
            expectedDurableJobId: durable.id,
            expectedPayloadDigest: durable.payloadDigest,
          });

      if (durable.shopId !== ctx.envelope.shopId) {
        throw new SyncControlPlaneError(
          "envelope_shop_mismatch",
          "durable.shopId !== envelope.shopId",
        );
      }

      const { attempt, job: claimedJob } = await claimDispatchedAttempt(
        job,
        token,
        {
          durableJobId: durable.id,
          shopId: durable.shopId,
          workerId,
          jobDispatchId: data.dispatchId,
        },
      );

      const lease = keepAttemptLease({
        attemptId: attempt.id,
        shopId: durable.shopId,
        workerId,
      });
      try {
        if (
          job.name === "catalog-sync" &&
          durable.payloadSchemaVersion !== "catalog-facts-v1"
        ) {
          await completeAttemptFail({
            durableJobId: durable.id,
            shopId: durable.shopId,
            attemptId: attempt.id,
            errorCode: "LEGACY_CATALOG_SYNC_V1_DISABLED",
            failureSummary:
              "catalog-sync-v1 is disabled after the canonical PR5-F3 cutover",
          });
          return { failed: "LEGACY_CATALOG_SYNC_V1_DISABLED" };
        }

        if (
          job.name !== "catalog-sync" &&
          job.name !== "inventory-state-reconcile" &&
          job.name !== "order-facts-sync" &&
          job.name !== "order-facts-reconcile" &&
          job.name !== "order-facts-history"
        ) {
          throw new SyncControlPlaneError(
            "job_type_unsupported",
            `Unsupported canonical cron job ${job.name}`,
          );
        }

        const { admin } = await unauthenticated.admin(
          ctx.tenant.myshopifyDomain,
        );
        const writerConfig = await assertCanonicalWriterCapacityAtStartup();
        const boundsOwnPasses =
          job.name === "catalog-sync" ||
          job.name === "inventory-state-reconcile" ||
          job.name === "order-facts-history";
        // On a job's last attempt an order job cannot ask to continue later,
        // so it records where it stopped instead.
        const finalAttempt = claimedJob.attemptCount >= claimedJob.maxAttempts;
        const result =
          job.name === "catalog-sync"
            ? await runCatalogFactsSyncStep({
                authority: ctx.tenant,
                admin,
                durableJobId: durable.id,
                correlationId: durable.correlationId,
                canonicalBatchSize:
                  writerConfig.effectiveCanonicalIdentitiesPerTransaction,
                canonicalConcurrency:
                  writerConfig.configuredWorstCaseConcurrentCanonicalTransactions,
                signal: lease.signal,
              })
            : job.name === "inventory-state-reconcile"
              ? await runInventoryStateReconcileStep({
                  authority: ctx.tenant,
                  admin,
                  durableJobId: durable.id,
                  correlationId: durable.correlationId,
                  canonicalBatchSize:
                    writerConfig.effectiveCanonicalIdentitiesPerTransaction,
                  canonicalConcurrency:
                    writerConfig.configuredWorstCaseConcurrentCanonicalTransactions,
                  signal: lease.signal,
                })
              : job.name === "order-facts-sync"
                ? await runOrderFactsSyncJob({
                    authority: ctx.tenant,
                    admin,
                    db: ctx.db,
                    durableJobId: durable.id,
                    correlationId: durable.correlationId,
                    payload: (durable.sanitizedPayload as Record<string, unknown>) ?? {},
                    requestedCanonicalIdentitiesPerTransaction:
                      writerConfig.effectiveCanonicalIdentitiesPerTransaction,
                    configuredWorstCaseConcurrentCanonicalTransactions:
                      writerConfig.configuredWorstCaseConcurrentCanonicalTransactions,
                    finalAttempt,
                    signal: lease.signal,
                  })
                : job.name === "order-facts-history"
                ? await runOrderFactsHistoryJob({
                    authority: ctx.tenant,
                    admin,
                    db: ctx.db,
                    durableJobId: durable.id,
                    correlationId: durable.correlationId,
                    requestedCanonicalIdentitiesPerTransaction:
                      writerConfig.effectiveCanonicalIdentitiesPerTransaction,
                    configuredWorstCaseConcurrentCanonicalTransactions:
                      writerConfig.configuredWorstCaseConcurrentCanonicalTransactions,
                    signal: lease.signal,
                  })
                : await runOrderFactsReconcileJob({
                    authority: ctx.tenant,
                    admin,
                    db: ctx.db,
                    durableJobId: durable.id,
                    correlationId: durable.correlationId,
                    payload: (durable.sanitizedPayload as Record<string, unknown>) ?? {},
                    requestedCanonicalIdentitiesPerTransaction:
                      writerConfig.effectiveCanonicalIdentitiesPerTransaction,
                    configuredWorstCaseConcurrentCanonicalTransactions:
                      writerConfig.configuredWorstCaseConcurrentCanonicalTransactions,
                    finalAttempt,
                    signal: lease.signal,
                  });

        if (result.status === "SUCCEEDED") {
          await completeAttemptSuccess({
            durableJobId: durable.id,
            shopId: durable.shopId,
            attemptId: attempt.id,
            workerId,
          });
        } else {
          await completeAttemptRetry({
            durableJobId: durable.id,
            shopId: durable.shopId,
            attemptId: attempt.id,
            workerId,
            errorCode:
              result.status === "PARTIAL_FAILURE"
                ? "catalog_domain_partial_failure"
                : "catalog_continuation",
            failureSummary: result.reason,
            backoffMs:
              ("backoffMs" in result ? result.backoffMs : undefined) ??
              (boundsOwnPasses ? undefined : 5_000),
            retryClassification: result.status.toLowerCase(),
            // The next page of a large store is progress, and so is an export
            // Shopify is still writing. Only a failure costs one of the job's
            // attempts.
            freeRetryLimit:
              result.status === "CONTINUE" &&
              (boundsOwnPasses || ("waitsForExport" in result && result.waitsForExport))
                ? "unlimited"
                : undefined,
          });
          if (result.status === "PARTIAL_FAILURE") {
            return { failed: result.reason };
          }
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (err instanceof ExportUnavailableError) {
          await completeAttemptFail({
            durableJobId: durable.id,
            shopId: durable.shopId,
            attemptId: attempt.id,
            errorCode: err.code,
            failureSummary: message,
          });
          throw err;
        }
        await completeAttemptRetry({
          durableJobId: durable.id,
          shopId: durable.shopId,
          attemptId: attempt.id,
          workerId,
          errorCode: "processor_error",
          failureSummary: message,
        });
        throw err;
      } finally {
        lease.release();
      }
      return;
    }

    const { tenant } = await requireJobContext(data.tenant, {
      expectedJobNameOrTopic: job.name,
    });
    await assertShopProcessingEnabled(tenant.shopId);
    throw new SyncControlPlaneError(
      "legacy_envelope_unsupported",
      `${job.name} requires tenant-job-envelope-v3 after the PR5-F3 cutover`,
    );
  }
}
