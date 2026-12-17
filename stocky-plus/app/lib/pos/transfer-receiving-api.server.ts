/**
 * What the POS transfer-receiving screens read and write. Receiving itself is
 * the transfer service's job; this module checks that the transfer is bound
 * for the POS location and in transit, shapes data for a small screen, and
 * requires a signed-in staff member so every receipt names who posted it.
 * The same rules as the admin screen apply, including the transfer switch.
 */
import type { TenantDb } from "../../tenant/tenant-db.server";
import type { PosTenantContext } from "../../tenant/require-pos-tenant.server";
import { STAFF_REQUIRED_MESSAGE } from "../../services/inventory-writes/actor.server";
import type { AdminGraphQLClient } from "../../services/shopify-gql.server";
import {
  isSwitchedOn,
  isTransferBusy,
  NOT_IN_TRANSIT_MESSAGE,
  SHOPIFY_MANAGED_MESSAGE,
  TRANSFER_BUSY_MESSAGE,
  type TransferSettleOptions,
  warnTransferBusy,
} from "../../services/transfers/transfer-core.server";
import {
  getTransfer,
  getTransferLines,
  TRANSFER_LINE_PAGE_SIZE,
  type TransferHeader,
} from "../../services/transfers/transfer-read.server";
import {
  postTransferReceipt,
  recordTransferReceiptScan,
  setTransferReceiveQuantity,
} from "../../services/transfers/transfer-receiving.server";
import {
  transferShipsInParts,
  transferTotals,
} from "../../services/transfers/transfer-quantities";
import { PosApiError } from "./pos-api.server";
import { requirePosPlanFor } from "./pos-plan.server";
import {
  parseTransferReceiveBody,
  POS_TRANSFER_LIST_MAX,
  POS_TRANSFER_LIST_SIZE,
} from "./transfer-receiving-body";

/** Shown when a transfer is received while the transfer-write kill switch is off. */
export const POS_TRANSFERS_OFF_MESSAGE =
  "Receiving transfers is turned off for this store, so nothing was received and no stock changed.";

/** The POS location as a Shopify GID, required to receive a transfer. */
export function requireTransferLocation(location: string | null): string {
  if (location === null) {
    throw new PosApiError(
      400,
      "bad_request",
      "Choose a location in POS before receiving a transfer.",
    );
  }
  return location;
}

export type PosReceivableTransfer = {
  id: string;
  /** Where it was sent from, or null when that location is not in the catalog any more. */
  sourceName: string | null;
  /** ISO time the transfer left the source, or null. */
  shippedAt: string | null;
  shippedUnits: number;
  outstandingUnits: number;
  countedInUnits: number;
  /** Units that have not left the source yet; 0 unless the transfer is sent in several shipments. */
  toShipUnits: number;
};

export type PosTransferList = {
  receivingEnabled: boolean;
  transfers: PosReceivableTransfer[];
  hasMore: boolean;
};

export type PosTransferLine = {
  lineId: string;
  variantGid: string;
  name: string;
  sku: string | null;
  barcode: string | null;
  shippedQty: number;
  receivedQty: number;
  rejectedQty: number;
  /** Units counted in for the next receipt. */
  countedInQty: number;
  /** Shipped units nobody has accounted for yet. */
  outstandingQty: number;
};

export type PosTransferSheet = {
  receivingEnabled: boolean;
  transfer: {
    id: string;
    shippedUnits: number;
    receivedUnits: number;
    countedInUnits: number;
    outstandingUnits: number;
    /** Units that have not left the source yet; 0 unless the transfer is sent in several shipments. */
    toShipUnits: number;
  };
  /**
   * Lines with shipped units still to account for or units counted in, one
   * page. A line whose units have not left the source is not listed: there is
   * nothing of it to receive yet.
   */
  lines: PosTransferLine[];
  hasMoreLines: boolean;
  /** Every shipped unit is received or rejected; nothing is left to do. */
  completed: boolean;
};

export type PosTransferReceiveResponse =
  | {
      ok: true;
      /** The scanned item, for a scan. */
      scanned: { title: string; countedIn: number; outstanding: number } | null;
      /** Set for a posted receipt. */
      posted: { receivedUnits: number; completed: boolean; alreadyDone: boolean } | null;
      /** Null when it could not be read back; the screen reloads it itself. */
      sheet: PosTransferSheet | null;
    }
  | { ok: false; message: string; sheet: PosTransferSheet | null };

