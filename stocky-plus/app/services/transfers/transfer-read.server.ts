import type { TenantDb } from "../../tenant/tenant-db.server";
import {
  TERMINAL_OPERATION_STATUSES,
  type InventoryOperationStatus,
} from "../inventory-writes/types";
import { findVariantsById } from "../inventory-writes/variant-items.server";
import {
  TRANSFER_SOURCE_TYPES,
  transferLegOf,
  type TransferLeg,
  type TransferShortResolution,
  type TransferStatus,
} from "./transfer-core.server";
import {
  transferOutstandingQuantity,
  transferShipQuantity,
  transferShipsInParts,
  transferTotals,
  transferUnshippedQuantity,
  transferWrittenOffQuantity,
  type TransferLedgerStanding,
  type TransferLineQuantities,
  type TransferTotals,
} from "./transfer-quantities";

export const TRANSFER_LIST_PAGE_SIZE = 20;
export const TRANSFER_LINE_PAGE_SIZE = 50;
const LOOKUP_CHUNK = 2_000;

export const TRANSFER_LIST_VIEWS = ["open", "closed"] as const;
export type TransferListView = (typeof TRANSFER_LIST_VIEWS)[number];

/** `open` narrows a transfer in transit to the lines with units still to account for. */
export const TRANSFER_LINE_FILTERS = ["all", "open"] as const;
export type TransferLineFilter = (typeof TRANSFER_LINE_FILTERS)[number];
/**
 * Which lines of a transfer in transit a reader asks for. "open" keeps every
 * line someone still has to act on, at either end: units to ship, to count
 * in or to receive. "receivable" keeps only what the destination can act on
 * now: shipped units nobody has accounted for, and units counted in.
 */
export type TransferLineSelection = TransferLineFilter | "receivable";

export interface TransferHeader {
  id: string;
  sourceLocationId: string;
  destinationLocationId: string;
  status: TransferStatus;
  notes: string | null;
  /** Set when the transfer was shipped as a Shopify transfer; ProPo moves no stock for it. */
  shopifyTransferId: string | null;
  shortResolution: TransferShortResolution | null;
  /** Units that have not shipped yet stay on the transfer and ship later. */
  shipsInParts: boolean;
  createdAt: Date;
  createdByUserId: string | null;
  shippedAt: Date | null;
  shippedByUserId: string | null;
  receivedAt: Date | null;
  receivedByUserId: string | null;
  cancelledAt: Date | null;
  cancelledByUserId: string | null;
}

export interface TransferListEntry extends TransferHeader {
  totals: TransferTotals;
}

export interface TransferLineView extends TransferLineQuantities {
  id: string;
  shopifyVariantId: string;
  title: string;
  sku: string | null;
  barcode: string | null;
  rejectNote: string | null;
  /** Units that left the source, or will when a draft ships; 0 for a cancelled transfer. */
  shipQty: number;
  /** Shipped units nobody has accounted for yet; 0 unless the transfer is in transit. */
  outstandingQty: number;
  /** Units that never arrived and were written off when the transfer was closed. */
  writtenOffQty: number;
  /** Units that have not left the source yet and ship later; 0 unless the transfer is in transit and ships in parts. */
  toShipQty: number;
}

const HEADER_SELECT = {
  id: true,
  sourceLocationId: true,
  destinationLocationId: true,
  status: true,
  notes: true,
  shopifyTransferId: true,
  shortResolution: true,
  shipsInParts: true,
  createdAt: true,
  createdByUserId: true,
  shippedAt: true,
  shippedByUserId: true,
  receivedAt: true,
  receivedByUserId: true,
  cancelledAt: true,
  cancelledByUserId: true,
} as const;

const LINE_SELECT = {
  id: true,
  transferOrderId: true,
  shopifyVariantId: true,
  quantity: true,
  pickedQty: true,
  shippedQty: true,
  receivedQty: true,
  pendingReceiveQty: true,
  rejectedQty: true,
  rejectNote: true,
  returnedQty: true,
} as const;

interface LineRow extends TransferLineQuantities {
  id: string;
  transferOrderId: string;
  shopifyVariantId: string;
  rejectNote: string | null;
}

function chunked<T>(values: readonly T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let start = 0; start < values.length; start += size) {
    chunks.push(values.slice(start, start + size));
  }
  return chunks;
}

export function readTransferListView(value: string | null): TransferListView {
  return value === "closed" ? "closed" : "open";
}

export function readTransferLineFilter(
  value: string | null,
): TransferLineFilter {
  return value === "open" ? "open" : "all";
}

/**
 * One page of transfers, newest first: the open ones (drafts and transfers in
 * transit), or the closed ones (received and cancelled), each with where its
 * units stand.
 */
