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
  MAX_OPEN_TRANSFERS_READ,
  MAX_SUGGESTION_ITEMS,
  comingUnits,
  groupSuggestionsBySource,
  promisedUnits,
  suggestTransfer,
  type SuggestionSource,
  type TransferSuggestion,
} from "./transfer-suggestions";
import { addTransferItems, createTransfer } from "./transfer.server";

/** Lists longer than this are looked up in several queries. */
const LOOKUP_CHUNK = 2_000;

function chunked<T>(values: readonly T[], size = LOOKUP_CHUNK): T[][] {
  const chunks: T[][] = [];
  for (let start = 0; start < values.length; start += size) {
    chunks.push(values.slice(start, start + size));
  }
  return chunks;
}

export type TransferSuggestionsRead =
  | {
      ok: true;
      destination: { id: string; name: string };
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
      /** More transfers are open than were read for units coming and promised. */
      openTransfersCapped: boolean;
    }
  | { ok: false; message: string };

/** How much one page reads; smaller in tests. */
export interface SuggestionLimits {
  items: number;
  openTransfers: number;
}

const DEFAULT_LIMITS: SuggestionLimits = {
  items: MAX_SUGGESTION_ITEMS,
  openTransfers: MAX_OPEN_TRANSFERS_READ,
};

export const UNKNOWN_DESTINATION_MESSAGE =
  "Choose one of the shop's active locations to see what it is short of.";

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
 */