export type TransferReceivingDeps = {
  adminFor: (shopDomain: string) => Promise<AdminGraphQLClient>;
  stock?: TransferSettleOptions;
};

const switchedOn = (deps: Pick<TransferReceivingDeps, "stock">) =>
  isSwitchedOn(deps.stock ?? {});

/** The transfer, provided it is bound for the POS location and in transit. */
async function openTransfer(
  db: TenantDb,
  transferId: string,
  locationGid: string,
  /** A finished transfer is let through to read, or to confirm a post that already went through. */
  allowReceived = false,
): Promise<TransferHeader> {
  // Read the way the admin screen reads it, so a transfer sent in several
  // shipments is known as one: its lines then count what has shipped, not
  // what is picked for the next shipment.
  const transfer = await getTransfer(db, transferId);
  if (!transfer) {
    throw new PosApiError(404, "not_found", "This transfer wasn’t found.");
  }
  if (transfer.destinationLocationId !== locationGid) {
    throw new PosApiError(
      409,
      "conflict",
      "This transfer is going to a different location. Receive it there.",
    );
  }
  if (
    transfer.status !== "IN_TRANSIT" &&
    !(allowReceived && transfer.status === "RECEIVED")
  ) {
    throw new PosApiError(409, "conflict", NOT_IN_TRANSIT_MESSAGE);
  }
  if (transfer.shopifyTransferId) {
    throw new PosApiError(409, "conflict", SHOPIFY_MANAGED_MESSAGE);
  }
  return transfer;
}

/** Transfers whose lines are read together; keeps one batch of rows in memory at a time. */
const LIST_TOTALS_BATCH = 20;

/**
 * Where the units of each listed transfer stand. The lines are read a few
 * transfers at a time and folded into totals before the next batch, so a long
 * list never holds every line in memory at once, and the totals still come
 * from the one set of quantity rules the rest of the app uses.
 */
async function transferListTotals(
  db: TenantDb,
  transfers: ReadonlyArray<{ id: string; shipsInParts: boolean }>,
): Promise<Map<string, ReturnType<typeof transferTotals>>> {
  const totals = new Map<string, ReturnType<typeof transferTotals>>();
  for (let start = 0; start < transfers.length; start += LIST_TOTALS_BATCH) {
    const batch = transfers.slice(start, start + LIST_TOTALS_BATCH);
    const lines = (await db.transferLineItem.findMany({
      where: { transferOrderId: { in: batch.map((transfer) => transfer.id) } },
      select: {
        transferOrderId: true,
        quantity: true,
        pickedQty: true,
        shippedQty: true,
        receivedQty: true,
        pendingReceiveQty: true,
        rejectedQty: true,
        returnedQty: true,
      },
    })) as Array<
      Parameters<typeof transferTotals>[1][number] & {
        transferOrderId: string;
        shippedQty: number | null;
      }
    >;
    const byTransfer = new Map<string, typeof lines>();
    for (const line of lines) {
      const own = byTransfer.get(line.transferOrderId);
      if (own) own.push(line);
      else byTransfer.set(line.transferOrderId, [line]);
    }
    for (const transfer of batch) {
      const own = byTransfer.get(transfer.id) ?? [];
      totals.set(
        transfer.id,
        transferTotals(
          "IN_TRANSIT",
          own,
          transferShipsInParts({ status: "IN_TRANSIT", shipsInParts: transfer.shipsInParts }, own),
        ),
      );
    }
  }
  return totals;
}

/**
 * The most transfers in transit the list is put in order from, the latest
 * sent first. Whether a transfer has units to receive depends on its lines,
 * which a database filter cannot add up, so the order is made here, from
 * totals that are folded one batch of transfers at a time.
 */
export const POS_TRANSFER_SCAN_SIZE = POS_TRANSFER_LIST_MAX;

