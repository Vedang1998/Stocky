import type { TenantDb } from "../../tenant/tenant-db.server";
import type { AdminGraphQLClient } from "../shopify-gql.server";
import {
  InventoryDocumentBusyError,
  InventoryDocumentClosedError,
  InventoryOperationValidationError,
  isTransactionTimeout,
  type TransactionLimits,
} from "./errors";
import {
  executeInventoryOperation,
  type ExecuteInventoryOperationOptions,
} from "./execute.server";
import { recordInventoryOperation } from "./ledger.server";
import { MAX_OPERATION_LINES } from "./payload";
import {
  TERMINAL_OPERATION_STATUSES,
  type AdjustableQuantityName,
  type ForwardInventoryOperationKind,
  type InventoryActor,
  type InventoryOperationLineDraft,
  type InventoryOperationResult,
  type InventoryOperationStatus,
  type ShopifyInventoryReason,
} from "./types";

/**
 * A business document (one stocktake, one transfer shipment, …) described by
 * the net change it should have made to each inventory level once it is fully
 * applied. The ledger is compared against this, so applying a document twice
 * finds nothing left to send.
 */
export interface InventoryDocument {
  kind: ForwardInventoryOperationKind;
  source: { type: string; id: string };
  reason: ShopifyInventoryReason;
  quantityName: AdjustableQuantityName;
  referenceDocumentUri: string | null;
  /** At most one entry per item and location. `delta` may be 0. */
  desired: InventoryOperationLineDraft[];
}

export interface SettleInventoryDocumentInput extends InventoryDocument {
  actor: InventoryActor;
  note: string | null;
  /**
   * Locks the document's own row and reports whether it still accepts stock
   * changes. It runs in the transaction that records each new operation, so
   * the document cannot close between the check and the record.
   */
  holdOpen: (tx: TenantDb) => Promise<boolean>;
  /**
   * Time limits of the transaction `holdOpen` runs in, for a document whose
   * check reads many rows. When that transaction runs out of time the call
   * fails with InventoryDocumentBusyError and that operation is not recorded.
   */
  recordLimits?: TransactionLimits;
}

export interface DocumentLedgerState {
  /** Operations recorded for the document so far. */
  operationCount: number;
  /** An operation Shopify has not finished answering; it must be resumed first. */
  unfinishedOperationId: string | null;
  /** Changes still needed for the applied net to equal `desired`. */
  outstanding: InventoryOperationLineDraft[];
}

export interface SettleResult {
  /** True when nothing is unfinished and nothing is outstanding. */
  settled: boolean;
  /** The last operation executed by this call, if any. */
  operation: InventoryOperationResult | null;
  outstanding: InventoryOperationLineDraft[];
}

const levelKey = (inventoryItemId: string, locationId: string) =>
  `${inventoryItemId}|${locationId}`;

/**
 * Compare a document with what the ledger has applied for it. Reversals count
 * because they are recorded under the same source with opposite deltas.
 */
export async function readDocumentLedgerState(
  db: TenantDb,
  document: InventoryDocument,
): Promise<DocumentLedgerState> {
  const desired = new Map<string, InventoryOperationLineDraft>();
  for (const line of document.desired) {
    const key = levelKey(line.inventoryItemId, line.locationId);
    if (desired.has(key)) {
      throw new InventoryOperationValidationError(
        `More than one change for inventory item ${line.inventoryItemId} at ${line.locationId}`,
      );
    }
    desired.set(key, line);
  }

  const operations = (await db.inventoryOperation.findMany({
    where: {
      sourceType: document.source.type,
      sourceId: document.source.id,
    },
    select: { id: true, status: true },
    orderBy: { createdAt: "asc" },
  })) as Array<{ id: string; status: InventoryOperationStatus }>;

  const appliedLines =
    operations.length === 0
      ? []
      : ((await db.inventoryOperationLine.findMany({
          where: {
            operationId: { in: operations.map((o) => o.id) },
            status: "APPLIED",
          },
          select: {
            inventoryItemGid: true,
            variantGid: true,
            locationGid: true,
            delta: true,
          },
        })) as Array<{
          inventoryItemGid: string;
          variantGid: string | null;
          locationGid: string;
          delta: number;
        }>);

  const applied = new Map<
    string,
    {
      inventoryItemId: string;
      variantId: string | null;
      locationId: string;
      net: number;
    }
  >();
  for (const line of appliedLines) {
    const key = levelKey(line.inventoryItemGid, line.locationGid);
    const entry = applied.get(key);
    if (entry) {
      entry.net += line.delta;
    } else {
      applied.set(key, {
        inventoryItemId: line.inventoryItemGid,
        variantId: line.variantGid,
        locationId: line.locationGid,
        net: line.delta,
      });
    }
  }

  const outstanding: InventoryOperationLineDraft[] = [];
  for (const [key, line] of desired) {
    const delta = line.delta - (applied.get(key)?.net ?? 0);
    if (delta !== 0) outstanding.push({ ...line, delta });
  }
  // A level the document no longer asks for but that was already changed is
  // put back, e.g. a count corrected to the expected quantity after a retry.
  for (const [key, entry] of applied) {
    if (!desired.has(key) && entry.net !== 0) {
      outstanding.push({
        inventoryItemId: entry.inventoryItemId,
        variantId: entry.variantId,
        locationId: entry.locationId,
        delta: -entry.net,
        changeFromQuantity: null,
      });
    }
  }

  // Two requests settling the same state must record the same operation, and
  // the payload digest depends on line order.
  outstanding.sort(
    (a, b) =>
      a.inventoryItemId.localeCompare(b.inventoryItemId) ||
      a.locationId.localeCompare(b.locationId),
  );

  return {
    operationCount: operations.length,
    unfinishedOperationId:
      operations.find((o) => !TERMINAL_OPERATION_STATUSES.has(o.status))?.id ??
      null,
    outstanding,
  };
}

