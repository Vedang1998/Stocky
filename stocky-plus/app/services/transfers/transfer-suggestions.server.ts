import type { TenantDb } from "../../tenant/tenant-db.server";
import {
  listSyncedLocations,
  type SyncedLocation,
} from "../inventory-writes/locations.server";
import type { InventoryActor } from "../inventory-writes/types";
import {
  findTrackedInventoryItemIds,
  findVariantsById,
} from "../inventory-writes/variant-items.server";
import type { TransferLineQuantities } from "./transfer-quantities";
import {
  MAX_OPEN_LINES_READ,
  MAX_OPEN_TRANSFERS_READ,
  MAX_SOURCE_LOCATIONS,
  MAX_SUGGESTION_ITEMS,
  comingUnits,
  groupSuggestionsBySource,
  isBelowMinimum,
  promisedUnits,
  suggestTransfer,
  type SuggestionSource,
  type TransferSuggestion,
} from "./transfer-suggestions";
import { createTransferWithItems } from "./transfer.server";

/** Lists longer than this are looked up in several queries. */
const LOOKUP_CHUNK = 2_000;
/** Open transfers whose lines are asked for in one query. */
const TRANSFER_CHUNK = 100;

function chunked<T>(values: readonly T[], size = LOOKUP_CHUNK): T[][] {
  const chunks: T[][] = [];
  for (let start = 0; start < values.length; start += size) {
    chunks.push(values.slice(start, start + size));
  }
  return chunks;
}

/**
 * How much one request reads. Every read below is held to one of these, so
 * the rows a request brings into memory do not grow with the shop: at most
 * `items` levels and `items` stock figures at the location, `openTransfers`
 * transfers with `openLines` of their lines, and `items` x `sourceLocations`
 * stock figures and levels at the sources.
 */
export interface SuggestionLimits {
  items: number;
  openTransfers: number;
  openLines: number;
  sourceLocations: number;
}

const DEFAULT_LIMITS: SuggestionLimits = {
  items: MAX_SUGGESTION_ITEMS,
  openTransfers: MAX_OPEN_TRANSFERS_READ,
  openLines: MAX_OPEN_LINES_READ,
  sourceLocations: MAX_SOURCE_LOCATIONS,
};

export interface SuggestionOptions {
  /** Take stock from this location only; null or absent for any location. */
  sourceLocationId?: string | null;
  limits?: Partial<SuggestionLimits>;
}

export type TransferSuggestionsRead =
  | {
      ok: true;
      destination: { id: string; name: string };
      /** The one location stock is taken from, when one was named. */
      onlySource: { id: string; name: string } | null;
      /** One per item below its Minimum, with or without a source. */
      suggestions: TransferSuggestion[];
      /** Items that have a Minimum at the location and were worked through. */
      itemsChecked: number;
      /** More items have a Minimum here than one page works through. */
      capped: boolean;
      /**
       * Items with a Minimum here that could not be judged: gone from the
       * catalog, not tracked in Shopify, or with no synced stock figure at
       * this location.
       */
      leftOut: number;
      /** Open transfers hold more than was read for units coming and promised. */
      openTransfersCapped: boolean;
    }
  | { ok: false; message: string };

export const UNKNOWN_DESTINATION_MESSAGE =
  "Choose one of the shop's active locations to see what it is short of.";
export const UNKNOWN_SOURCE_MESSAGE =
  "Choose another of the shop's active locations to take stock from.";
export const tooManySourcesMessage = (limit: number) =>
  `This shop has more than ${limit} other active locations. Choose the one location to take stock from.`;

interface OpenLine extends TransferLineQuantities {
  transferOrderId: string;
  shopifyVariantId: string;
}

interface OpenTransfer {
  id: string;
  status: string;
  sourceLocationId: string;
  destinationLocationId: string;
  shipsInParts: boolean;
}