export async function listReceivableTransfers(
  db: TenantDb,
  locationGid: string,
  deps: Pick<TransferReceivingDeps, "stock"> = {},
  limit: number = POS_TRANSFER_LIST_SIZE,
): Promise<PosTransferList> {
  const scan = Math.max(limit, POS_TRANSFER_SCAN_SIZE);
  const rows = (await db.transferOrder.findMany({
    where: {
      status: "IN_TRANSIT",
      shopifyTransferId: null,
      destinationLocationId: locationGid,
    },
    select: {
      id: true,
      sourceLocationId: true,
      shippedAt: true,
      shipsInParts: true,
    },
    orderBy: [{ shippedAt: "desc" }, { id: "desc" }],
    // One more than is put in order, to know whether more exist.
    take: scan + 1,
  })) as Array<{
    id: string;
    sourceLocationId: string;
    shippedAt: Date | null;
    shipsInParts: boolean;
  }>;
  const scanned = rows.slice(0, scan);
  // A transfer sent in parts stays in transit between shipments with nothing
  // to receive. Those go after the transfers someone can act on now, so they
  // never take the place of one of them on the list. Each group keeps the
  // latest sent first. The totals are read one batch of transfers at a time,
  // and no further once the list is full of transfers with units to receive.
  const totalsById = new Map<string, ReturnType<typeof transferTotals>>();
  const withWork: typeof scanned = [];
  const waiting: typeof scanned = [];
  for (
    let start = 0;
    start < scanned.length && withWork.length < limit;
    start += LIST_TOTALS_BATCH
  ) {
    const batch = scanned.slice(start, start + LIST_TOTALS_BATCH);
    for (const [id, totals] of await transferListTotals(db, batch)) {
      totalsById.set(id, totals);
    }
    for (const row of batch) {
      const totals = totalsById.get(row.id);
      const hasWork =
        totals !== undefined &&
        (totals.outstandingUnits > 0 || totals.countedInUnits > 0);
      (hasWork ? withWork : waiting).push(row);
    }
  }
  const page = [...withWork, ...waiting].slice(0, limit);
  const sources = page.length
    ? ((await db.shopifyLocationFact.findMany({
        where: {
          shopifyGid: { in: [...new Set(page.map((row) => row.sourceLocationId))] },
          existenceState: "LIVE",
        },
        select: { shopifyGid: true, name: true },
      })) as Array<{ shopifyGid: string; name: string }>)
    : [];
  const sourceName = new Map(sources.map((row) => [row.shopifyGid, row.name]));
  return {
    receivingEnabled: switchedOn(deps),
    hasMore: rows.length > limit,
    transfers: page.map((row) => {
      const totals = totalsById.get(row.id) as ReturnType<typeof transferTotals>;
      return {
        id: row.id,
        sourceName: sourceName.get(row.sourceLocationId) ?? null,
        shippedAt: row.shippedAt ? row.shippedAt.toISOString() : null,
        shippedUnits: totals.shipUnits,
        outstandingUnits: totals.outstandingUnits,
        countedInUnits: totals.countedInUnits,
        toShipUnits: totals.toShipUnits,
      };
    }),
  };
}

async function buildSheet(
  db: TenantDb,
  transfer: Pick<TransferHeader, "id" | "status" | "shipsInParts">,
  deps: Pick<TransferReceivingDeps, "stock">,
): Promise<PosTransferSheet> {
  const page = await getTransferLines(db, {
    transfer,
    filter: "receivable",
    page: 1,
  });
  return {
    receivingEnabled: switchedOn(deps),
    transfer: {
      id: transfer.id,
      shippedUnits: page.totals.shipUnits,
      receivedUnits: page.totals.receivedUnits,
      countedInUnits: page.totals.countedInUnits,
      outstandingUnits: page.totals.outstandingUnits,
      toShipUnits: page.totals.toShipUnits,
    },
    lines: page.lines.map((line) => ({
      lineId: line.id,
      variantGid: line.shopifyVariantId,
      name: line.title,
      sku: line.sku,
      barcode: line.barcode,
      shippedQty: line.shipQty,
      receivedQty: line.receivedQty,
      rejectedQty: line.rejectedQty,
      countedInQty: line.pendingReceiveQty,
      outstandingQty: line.outstandingQty,
    })),
    hasMoreLines: page.total > TRANSFER_LINE_PAGE_SIZE,
    completed: transfer.status === "RECEIVED",
  };
}