async function readOpenTransferUnits(
  db: TenantDb,
  variantIds: readonly string[],
  maxTransfers: number,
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
    take: maxTransfers + 1,
  })) as OpenTransfer[];
  const capped = transfers.length > maxTransfers;
  const read = transfers.slice(0, maxTransfers);
  if (read.length === 0 || variantIds.length === 0) {
    return { coming, promised, capped };
  }

  const byId = new Map(read.map((transfer) => [transfer.id, transfer]));
  const add = (totals: Map<string, number>, key: string, units: number) => {
    if (units > 0) totals.set(key, (totals.get(key) ?? 0) + units);
  };
  for (const ids of chunked(read.map((transfer) => transfer.id))) {
    for (const variants of chunked(variantIds)) {
      const lines = (await db.transferLineItem.findMany({
        where: {
          transferOrderId: { in: ids },
          shopifyVariantId: { in: variants },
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
      })) as OpenLine[];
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
 * asked of Shopify.
 */
export async function readTransferSuggestions(
  db: TenantDb,
  destinationLocationId: string | null,
  limits: SuggestionLimits = DEFAULT_LIMITS,
): Promise<TransferSuggestionsRead> {
  const locations = await listSyncedLocations(db);
  const active = locations.filter((location) => location.isActive);
  const destination = active.find(
    (location) => location.id === destinationLocationId,
  );
  if (!destination) return { ok: false, message: UNKNOWN_DESTINATION_MESSAGE };
  const others = active.filter((location) => location.id !== destination.id);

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
  const capped = rules.length > limits.items;
  const checked = rules.slice(0, limits.items);
  const empty = {
    ok: true as const,
    destination: { id: destination.id, name: destination.name },
    suggestions: [],
    itemsChecked: checked.length,
    capped,
    leftOut: 0,
    openTransfersCapped: false,
  };
  if (checked.length === 0) return empty;

  const variantIds = checked.map((rule) => rule.variantGid);
  const variants = await findVariantsById(db, variantIds);
  const itemIds = [...variants.values()].flatMap((variant) =>
    variant.inventoryItemId ? [variant.inventoryItemId] : [],
  );
  const [tracked, levels, sourceMinimums, open] = await Promise.all([
    findTrackedInventoryItemIds(db, itemIds),
    readAvailable(db, itemIds),
    readMinimums(db, variantIds, others),
    readOpenTransferUnits(db, variantIds, limits.openTransfers),
  ]);

  const suggestions: TransferSuggestion[] = [];
  let leftOut = 0;
  for (const rule of checked) {
    const variant = variants.get(rule.variantGid);
    const itemId = variant?.inventoryItemId;
    const available = itemId
      ? levels.get(`${destination.id} ${itemId}`)
      : undefined;
    if (!variant || !itemId || !tracked.has(itemId) || available == null) {
      leftOut += 1;
      continue;
    }
    const sources: SuggestionSource[] = others.map((location) => ({
      locationId: location.id,
      name: location.name,
      available: levels.get(`${location.id} ${itemId}`) ?? null,
      minimum: sourceMinimums.get(`${location.id} ${rule.variantGid}`) ?? null,
      promised: open.promised.get(`${location.id} ${rule.variantGid}`) ?? 0,
    }));
    const suggestion = suggestTransfer({
      variantId: rule.variantGid,
      title: variant.title,
      sku: variant.sku,
      minimum: rule.minimumQuantity,
      shelfLimit: rule.shelfLimitQuantity,
      available,
      coming: open.coming.get(`${destination.id} ${rule.variantGid}`) ?? 0,
      sources,
    });
    if (suggestion) suggestions.push(suggestion);
  }

  return {
    ...empty,
    suggestions,
    leftOut,
    openTransfersCapped: open.capped,
  };
}

/** Synced available units, keyed `<locationId> <inventoryItemId>`. */
async function readAvailable(
  db: TenantDb,
  inventoryItemIds: readonly string[],
): Promise<Map<string, number>> {
  const available = new Map<string, number>();
  for (const part of chunked(inventoryItemIds)) {
    const rows = (await db.shopifyInventoryLevelFact.findMany({
      where: {
        inventoryItemGid: { in: part },
        existenceState: "LIVE",
        deletedAt: null,
        isActive: true,
      },
      select: {
        inventoryItemGid: true,
        locationGid: true,
        availableQuantity: true,
      },
    })) as Array<{
      inventoryItemGid: string;
      locationGid: string;
      availableQuantity: number | null;
    }>;
    for (const row of rows) {
      if (row.availableQuantity != null) {
        available.set(
          `${row.locationGid} ${row.inventoryItemGid}`,
          row.availableQuantity,
        );
      }
    }
  }
  return available;
}

/** The Minimum set for each item at the other locations, keyed `<locationId> <variantId>`. */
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
  | { ok: false; error: string; transferId?: string };

export const NOTHING_SUGGESTED_MESSAGE =
  "Nothing is suggested from that location any more. The list below is the current one.";

/**
 * Start a draft transfer with what is suggested from one source right now.
 * The quantities are worked out again here; nothing the browser sent decides
 * them. A draft changes no stock: it is edited and shipped like any other.
 */
export async function startSuggestedTransfer(
  db: TenantDb,
  input: {
    shop: string;
    destinationLocationId: string | null;
    sourceLocationId: string | null;
    actor: InventoryActor;
  },
): Promise<StartSuggestedTransferResult> {
  const read = await readTransferSuggestions(db, input.destinationLocationId);
  if (!read.ok) return { ok: false, error: read.message };
  const group = groupSuggestionsBySource(read.suggestions).groups.find(
    (candidate) => candidate.locationId === input.sourceLocationId,
  );
  if (!group) return { ok: false, error: NOTHING_SUGGESTED_MESSAGE };

  const created = await createTransfer(db, {
    shop: input.shop,
    sourceLocationId: group.locationId,
    destinationLocationId: read.destination.id,
    notes:
      `Started from suggested transfers: items below their minimum at ${read.destination.name}.`.slice(
        0,
        500,
      ),
    actor: input.actor,
  });
  if (!created.ok) return { ok: false, error: created.error };

  const added = await addTransferItems(db, {
    transferId: created.transferId,
    itemsText: group.lines
      .map((line) => `${line.variantId}\t${line.quantity}`)
      .join("\n"),
  });
  if (!added.ok) {
    return {
      ok: false,
      error: `A draft was started, but its items could not be added: ${added.error} Open the draft to add them yourself, or cancel it.`,
      transferId: created.transferId,
    };
  }
  return {
    ok: true,
    transferId: created.transferId,
    items: group.lines.length,
  };
}
