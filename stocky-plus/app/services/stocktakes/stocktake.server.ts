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
import { findActiveLocationIds } from "../inventory-writes/locations.server";
import {
  describeLineProblems,
  describeUnsettled,
  readDocumentLedgerState,
  settleInventoryDocument,
  type DocumentLineProblem,
  type InventoryDocument,
} from "../inventory-writes/settle.server";
import {
  createLevelQuantityReader,
  type ReadLevelQuantities,
} from "../inventory-writes/shopify-levels.server";
import type { InventoryActor } from "../inventory-writes/types";
import {
  ambiguousCodeMessage,
  findTrackedInventoryItemIds,
  findVariantsByCode,
  findVariantsById,
  findVariantsByInventoryItem,
  ledgerVariantId,
  variantsMatchingCode,
  type CatalogVariant,
} from "../inventory-writes/variant-items.server";
import { stocktakeLineDelta } from "./stocktake-delta";
import type { CompletionRemainder } from "./completion-progress";
import {
  MAX_ADDED_ITEMS,
  MAX_COUNTED_QUANTITY,
  MAX_ITEM_LIST_LENGTH,
  MAX_STOCKTAKE_NAME_LENGTH,
} from "./stocktake-limits";
import type { CountSelection } from "./stocktake-selection";
import { findSelectedItems } from "./stocktake-selection.server";
import { keepDifferenceCosts } from "./stocktake-value.server";
import { SYNC_CATALOG_HINT, inactiveLocationMessage } from "../../lib/sync-copy";

export type StocktakeStatus =
  "DRAFT" | "IN_PROGRESS" | "COMPLETED" | "CANCELLED";
export type StocktakeScope = "FULL" | "PARTIAL";
/** The Shopify quantity the expected figures were frozen from. */
export type StocktakeQuantityBasis = "AVAILABLE" | "ON_HAND";
/** Where a count sheet's starting expected quantities were read: Shopify live, or the last sync. */
export type StocktakeExpectedSource = "LIVE" | "SYNC";
export type StocktakeCountSource = "MANUAL" | "SCAN" | "ZERO_FILL";
/**
 * How a line is settled when Shopify's quantity moved while the count was
 * open: the units were counted before the movement (the variance is measured
 * from the quantity frozen at the start) or after it (from the quantity
 * Shopify showed when the movement was found).
 */
export type MovementResolution = "COUNTED_BEFORE" | "COUNTED_AFTER";

export const STOCKTAKE_SOURCE_TYPE = "Stocktake";
export { stocktakeLineDelta };
export {
  MAX_ADDED_ITEMS,
  MAX_COUNTED_QUANTITY,
  MAX_ITEM_LIST_LENGTH,
  MAX_STOCKTAKE_NAME_LENGTH,
};
const MAX_CODE_LENGTH = 191;

/** Rows written per statement when a count sheet is created. */
const LINE_INSERT_CHUNK = 2_000;
const LOOKUP_CHUNK = 2_000;
/**
 * Items whose expected quantity is read live from Shopify when a full count
 * starts. A location with more items than this starts from synced quantities,
 * because reading them all live would outlast the request.
 */
const LIVE_EXPECTED_LIMIT = 1_000;
/** Counted lines checked against Shopify live at completion, lines with a variance first; the rest use synced quantities. */
const LIVE_MOVEMENT_CHECK_LIMIT = 2_000;
/** Lines flagged for movement review, or reviewed, in one request. */
const MOVEMENT_BATCH_LIMIT = 500;
/** Items named one by one when a count is refused for them; the message carries the full number. */
const NAMED_PROBLEM_LIMIT = 50;

export interface StocktakeOptions extends ExecuteInventoryOperationOptions {
  /** Live read of Shopify's quantities for the movement check; defaults to the Admin API. */
  readQuantities?: ReadLevelQuantities;
}

/** Options of the steps that put items on a count sheet. */
export interface StocktakeSheetOptions {
  now?: () => Date;
  /** Live read of Shopify's quantities for the expected quantity; defaults to the Admin API. */
  readQuantities?: ReadLevelQuantities;
}

export interface CompleteStocktakeOptions extends StocktakeOptions {
  /** Lines without a count are left as they are in Shopify instead of blocking completion. */
  acceptUncounted?: boolean;
  /** Time limits of the steps that check and close the count under its lock; `COMPLETION_LIMITS` when absent. */
  transactionLimits?: TransactionLimits;
}

/**
 * Completing a count reads all of its lines under the count's lock, up to
 * three times: to save what Shopify now holds, before an operation is
 * recorded, and before the count closes. Each of those transactions gets the
 * limits the tenant layer gives its own, not the database client's shorter
 * ones, and one that still runs out of time is answered in words.
 */
const COMPLETION_LIMITS: TransactionLimits = {
  maxWait: 5_000,
  timeout: 15_000,
};
const NOT_CHECKED_IN_TIME =
  "This count could not be checked in time, so it was not completed and stays open.";
const UNREADABLE_AT_COMPLETION =
  "Shopify's current quantities could not be read, so the count was not completed. Nothing was sent to Shopify. Try again in a moment.";

export type StocktakeActionResult = { ok: true } | { ok: false; error: string };

export type CreateStocktakeResult =
  | {
      ok: true;
      stocktakeId: string;
      lineCount: number;
      /** How the sheet's expected quantities were read. */
      expectedSource: StocktakeExpectedSource;
      /** Stocked items left off the sheet because Shopify has no on-hand quantity for them at the location. */
      skippedUnsynced: number;
      /** Stocked items left off the sheet because no catalog variant is linked to them. */
      skippedUnlinked: number;
    }
  | { ok: false; error: string };

export type StocktakeScanResult =
  | {
      ok: true;
      lineId: string;
      title: string;
      countedQty: number;
      /** True when the scan put the item on the count sheet. */
      added: boolean;
      /** True when the scan began the item's recount, replacing the count that was questioned. */
      recounted: boolean;
    }
  | { ok: false; error: string };

export type AddStocktakeItemsResult =
  | { ok: true; added: number; alreadyOnCount: number }
  | { ok: false; error: string; details: string[] };

export type StocktakeLineProblem = DocumentLineProblem;

/** What stands between a count and its completion, when it is the merchant's call. */
export type CompletionBlocker = "UNCOUNTED" | "RECOUNT" | "MOVEMENT";

export type CompleteStocktakeResult =
  | { ok: true; alreadyCompleted: boolean }
  | {
      ok: false;
      error: string;
      problems: StocktakeLineProblem[];
      blocker: CompletionBlocker | null;
      /** Set only when completing again would get further without the merchant doing anything first. */
      continues?: CompletionRemainder;
    };

export type CancelStocktakeResult =
  { ok: true; alreadyCancelled: boolean } | { ok: false; error: string };

interface StocktakeRow {
  id: string;
  locationId: string;
  status: StocktakeStatus;
  scope: StocktakeScope;
  quantityBasis: StocktakeQuantityBasis;
}

interface CountLine {
  id: string;
  shopifyVariantId: string;
  expectedQty: number;
  /** When `expectedQty` was read from Shopify itself; null while it is a synced quantity. */
  expectedReadAt: Date | null;
  countedQty: number | null;
  movementDetectedQty: number | null;
  movementBaselineQty: number | null;
  movementReviewedAt: Date | null;
  /** Set while someone has asked for the line to be counted again. */
  recountRequestedAt: Date | null;
}

const STOCKTAKE_SELECT = {
  id: true,
  locationId: true,
  status: true,
  scope: true,
  quantityBasis: true,
} as const;

const COUNT_LINE_SELECT = {
  id: true,
  shopifyVariantId: true,
  expectedQty: true,
  expectedReadAt: true,
  countedQty: true,
  movementDetectedQty: true,
  movementBaselineQty: true,
  movementReviewedAt: true,
  recountRequestedAt: true,
} as const;

const NO_MOVEMENT = {
  movementDetectedQty: null,
  movementBaselineQty: null,
  movementReviewedAt: null,
} as const;

/**
 * A line that has been counted again no longer waits for its recount. The
 * count the recount was asked about stays on the line.
 */
const RECOUNT_DONE = {
  recountRequestedAt: null,
  recountRequestedByUserId: null,
} as const;

const CLOSED_MESSAGE =
  "This count is closed. Its lines can no longer be changed.";
const NOT_FOUND_MESSAGE = "Stocktake not found";
const UNREADABLE_MESSAGE =
  "Shopify's current quantities could not be read. Nothing was changed. Try again in a moment.";
const INACTIVE_LOCATION_MESSAGE = inactiveLocationMessage();

function chunked<T>(values: readonly T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let start = 0; start < values.length; start += size) {
    chunks.push(values.slice(start, start + size));
  }
  return chunks;
}

const clock = (options: { now?: () => Date }) =>
  options.now ?? (() => new Date());

const awaitsRecount = (line: { recountRequestedAt: Date | null }) =>
  line.recountRequestedAt !== null;

export type StocktakeRecountEventKind = "REQUESTED" | "COUNTED" | "KEPT";

/**
 * Add one step of a recount to the count's history. Called in the
 * transaction that changes the line, so the history and the line agree; the
 * table refuses changes to a row once it is written.
 */
