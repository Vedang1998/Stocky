import { isInventoryWriteEnabled } from "../../lib/feature-flags.server";
import type { TenantDb } from "../../tenant/tenant-db.server";
import type { AdminGraphQLClient } from "../shopify-gql.server";
import {
  InventoryDocumentBusyError,
  InventoryDocumentClosedError,
  InventoryOperationConflictError,
  InventoryOperationValidationError,
  isTransactionTimeout,
  type TransactionLimits,
} from "../inventory-writes/errors";
import type { ExecuteInventoryOperationOptions } from "../inventory-writes/execute.server";
import {
  readDocumentLedgerState,
  settleInventoryDocument,
  type DocumentLineProblem,
  type InventoryDocument,
  type SettleResult,
} from "../inventory-writes/settle.server";
import type { InventoryActor } from "../inventory-writes/types";
import {
  findVariantInventoryItems,
  ledgerVariantId,
} from "../inventory-writes/variant-items.server";
import {
  transferShipQuantity,
  transferShipsInParts,
  type TransferLineQuantities,
} from "./transfer-quantities";
import { SYNC_CATALOG_HINT } from "../../lib/sync-copy";

/**
 * What the transfer services share: the transfer row and its lock, and the
 * two ledger documents a transfer is made of.
 *
 * `TransferShipment:<id>` is the net change at the source: the shipped units
 * leave, and units returned when a transfer is closed short come back.
 * `TransferReceipt:<id>` is the net change at the destination: every unit
 * received so far. Both are settled through the inventory ledger, so a
 * repeated or interrupted request sends only what Shopify has not confirmed.
 */

export type TransferStatus = "DRAFT" | "IN_TRANSIT" | "RECEIVED" | "CANCELLED";
export type TransferShortResolution = "RETURNED" | "WRITTEN_OFF";

export interface TransferLine extends TransferLineQuantities {
  id: string;
  shopifyVariantId: string;
  rejectNote: string | null;
}

export interface TransferWithLines {
  id: string;
  sourceLocationId: string;
  destinationLocationId: string;
  status: TransferStatus;
  shopifyTransferId: string | null;
  /** Units that have not shipped yet stay on the transfer and ship later. */
  shipsInParts: boolean;
  lineItems: TransferLine[];
}

export type TransferActionResult = { ok: true } | { ok: false; error: string };

export type TransferBlocker = "SOURCE_SHORT";

export type TransferMovementFailure = {
  ok: false;
  error: string;
  problems: DocumentLineProblem[];
  /** Set when the same request would go through with an explicit confirmation. */
  blocker: TransferBlocker | null;
};

export type TransferMovementResult =
  { ok: true; alreadyDone: boolean } | TransferMovementFailure;

export const TRANSFER_NOT_FOUND_MESSAGE = "Transfer not found";
export const TRANSFER_BUSY_MESSAGE =
  "This step did not finish in time, most often because the transfer was busy with another change. Reload to see where the transfer stands, then try again. Nothing is sent to Shopify twice.";

/**
 * Whether a step on a transfer ran out of time, as one does that waits for
 * the transfer's lock behind another request. Its transaction was refused,
 * so what it was about to save is treated as not saved; every step is safe
 * to repeat.
 */
export const isTransferBusy = (err: unknown): boolean =>
  err instanceof InventoryDocumentBusyError || isTransactionTimeout(err);

/**
 * One line in the server log for a step answered as busy. The database
 * client reports a transaction that could not get a connection in time with
 * the same code as one that waited for a lock, so an exhausted pool would
 * otherwise show to staff as a busy transfer and to the operator as nothing.
 */
export function warnTransferBusy(
  transferId: string,
  step: string,
  err: unknown,
): void {
  const message = err instanceof Error ? err.message : String(err);
  console.warn("A transfer step ran out of time and was answered as busy", {
    transferId,
    step,
    error: message.trim().split("\n")[0],
  });
}
export const LINE_NOT_FOUND_MESSAGE = "Transfer line not found";
export const NOT_DRAFT_MESSAGE =
  "This transfer has already been shipped or cancelled. Its lines can no longer be changed.";
export const NO_SHIPMENT_RECORD_MESSAGE =
  "ProPo has no complete record of this transfer leaving the source location, so it will not add stock at the destination.";
export const RETURN_UNFINISHED_MESSAGE =
  "Closing this transfer was started and part of its stock is already back at the source, so nothing more can be received. Close the transfer again to finish.";