/**
 * Units open transfers already bring to a location or take from it, per item.
 * Keys are `<locationId> <variantId>`; a space is in neither.
 *
 * Transfers are read newest first, and their lines a hundred transfers at a
 * time until `openLines` lines have been read. `capped` says that transfers
 * or lines were left unread.
 */
async function readOpenTransferUnits(
  db: TenantDb,
  variantIds: readonly string[],
  limits: SuggestionLimits,
): Promise<{
  coming: Map<string, number>;
  promised: Map<string, number>;
  capped: boolean;
}> {
  const coming = new Map<string, number>();
  const promised = new Map<string, number>();
  const transfers = (await db.transferOrder.findMany({
    where: { status: { in: ["DRAFT", "IN_TRANSIT"] } },
    select: {
      id: true,
      status: true,
      sourceLocationId: true,
      destinationLocationId: true,
      shipsInParts: true,
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: limits.openTransfers + 1,
  })) as OpenTransfer[];
  let capped = transfers.length > limits.openTransfers;
  const read = transfers.slice(0, limits.openTransfers);
  if (read.length === 0 || variantIds.length === 0) {
    return { coming, promised, capped };
  }

  const add = (totals: Map<string, number>, key: string, units: number) => {
    if (units > 0) totals.set(key, (totals.get(key) ?? 0) + units);
  };
  let budget = limits.openLines;
  for (const group of chunked(read, TRANSFER_CHUNK)) {
    const byId = new Map(group.map((transfer) => [transfer.id, transfer]));
    const rows = (await db.transferLineItem.findMany({
      where: {
        transferOrderId: { in: [...byId.keys()] },
        shopifyVariantId: { in: [...variantIds] },
      },
      select: {
        transferOrderId: true,
        shopifyVariantId: true,
        quantity: true,
        pickedQty: true,
        shippedQty: true,
        receivedQty: true,
        pendingReceiveQty: true,
        rejectedQty: true,
        returnedQty: true,
      },
      orderBy: { id: "asc" },
      // One more than is left, to know that lines were left unread.
      take: budget + 1,
    })) as OpenLine[];
    const lines = rows.slice(0, budget);
    budget -= lines.length;
    for (const line of lines) {
      const transfer = byId.get(line.transferOrderId);
      if (!transfer) continue;
      // A line of a transfer that ships in parts says what it shipped; one
      // shipped whole by older code does not, and has nothing left to ship.
      const inParts = transfer.shipsInParts && line.shippedQty != null;
      add(
        coming,
        `${transfer.destinationLocationId} ${line.shopifyVariantId}`,
        comingUnits(transfer.status, line, inParts),
      );
      add(
        promised,
        `${transfer.sourceLocationId} ${line.shopifyVariantId}`,
        promisedUnits(transfer.status, line, inParts),
      );
    }
    if (rows.length > lines.length) {
      // The budget is spent: older transfers are not asked for at all.
      capped = true;
      break;
    }
  }
  return { coming, promised, capped };
}

/**
 * What a location is short of, and where the units could come from.
 *
 * An item is short when its available stock there, plus what open transfers
 * already bring, is below the Minimum set for it at that location on the
 * replenishment levels page. Stock figures are the synced ones; nothing is
 * asked of Shopify. Stock and levels at the other locations are read for the
 * short items only.
 */
export async function readTransferSuggestions(
  db: TenantDb,
  destinationLocationId: string | null,
  options: SuggestionOptions = {},
): Promise<TransferSuggestionsRead> {
  const limits = { ...DEFAULT_LIMITS, ...options.limits };
  const locations = await listSyncedLocations(db);
  const active = locations.filter((location) => location.isActive);
  const destination = active.find(
    (location) => location.id === destinationLocationId,
  );
  if (!destination) return { ok: false, message: UNKNOWN_DESTINATION_MESSAGE };

  let sources = active.filter((location) => location.id !== destination.id);
  let onlySource: { id: string; name: string } | null = null;
  if (options.sourceLocationId != null) {
    const named = sources.find(
      (location) => location.id === options.sourceLocationId,
    );
    if (!named) return { ok: false, message: UNKNOWN_SOURCE_MESSAGE };
    sources = [named];
    onlySource = { id: named.id, name: named.name };
  } else if (sources.length > limits.sourceLocations) {
    return {
      ok: false,
      message: tooManySourcesMessage(limits.sourceLocations),
    };
  }

  const rules = (await db.replenishmentVariantRule.findMany({
    where: { scopeKey: destination.id, minimumQuantity: { not: null } },
    select: {
      variantGid: true,
      minimumQuantity: true,
      shelfLimitQuantity: true,
    },
    orderBy: { variantGid: "asc" },
    take: limits.items + 1,
  })) as Array<{
    variantGid: string;
    minimumQuantity: number;
    shelfLimitQuantity: number | null;
  }>;
  const checked = rules.slice(0, limits.items);
  const result = {
    ok: true as const,
    destination: { id: destination.id, name: destination.name },
    onlySource,
    suggestions: [] as TransferSuggestion[],
    itemsChecked: checked.length,
    capped: rules.length > limits.items,
    leftOut: 0,
    openTransfersCapped: false,
  };
  if (checked.length === 0) return result;

  const variantIds = checked.map((rule) => rule.variantGid);
  const variants = await findVariantsById(db, variantIds);
  const itemIds = [...variants.values()].flatMap((variant) =>
    variant.inventoryItemId ? [variant.inventoryItemId] : [],
  );
  const [tracked, here, open] = await Promise.all([
    findTrackedInventoryItemIds(db, itemIds),
    readAvailable(db, itemIds, [destination], false),
    readOpenTransferUnits(db, variantIds, limits),
  ]);
  result.openTransfersCapped = open.capped;

  // The items that are short, before anything is read at another location.
  const short: Array<{
    rule: (typeof checked)[number];
    itemId: string;
    title: string;
    sku: string | null;
    available: number;
    coming: number;
  }> = [];
  for (const rule of checked) {
    const variant = variants.get(rule.variantGid);
    const itemId = variant?.inventoryItemId;
    const available = itemId
      ? here.get(`${destination.id} ${itemId}`)
      : undefined;
    if (!variant || !itemId || !tracked.has(itemId) || available == null) {
      result.leftOut += 1;
      continue;
    }
    const coming = open.coming.get(`${destination.id} ${rule.variantGid}`) ?? 0;
    if (isBelowMinimum(rule.minimumQuantity, available, coming)) {
      short.push({
        rule,
        itemId,
        title: variant.title,
        sku: variant.sku,
        available,
        coming,
      });
    }
  }
  if (short.length === 0) return result;

  const [there, minimums] = await Promise.all([
    readAvailable(
      db,
      short.map((item) => item.itemId),
      sources,
      true,
    ),
    readMinimums(
      db,
      short.map((item) => item.rule.variantGid),
      sources,
    ),
  ]);
  for (const item of short) {
    const variantId = item.rule.variantGid;
    const from: SuggestionSource[] = sources.map((location) => ({
      locationId: location.id,
      name: location.name,
      available: there.get(`${location.id} ${item.itemId}`) ?? null,
      minimum: minimums.get(`${location.id} ${variantId}`) ?? null,
      promised: open.promised.get(`${location.id} ${variantId}`) ?? 0,
    }));
    const suggestion = suggestTransfer({
      variantId,
      title: item.title,
      sku: item.sku,
      minimum: item.rule.minimumQuantity,
      shelfLimit: item.rule.shelfLimitQuantity,
      available: item.available,
      coming: item.coming,
      sources: from,
    });
    if (suggestion) result.suggestions.push(suggestion);
  }
  return result;
}

/**
 * Synced available units of the given items at the given locations, keyed
 * `<locationId> <inventoryItemId>`. With `inStockOnly`, only figures above
 * zero are read: a location with none has nothing to spare.
 */
async function readAvailable(
  db: TenantDb,
  inventoryItemIds: readonly string[],
  locations: readonly SyncedLocation[],
  inStockOnly: boolean,
): Promise<Map<string, number>> {
  const available = new Map<string, number>();
  if (locations.length === 0) return available;
  for (const part of chunked(inventoryItemIds)) {
    const rows = (await db.shopifyInventoryLevelFact.findMany({
      where: {
        inventoryItemGid: { in: part },
        locationGid: { in: locations.map((location) => location.id) },
        existenceState: "LIVE",
        deletedAt: null,
        isActive: true,
        availableQuantity: inStockOnly ? { gt: 0 } : { not: null },
      },
      select: {
        inventoryItemGid: true,
        locationGid: true,
        availableQuantity: true,
      },
    })) as Array<{
      inventoryItemGid: string;
      locationGid: string;
      availableQuantity: number;
    }>;
    for (const row of rows) {
      available.set(
        `${row.locationGid} ${row.inventoryItemGid}`,
        row.availableQuantity,
      );
    }
  }
  return available;
}

/** The Minimum set for each item at the given locations, keyed `<locationId> <variantId>`. */
async function readMinimums(
  db: TenantDb,
  variantIds: readonly string[],
  locations: readonly SyncedLocation[],
): Promise<Map<string, number>> {
  const minimums = new Map<string, number>();
  if (locations.length === 0) return minimums;
  for (const part of chunked(variantIds)) {
    const rows = (await db.replenishmentVariantRule.findMany({
      where: {
        variantGid: { in: part },
        scopeKey: { in: locations.map((location) => location.id) },
        minimumQuantity: { not: null },
      },
      select: { variantGid: true, scopeKey: true, minimumQuantity: true },
    })) as Array<{
      variantGid: string;
      scopeKey: string;
      minimumQuantity: number;
    }>;
    for (const row of rows) {
      minimums.set(`${row.scopeKey} ${row.variantGid}`, row.minimumQuantity);
    }
  }
  return minimums;
}

export type StartSuggestedTransferResult =
  | { ok: true; transferId: string; items: number }
  | { ok: false; error: string };

export const NOTHING_SUGGESTED_MESSAGE =
  "Nothing is suggested from that location any more. The list below is the current one.";

/**
 * Start a draft transfer with what is suggested from one source right now.
 * The items and quantities are worked out again here; nothing the browser
 * sent decides them. The draft is created with its lines in one transaction,
 * so no empty draft is left when it cannot be. A draft changes no stock: it
 * is edited and shipped like any other.
 *
 * `onlyThisSource` says the list was shown for that one source (everything it
 * can give), not for any location (what it is the best source for).
 */
export async function startSuggestedTransfer(
  db: TenantDb,
  input: {
    shop: string;
    destinationLocationId: string | null;
    sourceLocationId: string | null;
    onlyThisSource?: boolean;
    actor: InventoryActor;
  },
  limits?: Partial<SuggestionLimits>,
): Promise<StartSuggestedTransferResult> {
  const read = await readTransferSuggestions(db, input.destinationLocationId, {
    sourceLocationId: input.onlyThisSource ? input.sourceLocationId : null,
    limits,
  });
  if (!read.ok) return { ok: false, error: read.message };
  const group = groupSuggestionsBySource(read.suggestions).groups.find(
    (candidate) => candidate.locationId === input.sourceLocationId,
  );
  if (!group) return { ok: false, error: NOTHING_SUGGESTED_MESSAGE };

  const created = await createTransferWithItems(db, {
    shop: input.shop,
    sourceLocationId: group.locationId,
    destinationLocationId: read.destination.id,
    notes:
      `Started from suggested transfers: items below their minimum at ${read.destination.name}.`.slice(
        0,
        500,
      ),
    actor: input.actor,
    items: group.lines.map((line) => ({
      shopifyVariantId: line.variantId,
      quantity: line.quantity,
    })),
  });
  if (!created.ok) return { ok: false, error: created.error };
  return {
    ok: true,
    transferId: created.transferId,
    items: group.lines.length,
  };
}