async function recordRecountEvent(
  tx: TenantDb,
  event: {
    stocktakeId: string;
    lineItemId: string;
    shopifyVariantId: string;
    kind: StocktakeRecountEventKind;
    questionedQty: number;
    countedQty?: number;
    countSource?: "MANUAL" | "SCAN";
    actor: InventoryActor | null | undefined;
    at: Date;
  },
): Promise<void> {
  const { actor, at, ...row } = event;
  await tx.stocktakeRecountEvent.create({
    data: { ...row, byUserId: actor?.shopifyUserId ?? null, createdAt: at },
  });
}

const awaitsMovementReview = (line: CountLine) =>
  line.countedQty !== null &&
  line.movementDetectedQty !== null &&
  line.movementReviewedAt === null;

/**
 * Hold the stocktake row for the rest of the transaction, provided the count
 * is still open. Completion and cancellation take the same lock before they
 * close the count, so a line saved under it is always seen by the closing
 * check.
 */
async function lockOpenStocktake(
  tx: TenantDb,
  stocktakeId: string,
): Promise<boolean> {
  const locked = await tx.stocktake.updateMany({
    where: { id: stocktakeId, status: "IN_PROGRESS" },
    data: { status: "IN_PROGRESS" },
  });
  return locked.count === 1;
}

async function findStocktake(
  db: TenantDb,
  stocktakeId: string,
): Promise<StocktakeRow | null> {
  return (await db.stocktake.findFirst({
    where: { id: stocktakeId },
    select: STOCKTAKE_SELECT,
  })) as StocktakeRow | null;
}

async function loadCountLines(
  db: TenantDb,
  stocktakeId: string,
): Promise<CountLine[]> {
  return (await db.stocktakeLineItem.findMany({
    where: { stocktakeId },
    select: COUNT_LINE_SELECT,
    orderBy: { id: "asc" },
  })) as CountLine[];
}

interface StockedLevel {
  inventoryItemGid: string;
  availableQuantity: number | null;
  onHandQuantity: number | null;
}

const basisQuantity = (level: StockedLevel, basis: StocktakeQuantityBasis) =>
  basis === "ON_HAND" ? level.onHandQuantity : level.availableQuantity;

const basisLabel = (basis: StocktakeQuantityBasis) =>
  basis === "ON_HAND" ? "on-hand" : "available";

/**
 * Synced inventory levels of live items actively stocked at a location, keyed
 * by inventory item. Pass `inventoryItemIds` to look up only those items.
 */
async function readStockedLevels(
  db: TenantDb,
  locationId: string,
  inventoryItemIds?: readonly string[],
): Promise<Map<string, StockedLevel>> {
  const select = {
    inventoryItemGid: true,
    availableQuantity: true,
    onHandQuantity: true,
  } as const;
  const base = {
    locationGid: locationId,
    existenceState: "LIVE",
    isActive: true,
  } as const;
  const levels = new Map<string, StockedLevel>();
  const collect = (rows: StockedLevel[]) => {
    for (const row of rows) levels.set(row.inventoryItemGid, row);
  };
  if (!inventoryItemIds) {
    collect(
      (await db.shopifyInventoryLevelFact.findMany({
        where: base,
        select,
      })) as StockedLevel[],
    );
    return levels;
  }
  for (const part of chunked([...new Set(inventoryItemIds)], LOOKUP_CHUNK)) {
    collect(
      (await db.shopifyInventoryLevelFact.findMany({
        where: { ...base, inventoryItemGid: { in: part } },
        select,
      })) as StockedLevel[],
    );
  }
  return levels;
}

/** The live read for a count's quantity basis, or null when there is no Admin client to read with. */
function liveReader(
  admin: AdminGraphQLClient | null,
  basis: StocktakeQuantityBasis,
  options: { readQuantities?: ReadLevelQuantities },
): ReadLevelQuantities | null {
  return (
    options.readQuantities ??
    (admin
      ? createLevelQuantityReader(
          admin,
          basis === "ON_HAND" ? "on_hand" : "available",
        )
      : null)
  );
}

/**
 * Start a count at one location.
 *
 * A full count lists every tracked item stocked at the location; a partial
 * count starts empty and takes the items that are scanned or added. Expected
 * quantities are frozen from Shopify's on-hand quantities: the units
 * physically at the location, which is what a person counts. Orders that are
 * placed but not yet fulfilled do not change it.
 *
 * The quantities are read from Shopify as the count starts. Synced on-hand
 * quantities can trail Shopify (an inventory webhook carries only the
 * available quantity), so they are used only for a location with more than
 * `LIVE_EXPECTED_LIMIT` items; the count records which it was.
 */
export async function createStocktake(
  db: TenantDb,
  admin: AdminGraphQLClient | null,
  input: {
    shop: string;
    locationId: string | null;
    name: string | null;
    scope?: unknown;
    /** Start a partial count with the stocked items of one vendor, product type, collection or tag. */
    selection?: CountSelection | null;
    blind?: boolean;
    actor?: InventoryActor | null;
  },
  options: StocktakeSheetOptions = {},
): Promise<CreateStocktakeResult> {
  if (!input.locationId) {
    return { ok: false, error: "Choose the location to count." };
  }
  const scope = input.scope ?? "FULL";
  if (scope !== "FULL" && scope !== "PARTIAL") {
    return { ok: false, error: "Choose a full or a partial count." };
  }
  const selection = input.selection ?? null;
  if (selection && scope !== "PARTIAL") {
    return {
      ok: false,
      error:
        "A count of one vendor, product type, collection or tag is a partial count.",
    };
  }
  const name = input.name?.trim() ?? "";
  if (name.length > MAX_STOCKTAKE_NAME_LENGTH) {
    return {
      ok: false,
      error: `The name can be at most ${MAX_STOCKTAKE_NAME_LENGTH} characters.`,
    };
  }
  const active = await findActiveLocationIds(db, [input.locationId]);
  if (!active.has(input.locationId)) {
    return { ok: false, error: INACTIVE_LOCATION_MESSAGE };
  }

  const lines: Array<{ shopifyVariantId: string; expectedQty: number }> = [];
  let skippedUnsynced = 0;
  let skippedUnlinked = 0;
  let expectedSource: StocktakeExpectedSource = "LIVE";
  // A selection narrows the sheet of a full count to the items it covers.
  const selected = selection ? await findSelectedItems(db, selection) : null;
  if (selected?.variantIds.size === 0) {
    return {
      ok: false,
      error: `No product in the synced catalog has the ${selected.label}.${selection?.kind === "TAG" ? " Type the tag exactly as it is written in Shopify, capitals included." : ""} ${SYNC_CATALOG_HINT} if it was added in Shopify recently, then start the count again.`,
    };
  }
  if (scope === "FULL" || selected) {
    const levels = await readStockedLevels(db, input.locationId);
    const tracked = await findTrackedInventoryItemIds(db, [...levels.keys()]);
    const variants = await findVariantsByInventoryItem(db, [...tracked]);
    const linked = [...tracked].filter((itemId) => variants.has(itemId));
    const countable = selected
      ? linked.filter((itemId) =>
          selected.variantIds.has(variants.get(itemId)!.shopifyVariantId),
        )
      : linked;
    // An item without a catalog variant cannot be told to be of the selection or not.
    skippedUnlinked = selected ? 0 : tracked.size - linked.length;

    const readLive = liveReader(admin, "ON_HAND", options);
    let onHand: Map<string, number | null>;
    if (readLive && countable.length <= LIVE_EXPECTED_LIMIT) {
      try {
        onHand = await readLive(input.locationId, countable);
      } catch {
        return {
          ok: false,
          error:
            "Shopify's current quantities could not be read, so the count was not started. Try again in a moment.",
        };
      }
    } else {
      expectedSource = "SYNC";
      onHand = new Map(
        countable.map((itemId) => [itemId, levels.get(itemId)!.onHandQuantity]),
      );
    }
    for (const itemId of countable) {
      const expectedQty = onHand.get(itemId) ?? null;
      if (expectedQty === null) {
        skippedUnsynced += 1;
      } else {
        lines.push({
          shopifyVariantId: variants.get(itemId)!.shopifyVariantId,
          expectedQty,
        });
      }
    }
    if (lines.length === 0) {
      return {
        ok: false,
        error:
          skippedUnsynced + skippedUnlinked > 0
            ? `Shopify has no on-hand quantity for the items synced at this location. ${SYNC_CATALOG_HINT}, then start the count again.`
            : selected
              ? `No tracked item of the ${selected.label} is stocked at this location in Shopify, so there is nothing to count.`
              : "No tracked items are stocked at this location in Shopify, so there is nothing to count. To count specific items, start a partial count.",
      };
    }
    lines.sort((a, b) => a.shopifyVariantId.localeCompare(b.shopifyVariantId));
  }

  const startedAt = clock(options)();
  const sheet = lines.map((line) => ({
    ...line,
    expectedReadAt: expectedSource === "LIVE" ? startedAt : null,
  }));
  const stocktakeId = await db.$transaction(async (tx: TenantDb) => {
    const created = (await tx.stocktake.create({
      data: {
        shop: input.shop,
        locationId: input.locationId,
        name: name || defaultCountName(selected?.label ?? null, startedAt),
        status: "IN_PROGRESS",
        scope,
        quantityBasis: "ON_HAND",
        expectedSource,
        blind: input.blind === true,
        startedAt,
        startedByUserId: input.actor?.shopifyUserId ?? null,
      },
      select: { id: true },
    })) as { id: string };
    // Written through the count they belong to: one statement per chunk, with
    // no per-row ownership lookup, so a sheet of thousands of items fits in
    // the transaction.
    for (const part of chunked(sheet, LINE_INSERT_CHUNK)) {
      await tx.stocktake.update({
        where: { id: created.id },
        data: { lineItems: { createMany: { data: part } } },
        select: { id: true },
      });
    }
    return created.id;
  });

  return {
    ok: true,
    stocktakeId,
    lineCount: lines.length,
    expectedSource,
    skippedUnsynced,
    skippedUnlinked,
  };
}