export const NEXT_SHIPMENT_UNFINISHED_MESSAGE =
  "The last shipment of this transfer did not finish: stock left the source that the transfer does not show as shipped yet. Ship the picked units again, or close the transfer to put that stock back.";
export const NO_UNITS_TO_SHIP_MESSAGE =
  "No units are entered to ship now. Enter the units of at least one item that leave with this shipment.";
export const NOT_IN_TRANSIT_MESSAGE =
  "Only a transfer that is in transit can be received.";
export const SWITCHED_OFF_MESSAGE =
  "Transfer inventory changes are switched off for this app. Nothing was sent to Shopify and the transfer was not changed.";
export const SHOPIFY_MANAGED_MESSAGE =
  "This transfer was shipped as a Shopify transfer. Receive it in Shopify admin; ProPo will not change stock for it.";
export const UNREADABLE_MESSAGE =
  "Shopify's current quantities could not be read. Nothing was sent to Shopify. Try again in a moment.";

export const fail = (
  error: string,
  problems: DocumentLineProblem[] = [],
  blocker: TransferBlocker | null = null,
): TransferMovementFailure => ({ ok: false, error, problems, blocker });

export function isSwitchedOn(
  options: ExecuteInventoryOperationOptions,
): boolean {
  return (options.isCapabilityEnabled ?? isInventoryWriteEnabled)(
    "transferWrites",
  );
}

/**
 * Hold the transfer row for the rest of the transaction, provided it is still
 * in `status`. Every step that changes a transfer or its lines takes this
 * lock first, so a line saved under it is seen by the step that moves the
 * transfer on.
 */
export async function lockTransferIn(
  tx: TenantDb,
  transferId: string,
  status: TransferStatus,
): Promise<boolean> {
  const locked = await tx.transferOrder.updateMany({
    where: { id: transferId, status },
    data: { status },
  });
  return locked.count === 1;
}

export async function loadTransfer(
  db: TenantDb,
  transferId: string,
): Promise<TransferWithLines | null> {
  const transfer = (await db.transferOrder.findFirst({
    where: { id: transferId },
    include: { lineItems: { orderBy: { id: "asc" } } },
  })) as TransferWithLines | null;
  // Every step reads the transfer through here, so none of them takes a
  // transfer shipped whole by earlier code for one that ships in parts.
  return (
    transfer && {
      ...transfer,
      shipsInParts: transferShipsInParts(transfer, transfer.lineItems),
    }
  );
}

export type TransferLeg = "shipment" | "receipt";

const LEG_SOURCE_TYPE = {
  shipment: "TransferShipment",
  receipt: "TransferReceipt",
} as const;

export const TRANSFER_SOURCE_TYPES: readonly string[] =
  Object.values(LEG_SOURCE_TYPE);

/** Which leg of a transfer a ledger source type stands for; null for another module's source. */
export function transferLegOf(sourceType: string): TransferLeg | null {
  if (sourceType === LEG_SOURCE_TYPE.shipment) return "shipment";
  if (sourceType === LEG_SOURCE_TYPE.receipt) return "receipt";
  return null;
}

type TransferReason =
  "movement_created" | "movement_received" | "movement_canceled";

export type LineByItem = Map<
  string,
  { shopifyVariantId: string; title: string }
>;

export type BuiltDocument =
  | { ok: true; document: InventoryDocument; lineByItem: LineByItem }
  | { ok: false; error: string };

function transferDocument(
  transfer: { id: string },
  leg: TransferLeg,
  reason: TransferReason,
  desired: InventoryDocument["desired"],
): InventoryDocument {
  return {
    kind: "TRANSFER",
    source: { type: LEG_SOURCE_TYPE[leg], id: transfer.id },
    reason,
    quantityName: "available",
    referenceDocumentUri: `gid://propo/TransferOrder/${transfer.id}`,
    desired,
  };
}

/**
 * The shipment document with nothing left at all: settling it puts back
 * whatever the ledger shows as having left the source. Used when a transfer
 * that will not ship is cancelled.
 */
export function emptyShipmentDocument(transfer: {
  id: string;
}): InventoryDocument {
  return transferDocument(transfer, "shipment", "movement_canceled", []);
}