export async function getTransferReceiveSheet(
  db: TenantDb,
  transferId: string,
  locationGid: string,
  deps: Pick<TransferReceivingDeps, "stock"> = {},
): Promise<PosTransferSheet> {
  const transfer = await openTransfer(db, transferId, locationGid, true);
  return buildSheet(db, transfer, deps);
}

/** The sheet after a change; a failure reading it must not undo the answer. */
async function sheetAfter(
  db: TenantDb,
  transferId: string,
  deps: Pick<TransferReceivingDeps, "stock">,
): Promise<PosTransferSheet | null> {
  try {
    // Posting the last units finishes the transfer, so it is read as it now is.
    const transfer = await getTransfer(db, transferId);
    return transfer ? await buildSheet(db, transfer, deps) : null;
  } catch (error) {
    console.error("POS transfer receiving could not reload the transfer", {
      transferId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/**
 * Count units in, set a line's count, or post what is counted in. A request
 * the transfer rules refuse comes back as `ok: false` with the reason to
 * show, not as an HTTP error. Scans are not idempotent (each adds units);
 * setting a count and posting are safe to repeat.
 */
export async function receiveTransferAtPos(
  context: PosTenantContext,
  transferId: string,
  locationGid: string,
  body: unknown,
  deps: TransferReceivingDeps,
): Promise<PosTransferReceiveResponse> {
  const { db, actor } = context;
  // Receiving here only ever works on a transfer already in transit
  // (`openTransfer`), which a shop may finish without an active plan.
  await requirePosPlanFor("finish", db);
  if (!actor.shopifyUserId) {
    throw new PosApiError(403, "forbidden", STAFF_REQUIRED_MESSAGE);
  }
  const request = parseTransferReceiveBody(body);
  // A post may come after one whose answer was lost: let a finished transfer
  // through so the retry hears that it is already recorded.
  const open = await openTransfer(db, transferId, locationGid, request.intent === "post");

  const refuse = async (message: string): Promise<PosTransferReceiveResponse> => ({
    ok: false,
    message,
    sheet: await sheetAfter(db, transferId, deps),
  });
  // Confirming a finished transfer sends nothing, so the switch does not matter.
  if (open.status !== "RECEIVED" && !switchedOn(deps)) return refuse(POS_TRANSFERS_OFF_MESSAGE);
  // A step that ran out of time behind another request on the transfer is
  // refused like any other, with the sheet as the transfer now stands.
  const busy = (err: unknown) => {
    if (!isTransferBusy(err)) throw err;
    warnTransferBusy(transferId, `pos ${request.intent}`, err);
    return null;
  };

  if (request.intent === "scan") {
    const result = await recordTransferReceiptScan(db, {
      transferId,
      code: request.code,
      quantity: request.quantity,
    }).catch(busy);
    if (!result) return refuse(TRANSFER_BUSY_MESSAGE);
    if (!result.ok) return refuse(result.error);
    return {
      ok: true,
      scanned: {
        title: result.title,
        countedIn: result.countedIn,
        outstanding: result.outstanding,
      },
      posted: null,
      sheet: await sheetAfter(db, transferId, deps),
    };
  }

  if (request.intent === "set") {
    const result = await setTransferReceiveQuantity(db, {
      lineId: request.lineId,
      quantity: request.quantity,
      transferId,
    }).catch(busy);
    if (!result) return refuse(TRANSFER_BUSY_MESSAGE);
    if (!result.ok) return refuse(result.error);
    return {
      ok: true,
      scanned: null,
      posted: null,
      sheet: await sheetAfter(db, transferId, deps),
    };
  }

  const admin = await deps.adminFor(context.shop.myshopifyDomain);
  const result = await postTransferReceipt(
    db,
    admin,
    actor,
    transferId,
    deps.stock ?? {},
  ).catch(busy);
  if (!result) return refuse(TRANSFER_BUSY_MESSAGE);
  if (!result.ok) {
    const detail = result.problems.length
      ? ` ${result.problems.map((problem) => problem.message).join(" ")}`
      : "";
    return refuse(`${result.error}${detail}`);
  }
  return {
    ok: true,
    scanned: null,
    posted: {
      receivedUnits: result.receivedUnits,
      completed: result.completed,
      alreadyDone: result.alreadyDone,
    },
    sheet: await sheetAfter(db, transferId, deps),
  };
}