/**
 * Bring Shopify in line with a document: resume the operation that is still
 * unfinished, otherwise record and execute one for whatever is outstanding.
 *
 * A document with more changes than one operation may hold is sent in
 * several operations, the first `MAX_OPERATION_LINES` outstanding changes at a
 * time; the caller is told it is not settled and calls again for the rest.
 *
 * Each attempt gets the next key in the document's sequence, so two requests
 * racing on the same state record the same operation and only one of them
 * sends it. If the document changed between two racing requests the second
 * one fails with InventoryOperationConflictError and nothing extra is sent.
 * A document that closed first fails with InventoryDocumentClosedError, and
 * one whose check ran out of time with InventoryDocumentBusyError.
 */
export async function settleInventoryDocument(
  db: TenantDb,
  admin: AdminGraphQLClient | null,
  input: SettleInventoryDocumentInput,
  options: ExecuteInventoryOperationOptions = {},
): Promise<SettleResult> {
  let executed: InventoryOperationResult | null = null;

  // Two rounds at most: finish what was in flight, then send what remains.
  for (let round = 0; round < 2; round += 1) {
    const state = await readDocumentLedgerState(db, input);
    let operationId = state.unfinishedOperationId;
    if (!operationId) {
      if (state.outstanding.length === 0) break;
      const { operation } = await recordInventoryOperation(
        db,
        {
          kind: input.kind,
          idempotencyKey: `${input.source.type}:${input.source.id}:${state.operationCount + 1}`,
          source: input.source,
          reason: input.reason,
          quantityName: input.quantityName,
          referenceDocumentUri: input.referenceDocumentUri,
          actor: input.actor,
          note: input.note,
          lines: state.outstanding.slice(0, MAX_OPERATION_LINES),
        },
        {
          guard: async (tx) => {
            if (!(await input.holdOpen(tx))) {
              throw new InventoryDocumentClosedError(input.source);
            }
          },
          limits: input.recordLimits,
        },
      ).catch((err: unknown) => {
        // Only this step: a transaction refused while an operation is being
        // sent is the executor's to report, because Shopify may hold it.
        throw isTransactionTimeout(err)
          ? new InventoryDocumentBusyError(input.source, { cause: err })
          : err;
      });
      operationId = operation.id;
    }
    executed = await executeInventoryOperation(db, admin, operationId, options);
    if (executed.status !== "APPLIED") break;
  }

  const final = await readDocumentLedgerState(db, input);
  return {
    settled:
      final.unfinishedOperationId === null && final.outstanding.length === 0,
    operation: executed,
    outstanding: final.outstanding,
  };
}

export interface DocumentLineProblem {
  shopifyVariantId: string;
  title: string;
  message: string;
}

/** The lines Shopify refused in an operation, named the way the merchant knows them. */
export function describeLineProblems(
  operation: InventoryOperationResult | null,
  lineByItem: Map<string, { shopifyVariantId: string; title: string }>,
): DocumentLineProblem[] {
  if (!operation) return [];
  return operation.lines
    .filter((l) => l.status === "FAILED" || l.status === "CONFLICT")
    .map((l) => {
      const line = lineByItem.get(l.inventoryItemId);
      return {
        shopifyVariantId: line?.shopifyVariantId ?? l.variantId ?? "",
        title: line?.title ?? l.inventoryItemId,
        message:
          l.status === "CONFLICT"
            ? "Shopify's quantity changed after this was prepared."
            : (l.errorMessage ?? "Shopify rejected this change."),
      };
    });
}

/**
 * Merchant-facing explanation of why a document is not settled yet.
 *
 * `standing` says where that leaves the document ("The count stays open.").
 * It is left out while the changes are still being sent, because the request
 * sending them may have moved the document on by the time the page reloads.
 */
export function describeUnsettled(result: SettleResult, standing = ""): string {
  const operation = result.operation;
  const withStanding = (text: string) =>
    standing ? `${text} ${standing}` : text;
  if (!operation) {
    return withStanding(
      "Shopify has not confirmed every change yet. Try again.",
    );
  }
  switch (operation.status) {
    case "BLOCKED":
      return withStanding(
        "Inventory changes are switched off for this app, so nothing was sent to Shopify.",
      );
    case "APPLYING":
      return "These changes are being sent to Shopify right now, possibly by another request. Changes Shopify has confirmed are not sent twice. Reload the page in a moment to see the result, and try again if anything is left.";
    case "PENDING":
    case "RETRY_PENDING":
      return withStanding(
        operation.lastErrorCode === "WRITE_CAPABILITY_DISABLED"
          ? "Inventory changes were switched off part-way through. Lines already confirmed by Shopify are recorded; try again once changes are enabled."
          : "Shopify has not confirmed every change yet. Lines already confirmed are recorded and will not be sent again. Try again in a moment.",
      );
    case "PARTIALLY_APPLIED":
    case "FAILED": {
      const rejected = operation.failedLineCount + operation.conflictLineCount;
      return withStanding(
        `Shopify did not accept ${rejected} of ${operation.lineCount} changes. Lines it accepted are recorded and will not be sent again.`,
      );
    }
    case "APPLIED":
      return withStanding(
        `Shopify confirmed these changes, but ${result.outstanding.length} more remain to be sent. Try again to send the rest; confirmed changes are not sent twice.`,
      );
  }
}
