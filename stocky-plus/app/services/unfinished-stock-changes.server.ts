/**
 * Finds stock changes a merchant started and left: something was recorded or
 * already changed in Shopify, and nobody has touched it for a while. Each one
 * can be finished on its own page, but no page lists them together, so the
 * worker reports them in its log (see jobs/workers/unfinished-stock-changes).
 *
 * This only reads. It never resumes, resends or closes anything.
 */
import { planPerShopSchedulerJobs } from "../tenant/scheduler.server";
import { createTenantDb, type TenantDb } from "../tenant/tenant-db.server";
import type { InventoryOperationStatus } from "./inventory-writes/types";
import { STOCKTAKE_SOURCE_TYPE } from "./stocktakes/stocktake.server";
import {
  loadTransfer,
  TRANSFER_SOURCE_TYPES,
} from "./transfers/transfer-core.server";
import {
  transferAttention,
  transferTotals,
} from "./transfers/transfer-quantities";
import {
  getTransferHistory,
  transferLedgerStanding,
} from "./transfers/transfer-read.server";

/** How long nothing may have happened to a change before it counts as left. */
export const LEFT_UNFINISHED_AFTER_MS = 15 * 60_000;

/** Documents looked up in one query. */
const LOOKUP_CHUNK = 500;

const RECEIPT_SOURCE_TYPE = "PurchaseOrderReceipt";

const UNFINISHED_OPERATION_STATUSES: InventoryOperationStatus[] = [
  "PENDING",
  "APPLYING",
  "RETRY_PENDING",
  "BLOCKED",
];

/** One document with a stock change that was left. Holds ids and states only, nothing a person typed. */
export interface UnfinishedStockChange {
  document: "receipt" | "count" | "transfer" | "adjustment";
  documentId: string;
  state: string;
  /** When something last happened to it. */
  lastActivityAt: Date;
}

const DOCUMENT_BY_SOURCE_TYPE = new Map<
  string,
  UnfinishedStockChange["document"]
>([
  [RECEIPT_SOURCE_TYPE, "receipt"],
  [STOCKTAKE_SOURCE_TYPE, "count"],
  ...TRANSFER_SOURCE_TYPES.map((type) => [type, "transfer"] as const),
]);

interface OperationRow {
  sourceType: string;
  sourceId: string;
  status: InventoryOperationStatus;
  updatedAt: Date;
}

function chunked<T>(values: readonly T[]): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < values.length; i += LOOKUP_CHUNK) {
    chunks.push(values.slice(i, i + LOOKUP_CHUNK));
  }
  return chunks;
}

/**
 * When the ledger last heard of each document that has already changed stock,
 * without the documents something has happened to since `quietSince`: a person
 * may be working on those right now.
 */
async function lastChangeByDocument(
  db: TenantDb,
  sourceTypes: readonly string[],
  documentIds: readonly string[],
  quietSince: Date,
): Promise<Map<string, Date>> {
  const latest = new Map<string, Date>();
  for (const ids of chunked(documentIds)) {
    const operations = (await db.inventoryOperation.findMany({
      where: {
        sourceType: { in: [...sourceTypes] },
        sourceId: { in: ids },
        appliedLineCount: { gt: 0 },
      },
      select: { sourceId: true, updatedAt: true },
      orderBy: { updatedAt: "asc" },
    })) as Array<Pick<OperationRow, "sourceId" | "updatedAt">>;
    for (const { sourceId, updatedAt } of operations) {
      latest.set(sourceId, updatedAt);
    }
  }
  for (const [id, updatedAt] of latest) {
    if (updatedAt >= quietSince) latest.delete(id);
  }
  return latest;
}

/** Receipts and reversals Shopify's answer was never counted for. */
async function unfinishedReceipts(
  db: TenantDb,
  quietSince: Date,
): Promise<UnfinishedStockChange[]> {
  const receipts = (await db.purchaseOrderReceipt.findMany({
    where: {
      status: { in: ["PENDING", "REVERSING"] },
      updatedAt: { lt: quietSince },
    },
    select: { id: true, status: true, updatedAt: true },
  })) as Array<{ id: string; status: string; updatedAt: Date }>;
  return receipts.map((receipt) => ({
    document: "receipt",
    documentId: receipt.id,
    state: receipt.status,
    lastActivityAt: receipt.updatedAt,
  }));
}

/** Counts that are still open although part of their differences is in Shopify. */
async function unfinishedCounts(
  db: TenantDb,
  quietSince: Date,
): Promise<UnfinishedStockChange[]> {
  const open = (await db.stocktake.findMany({
    where: { status: "IN_PROGRESS" },
    select: { id: true },
  })) as Array<{ id: string }>;
  const changed = await lastChangeByDocument(
    db,
    [STOCKTAKE_SOURCE_TYPE],
    open.map((count) => count.id),
    quietSince,
  );
  return [...changed].map(([documentId, lastActivityAt]) => ({
    document: "count",
    documentId,
    state: "PARTLY_APPLIED",
    lastActivityAt,
  }));
}