/**
 * One leg of a transfer as the net change it stands for, a relative change to
 * `available` so that sales made meanwhile are kept. `unitsOf` gives the
 * units of each line: units that left the source for a shipment, units that
 * arrived for a receipt. A line with no units is left out; if the ledger
 * already moved stock for it, settling the document puts that stock back.
 */
async function buildLegDocument(
  db: TenantDb,
  transfer: TransferWithLines,
  leg: TransferLeg,
  reason: TransferReason,
  unitsOf: (line: TransferLine) => number,
): Promise<BuiltDocument> {
  if (transfer.sourceLocationId === transfer.destinationLocationId) {
    return {
      ok: false,
      error: "This transfer has the same source and destination location.",
    };
  }
  const unitsByVariant = new Map<string, number>();
  for (const line of transfer.lineItems) {
    const units = unitsOf(line);
    if (units <= 0) continue;
    unitsByVariant.set(
      line.shopifyVariantId,
      (unitsByVariant.get(line.shopifyVariantId) ?? 0) + units,
    );
  }

  // Every line is looked up, not only the ones with units: a line whose units
  // all went back still has to be named when Shopify refuses its change.
  const items = await findVariantInventoryItems(
    db,
    transfer.lineItems.map((line) => line.shopifyVariantId),
  );
  const unresolved = [...unitsByVariant.keys()]
    .filter((id) => !items.get(id)?.inventoryItemId)
    .map((id) => items.get(id)?.title ?? id);
  if (unresolved.length > 0) {
    return {
      ok: false,
      error: `Shopify inventory is not linked yet for: ${unresolved.join(", ")}. ${SYNC_CATALOG_HINT}, then try again.`,
    };
  }

  const lineByItem: LineByItem = new Map();
  for (const [shopifyVariantId, item] of items) {
    if (item.inventoryItemId) {
      lineByItem.set(item.inventoryItemId, {
        shopifyVariantId,
        title: item.title,
      });
    }
  }
  const desired = [...unitsByVariant].map(([shopifyVariantId, units]) => {
    const item = items.get(shopifyVariantId)!;
    return {
      inventoryItemId: item.inventoryItemId!,
      variantId: ledgerVariantId(shopifyVariantId),
      locationId:
        leg === "shipment"
          ? transfer.sourceLocationId
          : transfer.destinationLocationId,
      delta: leg === "shipment" ? -units : units,
      changeFromQuantity: null,
    };
  });

  return {
    ok: true,
    document: transferDocument(transfer, leg, reason, desired),
    lineByItem,
  };
}

/**
 * What a transfer has taken out of the source: the shipped units of every
 * line, less the units that went back there. On a draft the shipped units are
 * the ones its first shipment takes. `returning` gives the units of each line
 * a close-short is about to put back; without it the units each line already
 * records as returned are used. `withNextShipment` adds the units picked for
 * the next shipment of a transfer in transit that ships in parts.
 */
export async function buildShipmentDocument(
  db: TenantDb,
  transfer: TransferWithLines,
  returning?: (line: TransferLine) => number,
  withNextShipment = false,
): Promise<BuiltDocument> {
  const built = await buildLegDocument(
    db,
    transfer,
    "shipment",
    returning ? "movement_canceled" : "movement_created",
    (line) =>
      transferShipQuantity(line, transfer.shipsInParts) +
      (withNextShipment &&
      transfer.shipsInParts &&
      transfer.status === "IN_TRANSIT"
        ? line.pickedQty
        : 0) -
      (returning ? returning(line) : line.returnedQty),
  );
  if (built.ok && built.document.desired.length === 0 && !returning) {
    return {
      ok: false,
      error:
        transfer.lineItems.length > 0 && transfer.shipsInParts
          ? NO_UNITS_TO_SHIP_MESSAGE
          : "Transfer has no line items",
    };
  }
  return built;
}

/**
 * What a transfer has put into stock at the destination: the units already
 * received and the units counted in for the receipt being posted.
 */
export function buildReceiptDocument(
  db: TenantDb,
  transfer: TransferWithLines,
): Promise<BuiltDocument> {
  return buildLegDocument(
    db,
    transfer,
    "receipt",
    "movement_received",
    (line) => line.receivedQty + line.pendingReceiveQty,
  );
}

/** True when the ledger has applied exactly what the document asks for and nothing is in flight. */
export async function isSettled(
  db: TenantDb,
  document: InventoryDocument,
): Promise<boolean> {
  const state = await readDocumentLedgerState(db, document);
  return !state.unfinishedOperationId && state.outstanding.length === 0;
}

