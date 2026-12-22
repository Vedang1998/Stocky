import type {
  ReceivableTransfer,
  TransferListResponse,
  TransferReceiveResponse,
  TransferSheet,
} from "./api-types";
import {
  call,
  failure,
  isUnsure,
  withLocation,
  type FetchLike,
  type Result,
} from "./receiving";

export const TRANSFER_MESSAGES = {
  noLocation: "Choose a location in POS before receiving a transfer.",
  scanUnsure:
    "ProPo couldn't confirm that scan. Check the count shown for the item before scanning again.",
  countUnsure: "ProPo couldn't confirm that count. Check the count shown, then try again.",
  notFound: "This transfer wasn't found. It may have been cancelled or already received.",
  postUnsure:
    "ProPo couldn't confirm the receipt. Tap Post receipt again; units Shopify already has are not added twice.",
} as const;

/** First page of the transfer list, and how many more each "Show more" asks for. */
export const TRANSFER_LIST_FIRST = 20;
export const TRANSFER_LIST_STEP = 20;
/** The most the app returns in one list: the transfers sent last. */
export const TRANSFER_LIST_MAX = 100;
/**
 * Said under a list of that length when more transfers are in transit. The
 * oldest shipment is the one most likely to be waiting, and it is not on this
 * list, so the line says where it can be received (SEC206-N2).
 */
export const OLDER_TRANSFERS_NOTE = `Only the ${TRANSFER_LIST_MAX} transfers sent last are shown here. Receive an older one from Transfers in ProPo on the web.`;

/** The size to ask for after "Show more", or null when the list is already as long as it gets. */
export function nextTransferLimit(limit: number): number | null {
  return limit >= TRANSFER_LIST_MAX ? null : Math.min(limit + TRANSFER_LIST_STEP, TRANSFER_LIST_MAX);
}

export async function loadTransfers(
  fetchImpl: FetchLike,
  locationId: number | null,
  signal?: AbortSignal,
  limit: number = TRANSFER_LIST_FIRST,
): Promise<Result<TransferListResponse> | null> {
  if (locationId === null) return failure(TRANSFER_MESSAGES.noLocation);
  const extra: Record<string, string> = limit > TRANSFER_LIST_FIRST ? { limit: String(limit) } : {};
  return call<TransferListResponse>(fetchImpl, withLocation("/api/pos/transfers", locationId, extra), {
    signal,
  });
}

export async function loadTransferSheet(
  fetchImpl: FetchLike,
  locationId: number | null,
  transferId: string,
  signal?: AbortSignal,
): Promise<Result<TransferSheet> | null> {
  if (locationId === null) return failure(TRANSFER_MESSAGES.noLocation);
  return call<TransferSheet>(
    fetchImpl,
    withLocation(`/api/pos/transfers/${encodeURIComponent(transferId)}`, locationId),
    { signal },
    TRANSFER_MESSAGES.notFound,
  );
}

async function send(
  fetchImpl: FetchLike,
  locationId: number | null,
  transferId: string,
  body: object,
  unsureMessage: string,
): Promise<Result<TransferReceiveResponse>> {
  if (locationId === null) return failure(TRANSFER_MESSAGES.noLocation);
  const result = await call<TransferReceiveResponse>(
    fetchImpl,
    withLocation(`/api/pos/transfers/${encodeURIComponent(transferId)}`, locationId),
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    },
    TRANSFER_MESSAGES.notFound,
  );
  return isUnsure(result) ? failure(unsureMessage) : (result as Result<TransferReceiveResponse>);
}

/** Count `quantity` units of a scanned item in. Not safe to repeat blindly. */
export function sendTransferScan(
  fetchImpl: FetchLike,
  locationId: number | null,
  transferId: string,
  code: string,
  quantity = 1,
) {
  return send(
    fetchImpl,
    locationId,
    transferId,
    { intent: "scan", code, quantity },
    TRANSFER_MESSAGES.scanUnsure,
  );
}

/** Set how many units of a line are counted in. Safe to repeat. */
export function sendTransferCount(
  fetchImpl: FetchLike,
  locationId: number | null,
  transferId: string,
  lineId: string,
  quantity: number,
) {
  return send(
    fetchImpl,
    locationId,
    transferId,
    { intent: "set", lineId, quantity },
    TRANSFER_MESSAGES.countUnsure,
  );
}

/** Add the counted-in units to stock. Safe to repeat: only what Shopify lacks is sent. */
export function postTransferReceipt(
  fetchImpl: FetchLike,
  locationId: number | null,
  transferId: string,
) {
  return send(fetchImpl, locationId, transferId, { intent: "post" }, TRANSFER_MESSAGES.postUnsure);
}

/** The most a line's count can be: what is counted in plus what is still unaccounted for. */
export function mostCountedIn(line: { countedInQty: number; outstandingQty: number }): number {
  return line.countedInQty + line.outstandingQty;
}

export function describeTransfer(transfer: ReceivableTransfer, now: number): string {
  const toShip = transfer.toShipUnits ?? 0;
  // Everything sent so far is in stock and more is coming: nothing to do yet.
  const waiting = toShip > 0 && transfer.outstandingUnits === 0 && transfer.countedInUnits === 0;
  const units = waiting
    ? "Nothing to receive yet"
    : `${transfer.outstandingUnits} of ${transfer.shippedUnits} units to receive`;
  const counted = transfer.countedInUnits > 0 ? ` · ${transfer.countedInUnits} counted in` : "";
  const coming = toShip > 0 ? ` · ${toShip} still to ship` : "";
  const what = `${units}${counted}${coming}`;
  if (!transfer.shippedAt) return what;
  const days = Math.floor(Math.max(0, now - Date.parse(transfer.shippedAt)) / 86_400_000);
  const sent = days === 0 ? "Sent today" : `Sent ${days} d ago`;
  return `${sent} · ${what}`;
}

/** What to say about units of a transfer that have not left the other location, or null when there are none. */
export function describeStillToShip(toShipUnits: number | undefined): string | null {
  if (!toShipUnits || toShipUnits <= 0) return null;
  return toShipUnits === 1
    ? "1 more unit has not been sent yet. It appears here once it leaves the other location."
    : `${toShipUnits} more units have not been sent yet. They appear here once they leave the other location.`;
}

/** The row heading: where it came from, or a short id when that is not known. */
export function transferHeading(transfer: ReceivableTransfer): string {
  return transfer.sourceName
    ? `From ${transfer.sourceName}`
    : `Transfer …${transfer.id.slice(-6)}`;
}