/** Transfers whose units do not stand where the ledger says, by the rule their page uses. */
async function unfinishedTransfers(
  db: TenantDb,
  quietSince: Date,
): Promise<UnfinishedStockChange[]> {
  const open = (await db.transferOrder.findMany({
    // ProPo keeps no ledger for a transfer Shopify moves itself.
    where: {
      status: { in: ["DRAFT", "IN_TRANSIT"] },
      shopifyTransferId: null,
    },
    select: { id: true },
  })) as Array<{ id: string }>;
  const changed = await lastChangeByDocument(
    db,
    TRANSFER_SOURCE_TYPES,
    open.map((transfer) => transfer.id),
    quietSince,
  );

  const unfinished: UnfinishedStockChange[] = [];
  for (const [documentId, lastActivityAt] of changed) {
    const transfer = await loadTransfer(db, documentId);
    if (!transfer) continue;
    const attention = transferAttention(
      transfer.status,
      transferTotals(
        transfer.status,
        transfer.lineItems,
        transfer.shipsInParts,
      ),
      transferLedgerStanding(await getTransferHistory(db, documentId)),
      transfer.shipsInParts,
    );
    if (attention) {
      unfinished.push({
        document: "transfer",
        documentId,
        state: attention,
        lastActivityAt,
      });
    }
  }
  return unfinished;
}

/** Changes Shopify has not finished answering, whatever they were made for. */
async function unfinishedOperations(
  db: TenantDb,
  quietSince: Date,
): Promise<UnfinishedStockChange[]> {
  const operations = (await db.inventoryOperation.findMany({
    where: {
      status: { in: UNFINISHED_OPERATION_STATUSES },
      updatedAt: { lt: quietSince },
    },
    select: { sourceType: true, sourceId: true, status: true, updatedAt: true },
  })) as OperationRow[];
  return operations.map((operation) => ({
    document: DOCUMENT_BY_SOURCE_TYPE.get(operation.sourceType) ?? "adjustment",
    documentId: operation.sourceId,
    state: operation.status,
    lastActivityAt: operation.updatedAt,
  }));
}

/** The shop's stock changes nothing has happened to since `quietSince`, longest left first; one entry a document. */
export async function findUnfinishedStockChanges(
  db: TenantDb,
  quietSince: Date,
): Promise<UnfinishedStockChange[]> {
  const found = [
    ...(await unfinishedOperations(db, quietSince)),
    ...(await unfinishedReceipts(db, quietSince)),
    ...(await unfinishedCounts(db, quietSince)),
    ...(await unfinishedTransfers(db, quietSince)),
  ];
  const byDocument = new Map<string, UnfinishedStockChange>();
  for (const change of found) {
    const key = `${change.document}:${change.documentId}`;
    // The state of the request says more than the state of its document.
    if (!byDocument.has(key)) byDocument.set(key, change);
  }
  return [...byDocument.values()].sort(
    (a, b) => a.lastActivityAt.getTime() - b.lastActivityAt.getTime(),
  );
}

export interface ShopUnfinishedStockChanges {
  shopId: string;
  myshopifyDomain: string;
  changes: UnfinishedStockChange[];
}

export interface UnfinishedStockChangesResult {
  /** Shops with something left unfinished. */
  shops: ShopUnfinishedStockChanges[];
  /** Shops that could not be read; what was left there is not known. */
  failed: number;
}

/** One pass over every shop being processed. A shop that fails does not stop the others. */
export async function checkUnfinishedStockChanges(
  now: Date = new Date(),
  find: typeof findUnfinishedStockChanges = findUnfinishedStockChanges,
): Promise<UnfinishedStockChangesResult> {
  const quietSince = new Date(now.getTime() - LEFT_UNFINISHED_AFTER_MS);
  const result: UnfinishedStockChangesResult = { shops: [], failed: 0 };
  for (const {
    shopId,
    myshopifyDomain,
    tenant,
  } of await planPerShopSchedulerJobs()) {
    try {
      const changes = await find(createTenantDb(tenant), quietSince);
      if (changes.length > 0) {
        result.shops.push({ shopId, myshopifyDomain, changes });
      }
    } catch (error) {
      result.failed += 1;
      console.error(
        `Unfinished stock change check failed for ${myshopifyDomain}:`,
        error instanceof Error ? error.message : error,
      );
    }
  }
  return result;
}