type NewLine =
  | { ok: true; expectedQty: number; readLive: boolean }
  | { ok: false; error: string };

/** "Count 2026-12-10", or "Count of vendor Acme 2026-12-10" for a count of a selection. */
function defaultCountName(selectionLabel: string | null, startedAt: Date) {
  const day = startedAt.toISOString().slice(0, 10);
  if (selectionLabel === null) return `Count ${day}`;
  const room = MAX_STOCKTAKE_NAME_LENGTH - `Count of  ${day}`.length;
  const label =
    selectionLabel.length > room
      ? `${cutAtWholeCharacter(selectionLabel, room - 1)}…`
      : selectionLabel;
  return `Count of ${label} ${day}`;
}

/** The first `length` units of a text, less half an emoji the cut would leave: the database refuses one. */
function cutAtWholeCharacter(text: string, length: number): string {
  const cut = text.slice(0, length);
  return /[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut;
}

/**
 * Whether each variant can be put on a count at the stocktake's location, and
 * the expected quantity it would start with: Shopify's quantity read now, or
 * the synced one when there is no Admin client to read with. A variant
 * Shopify cannot adjust there is refused now rather than when the count is
 * completed.
 *
 * Reads Shopify, so it is called before a transaction, never inside one.
 * Returns null when Shopify could not be read.
 */
async function resolveNewLines(
  db: TenantDb,
  admin: AdminGraphQLClient | null,
  stocktake: StocktakeRow,
  variants: readonly CatalogVariant[],
  options: StocktakeSheetOptions,
): Promise<Map<string, NewLine> | null> {
  const itemIds = variants.flatMap((v) =>
    v.inventoryItemId ? [v.inventoryItemId] : [],
  );
  const tracked = await findTrackedInventoryItemIds(db, itemIds);
  const readLive = liveReader(admin, stocktake.quantityBasis, options);

  let live: Map<string, number | null> | null = null;
  let synced = new Map<string, StockedLevel>();
  if (readLive) {
    try {
      live = await readLive(
        stocktake.locationId,
        itemIds.filter((itemId) => tracked.has(itemId)),
      );
    } catch {
      return null;
    }
  } else {
    synced = await readStockedLevels(db, stocktake.locationId, itemIds);
  }

  const resolved = new Map<string, NewLine>();
  for (const variant of variants) {
    const refuse = (error: string) =>
      resolved.set(variant.shopifyVariantId, { ok: false, error });
    const notStocked = () =>
      refuse(
        `${variant.title} is not stocked at this location in Shopify. Stock it at the location in Shopify first.`,
      );
    const itemId = variant.inventoryItemId;
    if (!itemId) {
      refuse(
        `Shopify inventory is not linked yet for ${variant.title}. ${SYNC_CATALOG_HINT}.`,
      );
      continue;
    }
    if (!tracked.has(itemId)) {
      refuse(
        `${variant.title} is not tracked for inventory in Shopify, so it cannot be counted.`,
      );
      continue;
    }
    if (live) {
      const expectedQty = live.get(itemId) ?? null;
      if (expectedQty === null) notStocked();
      else {
        resolved.set(variant.shopifyVariantId, {
          ok: true,
          expectedQty,
          readLive: true,
        });
      }
      continue;
    }
    const level = synced.get(itemId);
    if (!level) {
      notStocked();
      continue;
    }
    const expectedQty = basisQuantity(level, stocktake.quantityBasis);
    if (expectedQty === null) {
      refuse(
        `Shopify's ${basisLabel(stocktake.quantityBasis)} quantity for ${variant.title} is not synced yet. ${SYNC_CATALOG_HINT}.`,
      );
      continue;
    }
    resolved.set(variant.shopifyVariantId, {
      ok: true,
      expectedQty,
      readLive: false,
    });
  }
  return resolved;
}

/**
 * Shopify's quantity now for a line whose expected quantity is still a synced
 * one, read as the line is counted so the variance is measured from the stock
 * that was there at that moment. Null when the line was already read from
 * Shopify or Shopify cannot answer; the count is saved either way, and the
 * line is read when the count is completed.
 */
async function readUnverifiedExpected(
  db: TenantDb,
  admin: AdminGraphQLClient | null,
  stocktake: StocktakeRow,
  line: { shopifyVariantId: string; expectedReadAt: Date | null },
  options: StocktakeSheetOptions,
): Promise<number | null> {
  if (line.expectedReadAt !== null) return null;
  const readLive = liveReader(admin, stocktake.quantityBasis, options);
  if (!readLive) return null;
  const itemId = (await findVariantsById(db, [line.shopifyVariantId])).get(
    line.shopifyVariantId,
  )?.inventoryItemId;
  if (!itemId) return null;
  try {
    return (await readLive(stocktake.locationId, [itemId])).get(itemId) ?? null;
  } catch {
    return null;
  }
}

/** The update that replaces a synced expected quantity with one read from Shopify. */
const expectedReadNow = (expectedQty: number, readAt: Date) => ({
  expectedQty,
  expectedReadAt: readAt,
  ...NO_MOVEMENT,
});

const isValidCount = (value: unknown): value is number =>
  typeof value === "number" &&
  Number.isInteger(value) &&
  value >= 0 &&
  value <= MAX_COUNTED_QUANTITY;

/**
 * Save the counted quantity of one line, or clear it with `null`. A changed
 * count discards the line's movement review: it is checked again when the
 * count is completed.
 */
export async function saveStocktakeCount(
  db: TenantDb,
  admin: AdminGraphQLClient | null,
  input: {
    lineId: string;
    countedQty: number | null;
    /** When given, the line must belong to this stocktake. */
    stocktakeId?: string;
    actor?: InventoryActor | null;
  },
  options: StocktakeSheetOptions = {},
): Promise<StocktakeActionResult> {
  if (input.countedQty !== null && !isValidCount(input.countedQty)) {
    return {
      ok: false,
      error: `Enter the counted quantity as a whole number from 0 to ${MAX_COUNTED_QUANTITY.toLocaleString("en-US")}.`,
    };
  }
  const line = (await db.stocktakeLineItem.findFirst({
    where: {
      id: input.lineId,
      ...(input.stocktakeId ? { stocktakeId: input.stocktakeId } : {}),
    },
    select: {
      id: true,
      stocktakeId: true,
      shopifyVariantId: true,
      expectedReadAt: true,
    },
  })) as {
    id: string;
    stocktakeId: string;
    shopifyVariantId: string;
    expectedReadAt: Date | null;
  } | null;
  if (!line) return { ok: false, error: "Stocktake line not found" };

  const counted = input.countedQty !== null;
  let liveExpected: number | null = null;
  if (counted && line.expectedReadAt === null) {
    const stocktake = await findStocktake(db, line.stocktakeId);
    if (stocktake?.status === "IN_PROGRESS") {
      liveExpected = await readUnverifiedExpected(
        db,
        admin,
        stocktake,
        line,
        options,
      );
    }
  }

  return db.$transaction(async (tx: TenantDb) => {
    if (!(await lockOpenStocktake(tx, line.stocktakeId))) {
      return { ok: false as const, error: CLOSED_MESSAGE };
    }
    const current = (await tx.stocktakeLineItem.findFirst({
      where: { id: line.id },
      select: {
        countedQty: true,
        expectedReadAt: true,
        recountRequestedAt: true,
        recountFromQty: true,
      },
    })) as {
      countedQty: number | null;
      expectedReadAt: Date | null;
      recountRequestedAt: Date | null;
      recountFromQty: number | null;
    } | null;
    if (!current) {
      return { ok: false as const, error: "Stocktake line not found" };
    }
    const now = clock(options)();
    const recounting = counted && awaitsRecount(current);
    await tx.stocktakeLineItem.update({
      where: { id: line.id },
      data: {
        countedQty: input.countedQty,
        countSource: counted ? "MANUAL" : null,
        countedAt: counted ? now : null,
        countedByUserId: counted ? (input.actor?.shopifyUserId ?? null) : null,
        ...(current.countedQty === input.countedQty ? {} : NO_MOVEMENT),
        // Entering a count answers a recount request, also when the second
        // count confirms the first. Clearing the count does not.
        ...(recounting ? RECOUNT_DONE : {}),
        ...(liveExpected !== null && current.expectedReadAt === null
          ? expectedReadNow(liveExpected, now)
          : {}),
      },
    });
    if (
      recounting &&
      input.countedQty !== null &&
      current.recountFromQty !== null
    ) {
      await recordRecountEvent(tx, {
        stocktakeId: line.stocktakeId,
        lineItemId: line.id,
        shopifyVariantId: line.shopifyVariantId,
        kind: "COUNTED",
        questionedQty: current.recountFromQty,
        countedQty: input.countedQty,
        countSource: "MANUAL",
        actor: input.actor,
        at: now,
      });
    }
    return { ok: true as const };
  });
}

function readCode(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const code = value.trim();
  return code.length > 0 && code.length <= MAX_CODE_LENGTH ? code : null;
}

/**
 * Count units by barcode, SKU or variant ID: each scan adds `quantity` to the
 * item's count. An item that is not on the sheet yet is added to it, provided
 * Shopify stocks it at the counted location.
 */
export async function recordStocktakeScan(
  db: TenantDb,
  admin: AdminGraphQLClient | null,
  input: {
    stocktakeId: string;
    code: unknown;
    quantity?: number;
    actor?: InventoryActor | null;
  },
  options: StocktakeSheetOptions = {},
): Promise<StocktakeScanResult> {
  const fail = (error: string) => ({ ok: false as const, error });
  const code = readCode(input.code);
  if (!code) return fail("Scan or type a barcode or SKU.");
  const quantity = input.quantity ?? 1;
  if (!isValidCount(quantity) || quantity === 0) {
    return fail(
      `Enter the scanned quantity as a whole number from 1 to ${MAX_COUNTED_QUANTITY.toLocaleString("en-US")}.`,
    );
  }

  const stocktake = await findStocktake(db, input.stocktakeId);
  if (!stocktake) return fail(NOT_FOUND_MESSAGE);
  if (stocktake.status !== "IN_PROGRESS") return fail(CLOSED_MESSAGE);

  const matches = variantsMatchingCode(
    await findVariantsByCode(db, [code]),
    code,
  );
  if (matches.length === 0) {
    return fail(
      `No item in this shop's catalog has the barcode or SKU ${code}.`,
    );
  }
  if (matches.length > 1) return fail(ambiguousCodeMessage(code, matches));
  const [variant] = matches;
  const lineOfVariant = {
    stocktakeId: stocktake.id,
    shopifyVariantId: variant.shopifyVariantId,
  };

  // An item that is not on the sheet yet gets its expected quantity from
  // Shopify before the count is locked; lines are never removed, so a line
  // found here is still there inside the transaction.
  let newLine: { expectedQty: number; readLive: boolean } | null = null;
  let liveExpected: number | null = null;
  const onSheet = (await db.stocktakeLineItem.findFirst({
    where: lineOfVariant,
    select: { id: true, expectedReadAt: true },
    orderBy: { id: "asc" },
  })) as { id: string; expectedReadAt: Date | null } | null;
  if (onSheet) {
    liveExpected = await readUnverifiedExpected(
      db,
      admin,
      stocktake,
      { ...lineOfVariant, expectedReadAt: onSheet.expectedReadAt },
      options,
    );
  } else {
    const resolved = await resolveNewLines(
      db,
      admin,
      stocktake,
      [variant],
      options,
    );
    if (!resolved) return fail(UNREADABLE_MESSAGE);
    const outcome = resolved.get(variant.shopifyVariantId)!;
    if (!outcome.ok) return fail(outcome.error);
    newLine = outcome;
  }

  return db.$transaction(async (tx: TenantDb) => {
    if (!(await lockOpenStocktake(tx, stocktake.id))) {
      return fail(CLOSED_MESSAGE);
    }
    type ScannedLine = {
      id: string;
      countedQty: number | null;
      expectedReadAt: Date | null;
      recountRequestedAt: Date | null;
      recountFromQty: number | null;
    };
    const scannedLine = {
      id: true,
      countedQty: true,
      expectedReadAt: true,
      recountRequestedAt: true,
      recountFromQty: true,
    } as const;
    const now = clock(options)();
    let line = (await tx.stocktakeLineItem.findFirst({
      where: lineOfVariant,
      select: scannedLine,
      orderBy: { id: "asc" },
    })) as ScannedLine | null;
    const added = line === null;
    if (!line) {
      if (!newLine) return fail(NOT_FOUND_MESSAGE);
      line = (await tx.stocktakeLineItem.create({
        data: {
          ...lineOfVariant,
          expectedQty: newLine.expectedQty,
          expectedReadAt: newLine.readLive ? now : null,
        },
        select: scannedLine,
      })) as ScannedLine;
    }

    // A recount starts again from nothing: the first scan after the request
    // replaces the count that was questioned, and later scans add to it.
    const recounting = awaitsRecount(line);
    const countedQty = (recounting ? 0 : (line.countedQty ?? 0)) + quantity;
    if (countedQty > MAX_COUNTED_QUANTITY) {
      return fail(
        `${variant.title} would be counted above ${MAX_COUNTED_QUANTITY.toLocaleString("en-US")}. Check its count.`,
      );
    }
    await tx.stocktakeLineItem.update({
      where: { id: line.id },
      data: {
        countedQty,
        countSource: "SCAN",
        countedAt: now,
        countedByUserId: input.actor?.shopifyUserId ?? null,
        ...NO_MOVEMENT,
        ...(recounting ? RECOUNT_DONE : {}),
        ...(liveExpected !== null && line.expectedReadAt === null
          ? expectedReadNow(liveExpected, now)
          : {}),
      },
    });
    // The history says that the recount began with a scan, not what it came
    // to: later scans add to the count, which the line itself shows.
    if (recounting && line.recountFromQty !== null) {
      await recordRecountEvent(tx, {
        stocktakeId: stocktake.id,
        lineItemId: line.id,
        shopifyVariantId: variant.shopifyVariantId,
        kind: "COUNTED",
        questionedQty: line.recountFromQty,
        countSource: "SCAN",
        actor: input.actor,
        at: now,
      });
    }
    return {
      ok: true as const,
      lineId: line.id,
      title: variant.title,
      countedQty,
      added,
      recounted: recounting,
    };
  });
}

/** The given variants that already have a line on a count's sheet. */
async function findVariantsOnSheet(
  db: TenantDb,
  stocktakeId: string,
  shopifyVariantIds: readonly string[],
): Promise<Set<string>> {
  const lines = (await db.stocktakeLineItem.findMany({
    where: { stocktakeId, shopifyVariantId: { in: [...shopifyVariantIds] } },
    select: { shopifyVariantId: true },
  })) as Array<{ shopifyVariantId: string }>;
  return new Set(lines.map((line) => line.shopifyVariantId));
}

/**
 * Put a list of items on a count sheet, one barcode, SKU or variant ID per
 * line, without counting them. Nothing is added unless every line names
 * exactly one item that can be counted at the location.
 */
export async function addStocktakeItems(
  db: TenantDb,
  admin: AdminGraphQLClient | null,
  input: { stocktakeId: string; codesText: unknown },
  options: StocktakeSheetOptions = {},
): Promise<AddStocktakeItemsResult> {
  const fail = (error: string, details: string[] = []) => ({
    ok: false as const,
    error,
    details,
  });
  if (typeof input.codesText !== "string") {
    return fail("Enter at least one barcode or SKU.");
  }
  if (input.codesText.length > MAX_ITEM_LIST_LENGTH) {
    return fail(
      `The list is too long. Add at most ${MAX_ADDED_ITEMS} items at a time.`,
    );
  }
  const entries = input.codesText
    .split(/\r?\n/)
    .map((text, index) => ({ lineNumber: index + 1, code: text.trim() }))
    .filter((entry) => entry.code.length > 0);
  if (entries.length === 0) return fail("Enter at least one barcode or SKU.");
  if (entries.length > MAX_ADDED_ITEMS) {
    return fail(
      `Add at most ${MAX_ADDED_ITEMS} items at a time. This list has ${entries.length}.`,
    );
  }

  const stocktake = await findStocktake(db, input.stocktakeId);
  if (!stocktake) return fail(NOT_FOUND_MESSAGE);
  if (stocktake.status !== "IN_PROGRESS") return fail(CLOSED_MESSAGE);

  const details: string[] = [];
  const usable = entries.filter((entry) => {
    if (entry.code.length <= MAX_CODE_LENGTH) return true;
    details.push(
      `Line ${entry.lineNumber}: that is too long for a barcode or SKU.`,
    );
    return false;
  });
  const catalog = await findVariantsByCode(
    db,
    usable.map((entry) => entry.code),
  );
  const wanted = new Map<
    string,
    { variant: CatalogVariant; lineNumber: number }
  >();
  for (const entry of usable) {
    const matches = variantsMatchingCode(catalog, entry.code);
    if (matches.length === 0) {
      details.push(
        `Line ${entry.lineNumber}: no item has the barcode or SKU ${entry.code}.`,
      );
    } else if (matches.length > 1) {
      details.push(
        `Line ${entry.lineNumber}: ${ambiguousCodeMessage(entry.code, matches)}`,
      );
    } else if (!wanted.has(matches[0].shopifyVariantId)) {
      wanted.set(matches[0].shopifyVariantId, {
        variant: matches[0],
        lineNumber: entry.lineNumber,
      });
    }
  }

  // Expected quantities are read from Shopify before the count is locked.
  const onSheet = await findVariantsOnSheet(db, stocktake.id, [
    ...wanted.keys(),
  ]);
  const fresh = [...wanted.values()].filter(
    ({ variant }) => !onSheet.has(variant.shopifyVariantId),
  );
  const resolved = await resolveNewLines(
    db,
    admin,
    stocktake,
    fresh.map(({ variant }) => variant),
    options,
  );
  if (!resolved) return fail(UNREADABLE_MESSAGE);
  const readAt = clock(options)();
  const lines: Array<{
    shopifyVariantId: string;
    expectedQty: number;
    expectedReadAt: Date | null;
  }> = [];
  for (const { variant, lineNumber } of fresh) {
    const outcome = resolved.get(variant.shopifyVariantId)!;
    if (outcome.ok) {
      lines.push({
        shopifyVariantId: variant.shopifyVariantId,
        expectedQty: outcome.expectedQty,
        expectedReadAt: outcome.readLive ? readAt : null,
      });
    } else {
      details.push(`Line ${lineNumber}: ${outcome.error}`);
    }
  }
  if (details.length > 0) {
    return fail(
      "Some lines could not be added. Nothing was added to the count.",
      details.sort(
        (a, b) =>
          Number(a.slice(5, a.indexOf(":"))) -
          Number(b.slice(5, b.indexOf(":"))),
      ),
    );
  }

  return db.$transaction(async (tx: TenantDb) => {
    if (!(await lockOpenStocktake(tx, stocktake.id))) {
      return fail(CLOSED_MESSAGE);
    }
    // Another request may have added some of them in the meantime.
    const nowOnSheet = await findVariantsOnSheet(tx, stocktake.id, [
      ...wanted.keys(),
    ]);
    const added = lines.filter(
      (line) => !nowOnSheet.has(line.shopifyVariantId),
    );
    if (added.length > 0) {
      await tx.stocktake.update({
        where: { id: stocktake.id },
        data: { lineItems: { createMany: { data: added } } },
        select: { id: true },
      });
    }
    return {
      ok: true as const,
      added: added.length,
      alreadyOnCount: wanted.size - added.length,
    };
  });
}

/**
 * Count every line that has no count yet as zero: the items on the sheet that
 * nobody found. They are marked so the step can be undone and told apart from
 * items somebody counted as zero.
 */
export async function zeroFillUncounted(
  db: TenantDb,
  input: { stocktakeId: string; actor?: InventoryActor | null },
  options: { now?: () => Date } = {},
): Promise<{ ok: true; lines: number } | { ok: false; error: string }> {
  return db.$transaction(async (tx: TenantDb) => {
    if (!(await lockOpenStocktake(tx, input.stocktakeId))) {
      return {
        ok: false as const,
        error: await closedOrMissing(tx, input.stocktakeId),
      };
    }
    const filled = await tx.stocktakeLineItem.updateMany({
      // A line that waits for a recount has to be counted by someone.
      where: {
        stocktakeId: input.stocktakeId,
        countedQty: null,
        recountRequestedAt: null,
      },
      data: {
        countedQty: 0,
        countSource: "ZERO_FILL",
        countedAt: clock(options)(),
        countedByUserId: input.actor?.shopifyUserId ?? null,
        ...NO_MOVEMENT,
      },
    });
    return { ok: true as const, lines: filled.count };
  });
}

/** Take back the zero counts `zeroFillUncounted` entered; counts entered by people stay. */
export async function clearZeroFill(
  db: TenantDb,
  input: { stocktakeId: string },
): Promise<{ ok: true; lines: number } | { ok: false; error: string }> {
  return db.$transaction(async (tx: TenantDb) => {
    if (!(await lockOpenStocktake(tx, input.stocktakeId))) {
      return {
        ok: false as const,
        error: await closedOrMissing(tx, input.stocktakeId),
      };
    }
    const cleared = await tx.stocktakeLineItem.updateMany({
      where: { stocktakeId: input.stocktakeId, countSource: "ZERO_FILL" },
      data: {
        countedQty: null,
        countSource: null,
        countedAt: null,
        countedByUserId: null,
        ...NO_MOVEMENT,
      },
    });
    return { ok: true as const, lines: cleared.count };
  });
}

/**
 * Ask for one line of an open count to be counted again. The count that is
 * questioned stays on the line, and in the differences, until someone counts
 * the line again; meanwhile the count cannot be completed. Asking twice
 * changes nothing.
 */
export async function requestStocktakeRecount(
  db: TenantDb,
  input: {
    stocktakeId: string;
    lineId: string;
    actor?: InventoryActor | null;
  },
  options: { now?: () => Date } = {},
): Promise<StocktakeActionResult> {
  return db.$transaction(async (tx: TenantDb) => {
    if (!(await lockOpenStocktake(tx, input.stocktakeId))) {
      return {
        ok: false as const,
        error: await closedOrMissing(tx, input.stocktakeId),
      };
    }
    const line = (await tx.stocktakeLineItem.findFirst({
      where: { id: input.lineId, stocktakeId: input.stocktakeId },
      select: {
        shopifyVariantId: true,
        countedQty: true,
        recountRequestedAt: true,
      },
    })) as {
      shopifyVariantId: string;
      countedQty: number | null;
      recountRequestedAt: Date | null;
    } | null;
    if (!line) return { ok: false as const, error: "Stocktake line not found" };
    if (awaitsRecount(line)) return { ok: true as const };
    if (line.countedQty === null) {
      return {
        ok: false as const,
        error:
          "This item has no count yet, so there is nothing to count again.",
      };
    }
    const now = clock(options)();
    await tx.stocktakeLineItem.update({
      where: { id: input.lineId },
      data: {
        recountRequestedAt: now,
        recountRequestedByUserId: input.actor?.shopifyUserId ?? null,
        recountFromQty: line.countedQty,
      },
    });
    await recordRecountEvent(tx, {
      stocktakeId: input.stocktakeId,
      lineItemId: input.lineId,
      shopifyVariantId: line.shopifyVariantId,
      kind: "REQUESTED",
      questionedQty: line.countedQty,
      actor: input.actor,
      at: now,
    });
    return { ok: true as const };
  });
}

/**
 * Take a recount request back: the count on the line stands as it is. A line
 * that does not wait for a recount is left alone. The line then reads as if
 * it was never asked about; the count's history keeps the request and who
 * took it back.
 */
export async function withdrawStocktakeRecount(
  db: TenantDb,
  input: {
    stocktakeId: string;
    lineId: string;
    actor?: InventoryActor | null;
  },
  options: { now?: () => Date } = {},
): Promise<StocktakeActionResult> {
  return db.$transaction(async (tx: TenantDb) => {
    if (!(await lockOpenStocktake(tx, input.stocktakeId))) {
      return {
        ok: false as const,
        error: await closedOrMissing(tx, input.stocktakeId),
      };
    }
    const line = (await tx.stocktakeLineItem.findFirst({
      where: { id: input.lineId, stocktakeId: input.stocktakeId },
      select: {
        shopifyVariantId: true,
        recountRequestedAt: true,
        recountFromQty: true,
      },
    })) as {
      shopifyVariantId: string;
      recountRequestedAt: Date | null;
      recountFromQty: number | null;
    } | null;
    if (!line) return { ok: false as const, error: "Stocktake line not found" };
    if (!awaitsRecount(line)) return { ok: true as const };
    await tx.stocktakeLineItem.update({
      where: { id: input.lineId },
      // The line was not counted again, so it has no earlier count to show.
      data: { ...RECOUNT_DONE, recountFromQty: null },
    });
    if (line.recountFromQty !== null) {
      await recordRecountEvent(tx, {
        stocktakeId: input.stocktakeId,
        lineItemId: input.lineId,
        shopifyVariantId: line.shopifyVariantId,
        kind: "KEPT",
        questionedQty: line.recountFromQty,
        actor: input.actor,
        at: clock(options)(),
      });
    }
    return { ok: true as const };
  });
}

async function closedOrMissing(db: TenantDb, stocktakeId: string) {
  return (await findStocktake(db, stocktakeId))
    ? CLOSED_MESSAGE
    : NOT_FOUND_MESSAGE;
}

/**
 * Settle lines whose Shopify quantity moved while the count was open. With
 * `lineIds` null every line waiting for review is settled the same way, up to
 * `MOVEMENT_BATCH_LIMIT` per call; `remaining` reports what is left.
 */
export async function resolveStocktakeMovement(
  db: TenantDb,
  input: {
    stocktakeId: string;
    lineIds: readonly string[] | null;
    resolution: unknown;
  },
  options: { now?: () => Date } = {},
): Promise<
  | { ok: true; resolved: number; remaining: number }
  | { ok: false; error: string }
> {
  const { resolution } = input;
  if (resolution !== "COUNTED_BEFORE" && resolution !== "COUNTED_AFTER") {
    return {
      ok: false,
      error:
        "Choose whether the item was counted before or after the stock moved.",
    };
  }
  const lineIds = input.lineIds ? [...new Set(input.lineIds)] : null;
  if (
    lineIds &&
    (lineIds.length === 0 || lineIds.length > MOVEMENT_BATCH_LIMIT)
  ) {
    return { ok: false, error: "Choose the lines to review." };
  }

  return db.$transaction(async (tx: TenantDb) => {
    if (!(await lockOpenStocktake(tx, input.stocktakeId))) {
      return {
        ok: false as const,
        error: await closedOrMissing(tx, input.stocktakeId),
      };
    }
    const waiting = {
      stocktakeId: input.stocktakeId,
      countedQty: { not: null },
      movementDetectedQty: { not: null },
      movementReviewedAt: null,
    };
    const lines = (await tx.stocktakeLineItem.findMany({
      where: { ...waiting, ...(lineIds ? { id: { in: lineIds } } : {}) },
      select: { id: true, movementDetectedQty: true },
      orderBy: { id: "asc" },
      take: MOVEMENT_BATCH_LIMIT,
    })) as Array<{ id: string; movementDetectedQty: number }>;

    const reviewedAt = clock(options)();
    if (resolution === "COUNTED_BEFORE") {
      await tx.stocktakeLineItem.updateMany({
        where: { id: { in: lines.map((line) => line.id) } },
        data: { movementReviewedAt: reviewedAt, movementBaselineQty: null },
      });
    } else {
      const byQuantity = new Map<number, string[]>();
      for (const line of lines) {
        const ids = byQuantity.get(line.movementDetectedQty) ?? [];
        ids.push(line.id);
        byQuantity.set(line.movementDetectedQty, ids);
      }
      for (const [quantity, ids] of byQuantity) {
        await tx.stocktakeLineItem.updateMany({
          where: { id: { in: ids } },
          data: {
            movementReviewedAt: reviewedAt,
            movementBaselineQty: quantity,
          },
        });
      }
    }
    const remaining = (await tx.stocktakeLineItem.count({
      where: waiting,
    })) as number;
    return { ok: true as const, resolved: lines.length, remaining };
  });
}

type BuiltDocument =
  | {
      ok: true;
      document: InventoryDocument;
      /** inventory item GID → the stocktake line it came from. */
      lineByItem: Map<string, { shopifyVariantId: string; title: string }>;
    }
  | { ok: false; error: string };

const stocktakeDocument = (
  stocktakeId: string,
  desired: InventoryDocument["desired"],
): InventoryDocument => ({
  kind: "STOCKTAKE",
  source: { type: STOCKTAKE_SOURCE_TYPE, id: stocktakeId },
  reason: "cycle_count_available",
  quantityName: "available",
  referenceDocumentUri: `gid://propo/Stocktake/${stocktakeId}`,
  desired,
});

/**
 * The stock change a count stands for: one relative change per counted line
 * that differs from its starting point, so stock that moves after this is
 * kept. The change is made to `available`; the other on-hand states
 * (committed, reserved and so on) are not touched, so on-hand moves by the
 * same amount. Uncounted lines are left alone; they are never treated as zero.
 */
async function buildStocktakeDocument(
  db: TenantDb,
  stocktake: StocktakeRow,
  lines: readonly CountLine[],
): Promise<BuiltDocument> {
  const counted = lines.filter((line) => line.countedQty !== null);
  if (counted.length === 0) {
    return { ok: false, error: "Enter at least one count before completing." };
  }

  const variances = counted.filter((line) => stocktakeLineDelta(line) !== 0);
  const items = await findVariantsById(
    db,
    variances.map((line) => line.shopifyVariantId),
  );

  const seen = new Set<string>();
  const repeated = new Set<string>();
  const unresolved = new Set<string>();
  for (const line of variances) {
    const title =
      items.get(line.shopifyVariantId)?.title ?? line.shopifyVariantId;
    if (seen.has(line.shopifyVariantId)) repeated.add(title);
    seen.add(line.shopifyVariantId);
    if (!items.get(line.shopifyVariantId)?.inventoryItemId) {
      unresolved.add(title);
    }
  }
  if (repeated.size > 0) {
    return {
      ok: false,
      error: `These items are on the count more than once, so their counts cannot be applied: ${[...repeated].join(", ")}.`,
    };
  }
  if (unresolved.size > 0) {
    return {
      ok: false,
      error: `Shopify inventory is not linked yet for: ${[...unresolved].join(", ")}. ${SYNC_CATALOG_HINT}, then complete the count again.`,
    };
  }

  const lineByItem = new Map<
    string,
    { shopifyVariantId: string; title: string }
  >();
  const desired = variances.map((line) => {
    const item = items.get(line.shopifyVariantId)!;
    lineByItem.set(item.inventoryItemId!, {
      shopifyVariantId: line.shopifyVariantId,
      title: item.title,
    });
    return {
      inventoryItemId: item.inventoryItemId!,
      variantId: ledgerVariantId(line.shopifyVariantId),
      locationId: stocktake.locationId,
      delta: stocktakeLineDelta(line)!,
      changeFromQuantity: null,
    };
  });

  return {
    ok: true,
    document: stocktakeDocument(stocktake.id, desired),
    lineByItem,
  };
}

/**
 * Inventory items this count has already sent to Shopify, or may have. Their
 * quantity in Shopify no longer says anything about movement during the
 * count, because the count itself changed it.
 */
async function readItemsSentToShopify(
  db: TenantDb,
  stocktakeId: string,
): Promise<Set<string>> {
  const operations = (await db.inventoryOperation.findMany({
    where: { sourceType: STOCKTAKE_SOURCE_TYPE, sourceId: stocktakeId },
    select: { id: true },
  })) as Array<{ id: string }>;
  if (operations.length === 0) return new Set();
  const lines = (await db.inventoryOperationLine.findMany({
    where: {
      operationId: { in: operations.map((operation) => operation.id) },
      status: { in: ["APPLIED", "IN_FLIGHT"] },
    },
    select: { inventoryItemGid: true },
  })) as Array<{ inventoryItemGid: string }>;
  return new Set(lines.map((line) => line.inventoryItemGid));
}

interface ShopifyCheck {
  /** Lines whose stock moved in Shopify and that wait for review. */
  awaitingReview: number;
  /** Counted lines whose expected quantity still has to be read from Shopify. */
  unread: number;
  /** True when an expected quantity was replaced, so the variances changed. */
  expectedChanged: boolean;
  /** What Shopify answered for the items read live; null for an item it does not stock at the location. */
  live: Map<string, number | null>;
}

/**
 * Compare the counted lines with Shopify before anything is sent.
 *
 * A line whose expected quantity was read from Shopify (when the count
 * started, or when the line was counted) is flagged for review if Shopify's
 * quantity no longer matches it: a sale fulfilled or a delivery received in
 * between changes what the variance should be, and only the person who
 * counted knows whether the units were counted before or after it.
 *
 * A line whose expected quantity is still a synced one cannot be told apart
 * from a line whose stock moved, because the sync may simply be behind. Its
 * expected quantity is replaced with Shopify's quantity now, so its variance
 * is measured from real stock; the count is not sent while such lines remain.
 *
 * Shopify is read live for up to `LIVE_MOVEMENT_CHECK_LIMIT` lines per call:
 * the unread ones first, then lines with a variance, then the rest. Lines
 * beyond the limit that were read before are compared with the synced
 * quantity. Lines already reviewed, and items this count has already changed
 * in Shopify, are not checked again.
 *
 * Returns null when Shopify could not be read.
 */
async function checkAgainstShopify(
  db: TenantDb,
  admin: AdminGraphQLClient | null,
  stocktake: StocktakeRow,
  lines: readonly CountLine[],
  options: StocktakeOptions,
  /** Time limits of the transaction that saves what was read. */
  limits: TransactionLimits,
): Promise<ShopifyCheck | null> {
  const unreviewed = lines.filter(
    (line) => line.countedQty !== null && line.movementReviewedAt === null,
  );
  if (unreviewed.length === 0) {
    return {
      awaitingReview: 0,
      unread: 0,
      expectedChanged: false,
      live: new Map(),
    };
  }

  const [variants, sent] = await Promise.all([
    findVariantsById(
      db,
      unreviewed.map((line) => line.shopifyVariantId),
    ),
    readItemsSentToShopify(db, stocktake.id),
  ]);
  const checkable = unreviewed.flatMap((line) => {
    const itemId = variants.get(line.shopifyVariantId)?.inventoryItemId;
    return itemId && !sent.has(itemId) ? [{ line, itemId }] : [];
  });
  type Checkable = (typeof checkable)[number];
  const isUnread = ({ line }: Checkable) => line.expectedReadAt === null;
  const hasVariance = ({ line }: Checkable) =>
    line.countedQty !== line.expectedQty;

  const readLive = liveReader(admin, stocktake.quantityBasis, options);
  if (!readLive && checkable.some(isUnread)) return null;
  const read = checkable.filter((entry) => !isUnread(entry));
  const live = readLive
    ? [
        ...checkable.filter(isUnread),
        ...read.filter(hasVariance),
        ...read.filter((entry) => !hasVariance(entry)),
      ].slice(0, LIVE_MOVEMENT_CHECK_LIMIT)
    : [];
  const liveIds = new Set(live.map(({ itemId }) => itemId));
  let liveQuantities = new Map<string, number | null>();
  if (readLive && liveIds.size > 0) {
    try {
      liveQuantities = await readLive(stocktake.locationId, [...liveIds]);
    } catch {
      return null;
    }
  }
  const synced = await readStockedLevels(
    db,
    stocktake.locationId,
    read.flatMap(({ itemId }) => (liveIds.has(itemId) ? [] : [itemId])),
  );

  const nowRead: Array<{ id: string; quantity: number }> = [];
  const notStocked: string[] = [];
  const moved: Array<{ id: string; quantity: number }> = [];
  const settledAgain: string[] = [];
  let unread = 0;
  for (const entry of checkable) {
    const { line, itemId } = entry;
    if (isUnread(entry)) {
      if (!liveIds.has(itemId)) {
        unread += 1;
        continue;
      }
      // No reading means Shopify does not stock the item here any more. The
      // line counts as read, so it is not asked for again; completion
      // refuses a change for it before anything is sent.
      const quantity = liveQuantities.get(itemId) ?? null;
      if (quantity === null) notStocked.push(line.id);
      else nowRead.push({ id: line.id, quantity });
      continue;
    }
    const level = synced.get(itemId);
    const current = liveIds.has(itemId)
      ? liveQuantities.get(itemId)
      : level && basisQuantity(level, stocktake.quantityBasis);
    // No reading (not stocked any more, or not synced) is not evidence of
    // movement; completion refuses a change for an item that is not stocked.
    if (current === null || current === undefined) continue;
    if (current !== line.expectedQty) {
      moved.push({ id: line.id, quantity: current });
    } else if (line.movementDetectedQty !== null) {
      settledAgain.push(line.id);
    }
  }

  const flagged = moved.slice(0, MOVEMENT_BATCH_LIMIT);
  if (
    nowRead.length === 0 &&
    notStocked.length === 0 &&
    flagged.length === 0 &&
    settledAgain.length === 0
  ) {
    return {
      awaitingReview: lines.filter(awaitsMovementReview).length,
      unread,
      expectedChanged: false,
      live: liveQuantities,
    };
  }

  const byQuantity = (entries: Array<{ id: string; quantity: number }>) => {
    const grouped = new Map<number, string[]>();
    for (const { id, quantity } of entries) {
      const ids = grouped.get(quantity) ?? [];
      ids.push(id);
      grouped.set(quantity, ids);
    }
    return grouped;
  };
  const readAt = clock(options)();
  const saved = await db.$transaction(async (tx: TenantDb) => {
    if (!(await lockOpenStocktake(tx, stocktake.id))) {
      return { awaitingReview: 0, unread: 0, expectedChanged: false };
    }
    const unreviewedLine = {
      stocktakeId: stocktake.id,
      movementReviewedAt: null,
    };
    let expectedChanged = false;
    for (const [quantity, ids] of byQuantity(nowRead)) {
      const updated = await tx.stocktakeLineItem.updateMany({
        where: { ...unreviewedLine, id: { in: ids }, expectedReadAt: null },
        data: expectedReadNow(quantity, readAt),
      });
      expectedChanged ||= updated.count > 0;
    }
    for (const part of chunked(notStocked, LOOKUP_CHUNK)) {
      await tx.stocktakeLineItem.updateMany({
        where: { ...unreviewedLine, id: { in: part }, expectedReadAt: null },
        data: { expectedReadAt: readAt },
      });
    }
    for (const [quantity, ids] of byQuantity(flagged)) {
      await tx.stocktakeLineItem.updateMany({
        where: { ...unreviewedLine, id: { in: ids } },
        data: { movementDetectedQty: quantity },
      });
    }
    for (const part of chunked(settledAgain, LOOKUP_CHUNK)) {
      await tx.stocktakeLineItem.updateMany({
        where: { ...unreviewedLine, id: { in: part } },
        data: { movementDetectedQty: null },
      });
    }
    const awaitingReview = (await tx.stocktakeLineItem.count({
      where: {
        ...unreviewedLine,
        countedQty: { not: null },
        movementDetectedQty: { not: null },
      },
    })) as number;
    return { awaitingReview, unread, expectedChanged };
  }, limits);
  return { ...saved, live: liveQuantities };
}

/**
 * The differences this count would still send for items Shopify does not
 * stock at the location. Shopify accepts such a change, but makes it to a
 * quantity it does not show there, so the count would read as applied where
 * the merchant sees no stock (issue 288).
 *
 * Only a difference that is still to be sent is checked. One that Shopify
 * has confirmed is not sent again, and a change that only puts an earlier
 * difference back restores what Shopify held before the count. An operation
 * Shopify has not finished answering is resumed as it was recorded, so an
 * item is left out when that operation already holds its whole difference;
 * if the count changed since, the rest is a new change and is checked.
 *
 * `read` is what the movement check read live in this request. Items it did
 * not read are read now, as long as the request stays within
 * `LIVE_MOVEMENT_CHECK_LIMIT` live reads; an item beyond that counts as
 * stocked while its synced level is active.
 *
 * Returns null when Shopify could not be read, and nothing when there is no
 * Admin client to read with. At most `NAMED_PROBLEM_LIMIT` items are named;
 * `total` counts them all.
 */
async function findUnstockedDifferences(
  db: TenantDb,
  admin: AdminGraphQLClient | null,
  stocktake: StocktakeRow,
  built: Extract<BuiltDocument, { ok: true }>,
  read: ReadonlyMap<string, number | null>,
  options: StocktakeOptions,
): Promise<{ total: number; problems: StocktakeLineProblem[] } | null> {
  const none = { total: 0, problems: [] };
  const readLive = liveReader(admin, stocktake.quantityBasis, options);
  if (!readLive) return none;

  const ledger = await readDocumentLedgerState(db, built.document);
  const inFlight = new Map<string, number>();
  if (ledger.unfinishedOperationId) {
    const lines = (await db.inventoryOperationLine.findMany({
      where: {
        operationId: ledger.unfinishedOperationId,
        status: { not: "APPLIED" },
      },
      select: { inventoryItemGid: true, delta: true },
    })) as Array<{ inventoryItemGid: string; delta: number }>;
    for (const line of lines) inFlight.set(line.inventoryItemGid, line.delta);
  }
  const toSend = ledger.outstanding
    .filter(
      (change) =>
        built.lineByItem.has(change.inventoryItemId) &&
        change.delta !== (inFlight.get(change.inventoryItemId) ?? 0),
    )
    .map((change) => change.inventoryItemId);

  const unread = toSend.filter((itemId) => !read.has(itemId));
  const readNow = unread.slice(
    0,
    Math.max(0, LIVE_MOVEMENT_CHECK_LIMIT - read.size),
  );
  let quantities = read;
  if (readNow.length > 0) {
    try {
      quantities = new Map([
        ...read,
        ...(await readLive(stocktake.locationId, readNow)),
      ]);
    } catch {
      return null;
    }
  }
  const bySync = new Set(unread.slice(readNow.length));
  const synced = await readStockedLevels(db, stocktake.locationId, [...bySync]);
  const unstocked = toSend.filter((itemId) =>
    bySync.has(itemId)
      ? !synced.has(itemId)
      : (quantities.get(itemId) ?? null) === null,
  );

  return {
    total: unstocked.length,
    problems: unstocked.slice(0, NAMED_PROBLEM_LIMIT).map((itemId) => ({
      ...built.lineByItem.get(itemId)!,
      message:
        "Shopify does not stock this item at this location, so the count cannot change its stock there. Stock it at the location in Shopify first, or clear its count to leave it unchanged.",
    })),
  };
}

const itemsText = (count: number) =>
  `${count.toLocaleString("en-US")} ${count === 1 ? "item" : "items"}`;

/** Why a count that was being completed stays open instead. */
type StayedOpen = "recount" | "movement" | "changed";

/**
 * The document a count stands for now, or why it may not be completed as it
 * stands: a line waits for its recount ("recount"), a line waits for a
 * movement review ("movement"), or a line has no count that was not accepted
 * or cannot be sent ("changed"). Call it under the count's lock, so no line
 * changes after it.
 */
async function documentToComplete(
  tx: TenantDb,
  stocktake: StocktakeRow,
  acceptUncounted: boolean | undefined,
): Promise<InventoryDocument | StayedOpen> {
  const lines = await loadCountLines(tx, stocktake.id);
  if (lines.some(awaitsRecount)) return "recount";
  if (lines.some(awaitsMovementReview)) return "movement";
  if (!acceptUncounted && lines.some((line) => line.countedQty === null)) {
    return "changed";
  }
  const built = await buildStocktakeDocument(tx, stocktake, lines);
  return built.ok ? built.document : "changed";
}

/** Whether two documents of one count ask for the same stock changes. */
const sameChanges = (a: InventoryDocument, b: InventoryDocument) =>
  a.desired.length === b.desired.length &&
  a.desired.every(
    (change, index) =>
      change.inventoryItemId === b.desired[index].inventoryItemId &&
      change.delta === b.desired[index].delta,
  );

/**
 * Apply a count's variances to Shopify and close the count.
 *
 * Before anything is sent the count must be whole: items without a count are
 * either counted, zero-filled or explicitly left unchanged
 * (`acceptUncounted`), and every line whose stock moved in Shopify during the
 * count has been reviewed.
 *
 * The count is closed only when the ledger shows every variance applied.
 * Pressing complete again, twice at once, or after a partial failure sends
 * only what Shopify has not confirmed yet; a completed count sends nothing.
 *
 * A count stays in progress while its lines are counted, so its status does
 * not stop a request that read the lines before someone else changed them.
 * Nothing is recorded to send unless, under the count's lock, the count
 * still stands for the changes this request worked out.
 *
 * A step that cannot get the count's lock in time, or runs past its limit
 * with it, saves nothing. The request is told the count was not completed
 * and to try again, and the count stays open.
 */
export async function completeStocktake(
  db: TenantDb,
  admin: AdminGraphQLClient | null,
  actor: InventoryActor,
  stocktakeId: string,
  options: CompleteStocktakeOptions = {},
): Promise<CompleteStocktakeResult> {
  const fail = (
    error: string,
    extra: {
      problems?: StocktakeLineProblem[];
      blocker?: CompletionBlocker;
      continues?: CompletionRemainder;
    } = {},
  ): CompleteStocktakeResult => ({
    ok: false,
    error,
    problems: extra.problems ?? [],
    blocker: extra.blocker ?? null,
    ...(extra.continues ? { continues: extra.continues } : {}),
  });
  const notOpen = async (): Promise<CompleteStocktakeResult> => {
    const now = await findStocktake(db, stocktakeId);
    return now?.status === "COMPLETED"
      ? { ok: true, alreadyCompleted: true }
      : fail("Only a count that is in progress can be completed.");
  };
  /** The count was changed by someone else while this request completed it. */
  const stayedOpen = (why: StayedOpen): CompleteStocktakeResult => {
    if (why === "recount") {
      return fail(
        "A recount was asked for while this stocktake was being completed, so it stays open. Count the item again, or keep its count, then complete it again.",
        { blocker: "RECOUNT" },
      );
    }
    if (why === "movement") {
      // Another press of Complete compared the count with Shopify meanwhile.
      return fail(
        "Stock moved in Shopify while this stocktake was being completed, so it stays open. Review the items that moved, then complete it again.",
        { blocker: "MOVEMENT" },
      );
    }
    return fail(
      "A count was saved while this stocktake was being completed. Complete it again to apply the latest counts.",
    );
  };

  const limits = options.transactionLimits ?? COMPLETION_LIMITS;

  const stocktake = await findStocktake(db, stocktakeId);
  if (!stocktake) return fail(NOT_FOUND_MESSAGE);
  if (stocktake.status !== "IN_PROGRESS") return notOpen();

  const isEnabled = options.isCapabilityEnabled ?? isInventoryWriteEnabled;
  if (!isEnabled("stocktakeInventoryWrites")) {
    return fail(
      "Stocktake inventory changes are switched off for this app. Nothing was sent to Shopify and the count stays open.",
    );
  }

  const lines = await loadCountLines(db, stocktake.id);
  let built = await buildStocktakeDocument(db, stocktake, lines);
  if (!built.ok) return fail(built.error);

  const recounts = lines.filter(awaitsRecount).length;
  if (recounts > 0) {
    return fail(
      recounts === 1
        ? "1 item on this count waits for a recount. Count it again, or keep its count, then complete the count. Nothing was sent to Shopify."
        : `${itemsText(recounts)} on this count wait for a recount. Count them again, or keep their counts, then complete the count. Nothing was sent to Shopify.`,
      { blocker: "RECOUNT" },
    );
  }

  const uncounted = lines.filter((line) => line.countedQty === null).length;
  if (uncounted > 0 && !options.acceptUncounted) {
    return fail(
      uncounted === 1
        ? "1 item on this count has no count. Count it, mark it as zero, or complete the count leaving it unchanged."
        : `${itemsText(uncounted)} on this count have no count. Count them, mark them as zero, or complete the count leaving them unchanged.`,
      { blocker: "UNCOUNTED" },
    );
  }

  let check;
  try {
    check = await checkAgainstShopify(
      db,
      admin,
      stocktake,
      lines,
      options,
      limits,
    );
  } catch (err) {
    if (!isTransactionTimeout(err)) throw err;
    // What Shopify now holds could not be saved; this request sent nothing.
    return fail(
      `${NOT_CHECKED_IN_TIME} Nothing was sent to Shopify. Try again in a moment.`,
    );
  }
  if (check === null) return fail(UNREADABLE_AT_COMPLETION);
  if (check.unread > 0) {
    return fail(
      `Shopify's current quantities still have to be read for ${itemsText(check.unread)} on this count. Complete the count again to continue. Nothing was sent to Shopify.`,
      { continues: { step: "READ", remaining: check.unread } },
    );
  }
  const awaitingReview = check.awaitingReview;
  if (awaitingReview > 0) {
    return fail(
      `Stock moved in Shopify for ${itemsText(awaitingReview)} while this count was open. Review ${awaitingReview === 1 ? "it" : "them"}, then complete the count again. Nothing was sent to Shopify.`,
      { blocker: "MOVEMENT" },
    );
  }

  if (check.expectedChanged) {
    // Variances are measured from the quantities just read.
    built = await buildStocktakeDocument(
      db,
      stocktake,
      await loadCountLines(db, stocktake.id),
    );
    if (!built.ok) return fail(built.error);
  }

  const document = built.document;
  const unstocked = await findUnstockedDifferences(
    db,
    admin,
    stocktake,
    built,
    check.live,
    options,
  );
  if (unstocked === null) return fail(UNREADABLE_AT_COMPLETION);
  if (unstocked.total > 0) {
    const one = unstocked.total === 1;
    return fail(
      `${itemsText(unstocked.total)} on this count ${one ? "is" : "are"} not stocked at this location in Shopify. Nothing more was sent to Shopify and the count stays open. Stock ${one ? "it" : "them"} at the location in Shopify, or clear ${one ? "its count" : "their counts"}, then complete the count again.`,
      { problems: unstocked.problems },
    );
  }

  let outOfDate: StayedOpen | null = null;
  let settle;
  try {
    settle = await settleInventoryDocument(
      db,
      admin,
      {
        ...document,
        actor,
        note: null,
        recordLimits: limits,
        holdOpen: async (tx) => {
          if (!(await lockOpenStocktake(tx, stocktake.id))) return false;
          const now = await documentToComplete(
            tx,
            stocktake,
            options.acceptUncounted,
          );
          if (typeof now === "string") outOfDate = now;
          else if (!sameChanges(now, document)) outOfDate = "changed";
          return outOfDate === null;
        },
      },
      options,
    );
  } catch (err) {
    if (err instanceof InventoryDocumentClosedError) {
      return outOfDate ? stayedOpen(outOfDate) : notOpen();
    }
    if (err instanceof InventoryDocumentBusyError) {
      // The operation it was about to record was not recorded or sent. A
      // count with more differences than one operation holds may have sent
      // an earlier part, which the next attempt does not send again.
      return fail(
        `${NOT_CHECKED_IN_TIME} Try again in a moment; nothing is sent to Shopify twice.`,
      );
    }
    if (err instanceof InventoryOperationConflictError) {
      return fail(
        "This count changed while it was being completed. Reload the page and complete it again.",
      );
    }
    if (err instanceof InventoryOperationValidationError) {
      return fail(err.message);
    }
    throw err;
  }
  if (!settle.settled) {
    // Shopify took everything this request sent and more is left only
    // because one request sends so much: the next one sends the rest.
    const sentItsShare =
      settle.operation?.status === "APPLIED" && settle.outstanding.length > 0;
    return fail(describeUnsettled(settle, "The count stays open."), {
      problems: describeLineProblems(settle.operation, built.lineByItem),
      ...(sentItsShare
        ? {
            continues: {
              step: "SEND",
              remaining: settle.outstanding.length,
            },
          }
        : {}),
    });
  }

  // Shopify now holds the counted quantities. Before the count closes, keep
  // the unit cost of every line that changed stock, so the value of the
  // differences on the record does not move with later cost changes. If a
  // count is saved between here and the lock below, the closing check sees
  // the change and the count stays open; completing again repeats this step.
  await keepDifferenceCosts(db, stocktake.id);

  const closing = db.$transaction(async (tx: TenantDb) => {
    if (!(await lockOpenStocktake(tx, stocktake.id))) return "not_open";
    const now = await documentToComplete(
      tx,
      stocktake,
      options.acceptUncounted,
    );
    if (typeof now === "string") return now;
    const state = await readDocumentLedgerState(tx, now);
    if (state.unfinishedOperationId || state.outstanding.length > 0) {
      return "changed";
    }
    await tx.stocktake.update({
      where: { id: stocktake.id },
      data: {
        status: "COMPLETED",
        completedAt: clock(options)(),
        completedByUserId: actor.shopifyUserId,
      },
    });
    return "closed";
  }, limits);
  const outcome = await closing.catch((err: unknown) => {
    if (!isTransactionTimeout(err)) throw err;
    return "not_closed_in_time" as const;
  });

  if (outcome === "not_closed_in_time") {
    // The ledger shows every difference applied; only the close is missing.
    return fail(
      "Shopify has the counted quantities, but the count could not be closed in time, so it stays open. Complete it again to close it; nothing is sent to Shopify twice.",
    );
  }
  if (outcome === "closed") return { ok: true, alreadyCompleted: false };
  if (outcome === "not_open") return notOpen();
  // Counts that were sent before the change stay in Shopify; the latest
  // counts go out as a further change when the count is completed again.
  return stayedOpen(outcome);
}

/**
 * Abandon a count without changing stock. A count that has already changed
 * stock in Shopify, or whose last attempt Shopify has not finished answering,
 * cannot be cancelled: it has to be completed so the ledger and Shopify agree.
 */
export async function cancelStocktake(
  db: TenantDb,
  input: { stocktakeId: string; actor?: InventoryActor | null },
  options: { now?: () => Date } = {},
): Promise<CancelStocktakeResult> {
  const stocktake = await findStocktake(db, input.stocktakeId);
  if (!stocktake) return { ok: false, error: NOT_FOUND_MESSAGE };
  if (stocktake.status === "CANCELLED") {
    return { ok: true, alreadyCancelled: true };
  }

  return db.$transaction(async (tx: TenantDb) => {
    if (!(await lockOpenStocktake(tx, stocktake.id))) {
      const now = await findStocktake(tx, stocktake.id);
      return now?.status === "CANCELLED"
        ? { ok: true as const, alreadyCancelled: true }
        : {
            ok: false as const,
            error: "Only a count that is in progress can be cancelled.",
          };
    }
    const state = await readDocumentLedgerState(
      tx,
      stocktakeDocument(stocktake.id, []),
    );
    if (state.unfinishedOperationId) {
      return {
        ok: false as const,
        error:
          "Shopify has not finished answering for this count's last attempt. Complete the count again first; it cannot be cancelled until then.",
      };
    }
    if (state.outstanding.length > 0) {
      return {
        ok: false as const,
        error: `This count has already changed ${itemsText(state.outstanding.length)} in Shopify, so it cannot be cancelled. Complete it, or set those counts back to their expected quantities and complete it to put the stock back.`,
      };
    }
    await tx.stocktake.update({
      where: { id: stocktake.id },
      data: {
        status: "CANCELLED",
        cancelledAt: clock(options)(),
        cancelledByUserId: input.actor?.shopifyUserId ?? null,
      },
    });
    return { ok: true as const, alreadyCancelled: false };
  });
}