/** The numbers of a line that a transfer's shipment document is built from. */
export const SHIPMENT_NUMBERS = [
  "quantity",
  "pickedQty",
  "shippedQty",
  "returnedQty",
] as const;
/** The numbers of a line that a transfer's receipt document is built from. */
export const RECEIPT_NUMBERS = ["receivedQty", "pendingReceiveQty"] as const;
/** Every number of a line: closing reads all of them to know what is missing. */
export const ALL_LINE_NUMBERS = [
  ...SHIPMENT_NUMBERS,
  ...RECEIPT_NUMBERS,
  "rejectedQty",
] as const;

type LineNumber = (typeof ALL_LINE_NUMBERS)[number];

/**
 * Whether a transfer still stands as a request read it: the same lines, the
 * same way of shipping, and the same `numbers` on every line.
 */
export function standsAsRead(
  read: TransferWithLines,
  now: TransferWithLines | null,
  numbers: readonly LineNumber[],
): boolean {
  if (
    !now ||
    now.shipsInParts !== read.shipsInParts ||
    now.lineItems.length !== read.lineItems.length
  ) {
    return false;
  }
  return read.lineItems.every((line, index) => {
    const other = now.lineItems[index];
    return (
      other.id === line.id &&
      numbers.every(
        (number) => (other[number] ?? null) === (line[number] ?? null),
      )
    );
  });
}

/**
 * The `asRead` check of `settleTransferDocument` for a document built from
 * `numbers` of the transfer as `read`.
 *
 * A request reads the transfer, builds its document and only then records an
 * operation. A transfer's status alone does not stop a request whose read is
 * out of date: a draft stays a draft while its lines are edited, and a
 * transfer stays in transit across receipts and shipments. Settling an older
 * document moves stock towards numbers the transfer no longer has, in either
 * direction. Every step that changes these numbers takes the transfer's lock,
 * so comparing them under that lock, in the recording transaction, means a
 * request with an out-of-date read records and sends nothing.
 */
export const asRead =
  (read: TransferWithLines, numbers: readonly LineNumber[]) =>
  async (tx: TenantDb): Promise<boolean> =>
    standsAsRead(read, await loadTransfer(tx, read.id), numbers);

export type SettleOutcome =
  { ok: true; settle: SettleResult } | { ok: false; error: string };

export interface TransferSettleOptions extends ExecuteInventoryOperationOptions {
  /** Time limits of the transaction that records an operation under the transfer's lock; the database's own when absent. */
  recordLimits?: TransactionLimits;
}

/**
 * Settle a leg's document, recording new operations only while the transfer
 * is still in `whileIn`. `stillAsRead`, when given, is asked under the transfer's
 * lock, in the transaction that records an operation, whether the transfer
 * still stands as the document was built from; if not, nothing is recorded.
 * Nothing is recorded either when that transaction runs out of time waiting
 * for the lock; the caller is told the transfer was busy.
 */
export async function settleTransferDocument(
  db: TenantDb,
  admin: AdminGraphQLClient | null,
  actor: InventoryActor,
  document: InventoryDocument,
  whileIn: TransferStatus,
  options: TransferSettleOptions,
  stillAsRead?: (tx: TenantDb) => Promise<boolean>,
): Promise<SettleOutcome> {
  try {
    return {
      ok: true,
      settle: await settleInventoryDocument(
        db,
        admin,
        {
          ...document,
          actor,
          note: null,
          recordLimits: options.recordLimits,
          holdOpen: async (tx) =>
            (await lockTransferIn(tx, document.source.id, whileIn)) &&
            (!stillAsRead || (await stillAsRead(tx))),
        },
        options,
      ),
    };
  } catch (err) {
    if (
      err instanceof InventoryOperationConflictError ||
      err instanceof InventoryDocumentClosedError
    ) {
      return {
        ok: false,
        error:
          "This transfer was changed while its stock was being moved. Reload the page to see where it stands, then try again.",
      };
    }
    if (err instanceof InventoryDocumentBusyError) {
      // The operation it was about to record was not recorded or sent.
      warnTransferBusy(document.source.id, document.source.type, err);
      return { ok: false, error: TRANSFER_BUSY_MESSAGE };
    }
    if (err instanceof InventoryOperationValidationError) {
      return { ok: false, error: err.message };
    }
    throw err;
  }
}