export async function listTransfers(
  db: TenantDb,
  input: { view: TransferListView; page: number },
): Promise<{ transfers: TransferListEntry[]; hasMore: boolean }> {
  const rows = (await db.transferOrder.findMany({
    where: {
      status:
        input.view === "open"
          ? { in: ["DRAFT", "IN_TRANSIT"] }
          : { in: ["RECEIVED", "CANCELLED"] },
    },
    select: HEADER_SELECT,
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    skip: (input.page - 1) * TRANSFER_LIST_PAGE_SIZE,
    // One more than a page, to know whether another page exists.
    take: TRANSFER_LIST_PAGE_SIZE + 1,
  })) as TransferHeader[];
  const page = rows.slice(0, TRANSFER_LIST_PAGE_SIZE);
  if (page.length === 0) return { transfers: [], hasMore: false };

  const lines = (await db.transferLineItem.findMany({
    where: { transferOrderId: { in: page.map((transfer) => transfer.id) } },
    select: LINE_SELECT,
  })) as LineRow[];
  const linesOf = new Map<string, LineRow[]>();
  for (const line of lines) {
    const own = linesOf.get(line.transferOrderId);
    if (own) own.push(line);
    else linesOf.set(line.transferOrderId, [line]);
  }

  return {
    transfers: page.map((transfer) => {
      const own = linesOf.get(transfer.id) ?? [];
      const shipsInParts = transferShipsInParts(transfer, own);
      return {
        ...transfer,
        shipsInParts,
        totals: transferTotals(transfer.status, own, shipsInParts),
      };
    }),
    hasMore: rows.length > TRANSFER_LIST_PAGE_SIZE,
  };
}

export async function getTransfer(
  db: TenantDb,
  transferId: string,
): Promise<TransferHeader | null> {
  const header = (await db.transferOrder.findFirst({
    where: { id: transferId },
    select: HEADER_SELECT,
  })) as TransferHeader | null;
  if (header?.status !== "IN_TRANSIT" || !header.shipsInParts) return header;
  // Read by the same rule as the services (`transferShipsInParts`): one line
  // that does not say what it shipped, and the transfer shipped in one go.
  const unsaid = (await db.transferLineItem.findFirst({
    where: { transferOrderId: transferId, shippedQty: null },
    select: { id: true },
  })) as { id: string } | null;
  return unsaid ? { ...header, shipsInParts: false } : header;
}

/** The part of a transfer its lines are read against. */
type TransferStanding = Pick<TransferHeader, "id" | "status" | "shipsInParts">;

/** Units of a line still to ship: only a transfer in transit that ships in parts has any. */
const toShipQuantity = (transfer: TransferStanding, row: LineRow) =>
  transfer.status === "IN_TRANSIT" && transfer.shipsInParts
    ? transferUnshippedQuantity(row)
    : 0;

async function describeLines(
  db: TenantDb,
  transfer: TransferStanding,
  rows: readonly LineRow[],
): Promise<TransferLineView[]> {
  const { status } = transfer;
  const catalog = await findVariantsById(
    db,
    rows.map((row) => row.shopifyVariantId),
  );
  return rows.map((row) => {
    const variant = catalog.get(row.shopifyVariantId);
    return {
      id: row.id,
      shopifyVariantId: row.shopifyVariantId,
      title: variant?.title ?? row.shopifyVariantId,
      sku: variant?.sku ?? null,
      barcode: variant?.barcode ?? null,
      quantity: row.quantity,
      pickedQty: row.pickedQty,
      shippedQty: row.shippedQty ?? null,
      receivedQty: row.receivedQty,
      pendingReceiveQty: row.pendingReceiveQty,
      rejectedQty: row.rejectedQty,
      rejectNote: row.rejectNote,
      returnedQty: row.returnedQty,
      shipQty:
        status === "CANCELLED"
          ? 0
          : transferShipQuantity(row, transfer.shipsInParts),
      outstandingQty:
        status === "IN_TRANSIT"
          ? Math.max(0, transferOutstandingQuantity(row))
          : 0,
      writtenOffQty: transferWrittenOffQuantity(status, row),
      toShipQty: toShipQuantity(transfer, row),
    };
  });
}

const readLineRows = async (
  db: TenantDb,
  transferId: string,
): Promise<LineRow[]> =>
  (await db.transferLineItem.findMany({
    where: { transferOrderId: transferId },
    select: LINE_SELECT,
    orderBy: { id: "asc" },
  })) as LineRow[];

/**
 * One page of a transfer's lines in the order they were added, with the
 * totals over all of its lines.
 */
export async function getTransferLines(
  db: TenantDb,
  input: {
    transfer: TransferStanding;
    filter: TransferLineSelection;
    page: number;
  },
): Promise<{
  lines: TransferLineView[];
  /** Lines the filter leaves, over all pages. */
  total: number;
  page: number;
  pageCount: number;
  totals: TransferTotals;
}> {
  const { transfer } = input;
  const rows = await readLineRows(db, transfer.id);
  // Whether a line is open depends on several of its own columns, which a
  // database filter cannot add up; a transfer's lines are few enough to
  // narrow here.
  const kept =
    input.filter === "all" || transfer.status !== "IN_TRANSIT"
      ? rows
      : rows.filter(
          (row) =>
            transferOutstandingQuantity(row) > 0 ||
            row.pendingReceiveQty > 0 ||
            (input.filter === "open" && toShipQuantity(transfer, row) > 0),
        );
  const pageCount = Math.max(
    1,
    Math.ceil(kept.length / TRANSFER_LINE_PAGE_SIZE),
  );
  const page = Math.min(input.page, pageCount);
  const start = (page - 1) * TRANSFER_LINE_PAGE_SIZE;
  return {
    lines: await describeLines(
      db,
      transfer,
      kept.slice(start, start + TRANSFER_LINE_PAGE_SIZE),
    ),
    total: kept.length,
    page,
    pageCount,
    totals: transferTotals(transfer.status, rows, transfer.shipsInParts),
  };
}

/** Every line of a transfer, for the transfer report. */
export async function listTransferLinesForExport(
  db: TenantDb,
  transfer: TransferStanding,
): Promise<TransferLineView[]> {
  const rows = await readLineRows(db, transfer.id);
  const lines: TransferLineView[] = [];
  for (const part of chunked(rows, LOOKUP_CHUNK)) {
    lines.push(...(await describeLines(db, transfer, part)));
  }
  return lines;
}

export interface TransferEvent {
  operationId: string;
  leg: TransferLeg;
  at: Date;
  staffUserId: string | null;
  staffName: string | null;
  status: InventoryOperationStatus;
  /** Shopify has not finished answering this request. */
  unfinished: boolean;
  /** The request puts stock back where it came from: a cancelled shipment or a close that returns units. */
  putsBack?: boolean;
  /** Net units Shopify confirmed: negative when stock left the location, positive when it arrived. */
  netUnits: number;
  /** Changes Shopify refused. */
  refusedChangeCount: number;
}

/**
 * What the inventory ledger holds for a transfer, oldest first: every request
 * that moved, or tried to move, its stock at the source or the destination.
 */
export async function getTransferHistory(
  db: TenantDb,
  transferId: string,
): Promise<TransferEvent[]> {
  const operations = (await db.inventoryOperation.findMany({
    where: {
      sourceType: { in: [...TRANSFER_SOURCE_TYPES] },
      sourceId: transferId,
    },
    select: {
      id: true,
      sourceType: true,
      status: true,
      reason: true,
      actorShopifyUserId: true,
      actorDisplayName: true,
      failedLineCount: true,
      conflictLineCount: true,
      createdAt: true,
    },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  })) as Array<{
    id: string;
    sourceType: string;
    status: InventoryOperationStatus;
    reason: string;
    actorShopifyUserId: string | null;
    actorDisplayName: string | null;
    failedLineCount: number;
    conflictLineCount: number;
    createdAt: Date;
  }>;
  if (operations.length === 0) return [];

  // Added up in the database: a large transfer received in many parts has
  // far more ledger lines than the page has rows.
  const applied = (await db.inventoryOperationLine.groupBy({
    by: ["operationId"],
    where: {
      operationId: { in: operations.map((operation) => operation.id) },
      status: "APPLIED",
    },
    _sum: { delta: true },
  })) as Array<{ operationId: string; _sum: { delta: number | null } }>;
  const netUnits = new Map(
    applied.map((group) => [group.operationId, group._sum.delta ?? 0]),
  );

  return operations.flatMap((operation) => {
    const leg = transferLegOf(operation.sourceType);
    if (!leg) return [];
    return [
      {
        operationId: operation.id,
        leg,
        at: operation.createdAt,
        staffUserId: operation.actorShopifyUserId,
        staffName: operation.actorDisplayName,
        status: operation.status,
        unfinished: !TERMINAL_OPERATION_STATUSES.has(operation.status),
        putsBack: operation.reason === "movement_canceled",
        netUnits: netUnits.get(operation.id) ?? 0,
        refusedChangeCount:
          operation.failedLineCount + operation.conflictLineCount,
      },
    ];
  });
}

/** Add a transfer's history up into where the ledger says its stock is. */
export function transferLedgerStanding(
  events: readonly TransferEvent[],
): TransferLedgerStanding {
  const standing: TransferLedgerStanding = {
    shipmentRequests: 0,
    unitsOutOfSource: 0,
    unitsIntoDestination: 0,
    shipmentUnfinished: false,
    receiptUnfinished: false,
  };
  for (const event of events) {
    if (event.leg === "shipment") {
      standing.shipmentRequests += 1;
      standing.unitsOutOfSource -= event.netUnits;
      standing.shipmentUnfinished ||= event.unfinished;
      if (event.unfinished && event.putsBack) standing.returnUnfinished = true;
    } else {
      standing.unitsIntoDestination += event.netUnits;
      standing.receiptUnfinished ||= event.unfinished;
    }
  }
  return standing;
}
