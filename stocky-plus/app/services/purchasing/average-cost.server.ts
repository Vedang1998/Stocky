/**
 * Average unit cost, Stocky's way (Q-005). Receiving moves a variant's
 * average and records why; the Stocky import can start one that a variant
 * does not have yet; nothing else sets it. The arithmetic and Stocky's
 * exceptions are in `lib/purchasing/average-cost.ts`; the rules are in
 * docs/purchasing/AVERAGE_COST.md.
 *
 * Receiving runs inside the transaction that settles a receipt or its
 * reversal, after the receipt was claimed, so each receipt line moves the
 * average once. It must never fail that settlement: a line whose cost cannot
 * be used is left out and counted, and the statements are batched where the
 * order allows.
 */
import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import {
  nextAverageCost,
  type AverageCostRule,
} from "../../lib/purchasing/average-cost";
import { toShopCurrency } from "../../lib/purchasing/totals";
import type { TenantDb } from "../../tenant/tenant-db.server";
import type { InventoryOperationLineResult } from "../inventory-writes/types";
import type { PurchasingActor } from "./actor.server";
import {
  totalsFor,
  type PurchaseOrderRecord,
} from "./purchase-order-records.server";
import { resolveVariants, variantDisplayName } from "./variants.server";

/** One receipt line's units, received (positive) or taken back out. */
export type CostMovement = {
  receiptLineId: string;
  lineItemId: string;
  variantGid: string;
  inventoryItemGid: string;
  quantity: number;
};

export type AverageCostOutcome = {
  /** Receipt lines that moved or kept an average, with an event each. */
  recorded: number;
  /** Lines left out, for example with no exchange rate for the order's currency. */
  skipped: number;
};

type AverageRow = {
  variantGid: string;
  averageCost: Prisma.Decimal | null;
  currencyCode: string | null;
  lastEventId: string | null;
};

type CostEventKind = "RECEIPT" | "RECEIPT_REVERSAL";

function readAverages(tx: TenantDb, variantGids: string[]): Promise<AverageRow[]> {
  return tx.variantAverageCost.findMany({
    where: { variantGid: { in: variantGids } },
    select: { variantGid: true, averageCost: true, currencyCode: true, lastEventId: true },
  });
}

/**
 * Lock every variant's average row, creating the empty ones first, in a fixed
 * order so two receipts that share variants queue instead of deadlocking.
 */
async function lockAverages(
  tx: TenantDb,
  variantGids: string[],
): Promise<Map<string, AverageRow>> {
  const sorted = [...new Set(variantGids)].sort();
  await tx.variantAverageCost.createMany({
    data: sorted.map((variantGid) => ({ variantGid })),
    skipDuplicates: true,
  });
  const now = new Date();
  for (const variantGid of sorted) {
    await tx.variantAverageCost.updateMany({
      where: { variantGid },
      data: { updatedAt: now },
    });
  }
  const rows = await readAverages(tx, sorted);
  return new Map(rows.map((row) => [row.variantGid, row]));
}

/**
 * Available units of each inventory item across all locations just before
 * the movement. The receiving location's figure is the quantity after the
 * change less the change: Shopify's answer to it, else the live read taken
 * after it. The other locations' figures, and the receiving location's when
 * neither is known, come from the stored inventory facts.
 */
async function stockBefore(
  tx: TenantDb,
  locationGid: string,
  movements: CostMovement[],
  ledger: Map<string, InventoryOperationLineResult>,
  availableAfter: Map<string, number | null>,
): Promise<Map<string, number>> {
  const itemGids = [...new Set(movements.map((m) => m.inventoryItemGid))];
  const facts: Array<{
    inventoryItemGid: string;
    locationGid: string;
    availableQuantity: number | null;
  }> = await tx.shopifyInventoryLevelFact.findMany({
    where: {
      inventoryItemGid: { in: itemGids },
      isActive: true,
      existenceState: "LIVE",
    },
    select: { inventoryItemGid: true, locationGid: true, availableQuantity: true },
  });
  const stock = new Map<string, number>();
  for (const itemGid of itemGids) {
    const sent = ledger.get(itemGid);
    const after =
      sent?.quantityAfterChange ??
      (sent?.status === "APPLIED" ? availableAfter.get(itemGid) : null) ??
      null;
    const here = sent && after !== null ? after - sent.delta : null;
    let total = 0;
    for (const fact of facts) {
      if (fact.inventoryItemGid !== itemGid) continue;
      if (fact.locationGid === locationGid && here !== null) continue;
      total += fact.availableQuantity ?? 0;
    }
    stock.set(itemGid, total + (here ?? 0));
  }
  return stock;
}

/**
 * Each receipt line's landed unit cost in shop currency, from its order line;
 * null without a rate or when it is below zero.
 */
function receiptUnitCosts(
  po: PurchaseOrderRecord,
  movements: CostMovement[],
  currencyCode: string,
): Map<string, Prisma.Decimal | null> {
  const sameCurrency = po.currency === currencyCode;
  const byLine = new Map(
    totalsFor(po).lines.map((line) => {
      const cost = toShopCurrency(line.landedUnitCost, po.exchangeRate, sameCurrency);
      // An allocated discount larger than the line leaves no usable cost.
      return [line.id, cost?.isNegative() ? null : cost];
    }),
  );
  return new Map(
    movements.map((m) => [m.receiptLineId, byLine.get(m.lineItemId) ?? null]),
  );
}

type ReceivedEvent = { id: string; unitCost: Prisma.Decimal; averageBefore: Prisma.Decimal | null };

/** What each receipt line recorded when it arrived: its RECEIPT event. */
async function receivedEvents(
  tx: TenantDb,
  movements: CostMovement[],
  currencyCode: string,
): Promise<Map<string, ReceivedEvent>> {
  const events: Array<ReceivedEvent & { receiptLineId: string | null; currencyCode: string }> =
    await tx.averageCostEvent.findMany({
      where: {
        kind: "RECEIPT",
        receiptLineId: { in: movements.map((m) => m.receiptLineId) },
      },
      select: {
        id: true,
        receiptLineId: true,
        unitCost: true,
        averageBefore: true,
        currencyCode: true,
      },
    });
  return new Map(
    events
      .filter((event) => event.currencyCode === currencyCode)
      .map((event) => [event.receiptLineId!, event]),
  );
}

/**
 * For a reversal: the variants whose average was last set by this very
 * receipt, with the average from before it (null: it had none). Nothing came
 * between, so the delivery can be undone exactly; recomputing would leave a
 * first cost or a reset in place.
 */
function averagesToRestore(
  movements: CostMovement[],
  averages: Map<string, AverageRow>,
  received: Map<string, ReceivedEvent>,
): Map<string, Prisma.Decimal | null> {
  const ownEvents = new Map<string, Set<string>>();
  const before = new Map<string, Prisma.Decimal | null>();
  for (const m of movements) {
    const event = received.get(m.receiptLineId);
    if (!event) continue;
    const own = ownEvents.get(m.variantGid) ?? new Set<string>();
    own.add(event.id);
    ownEvents.set(m.variantGid, own);
    // Lines are settled in the order they were received, so a variant's
    // first line holds the average from before the receipt (after any
    // starting cost the receipt took from Shopify).
    if (!before.has(m.variantGid)) before.set(m.variantGid, event.averageBefore);
  }
  const restore = new Map<string, Prisma.Decimal | null>();
  for (const [variantGid, own] of ownEvents) {
    const last = averages.get(variantGid)?.lastEventId;
    if (last && own.has(last)) restore.set(variantGid, before.get(variantGid)!);
  }
  return restore;
}

/**
 * The Shopify cost per item of each variant with no average yet, when it is
 * a positive amount in shop currency: the starting average a delivery is
 * weighed against, as Stocky starts from cost per item.
 */
async function shopifyStartingCosts(
  tx: TenantDb,
  movements: CostMovement[],
  averages: Map<string, AverageRow>,
  currencyCode: string,
): Promise<Map<string, Prisma.Decimal>> {
  const itemByVariant = new Map<string, string>();
  for (const m of movements) {
    const row = averages.get(m.variantGid);
    if (!row?.averageCost || row.currencyCode !== currencyCode) {
      itemByVariant.set(m.variantGid, m.inventoryItemGid);
    }
  }
  if (itemByVariant.size === 0) return new Map();
  const facts: Array<{
    shopifyGid: string;
    unitCostAmount: Prisma.Decimal | null;
  }> = await tx.shopifyInventoryItemFact.findMany({
    where: {
      shopifyGid: { in: [...new Set(itemByVariant.values())] },
      existenceState: "LIVE",
      unitCostAccess: "PRESENT",
      unitCostCurrencyCode: currencyCode,
      unitCostAmount: { gt: 0 },
    },
    select: { shopifyGid: true, unitCostAmount: true },
  });
  const costByItem = new Map(
    facts.map((fact) => [fact.shopifyGid, fact.unitCostAmount!]),
  );
  const starting = new Map<string, Prisma.Decimal>();
  for (const [variantGid, itemGid] of itemByVariant) {
    const cost = costByItem.get(itemGid);
    if (cost) starting.set(variantGid, cost);
  }
  return starting;
}

/**
 * Move the averages of the variants on a settled receipt (`RECEIPT`) or its
 * settled reversal (`RECEIPT_REVERSAL`), one event per receipt line. A shop
 * whose currency is not known yet records nothing.
 */
export async function applyAverageCosts(
  tx: TenantDb,
  input: {
    kind: CostEventKind;
    po: PurchaseOrderRecord;
    receiptId: string;
    locationGid: string;
    currencyCode: string | null;
    movements: CostMovement[];
    ledger: Map<string, InventoryOperationLineResult>;
    /** Live available units after the change, for lines Shopify answered without one. */
    availableAfter: Map<string, number | null>;
    actor: PurchasingActor;
  },
): Promise<AverageCostOutcome> {
  const { kind, po, currencyCode } = input;
  const movements = input.movements.filter((m) => m.quantity !== 0);
  if (movements.length === 0) return { recorded: 0, skipped: 0 };
  if (!currencyCode) return { recorded: 0, skipped: movements.length };

  const averages = await lockAverages(
    tx,
    movements.map((m) => m.variantGid),
  );
  const received =
    kind === "RECEIPT_REVERSAL" ? await receivedEvents(tx, movements, currencyCode) : null;
  const unitCosts = new Map<string, Prisma.Decimal | null>(
    received
      ? movements.map((m) => [m.receiptLineId, received.get(m.receiptLineId)?.unitCost ?? null])
      : receiptUnitCosts(po, movements, currencyCode),
  );
  const restore = received
    ? averagesToRestore(movements, averages, received)
    : new Map<string, Prisma.Decimal | null>();
  const stock = await stockBefore(
    tx,
    input.locationGid,
    movements,
    input.ledger,
    input.availableAfter,
  );
  const starting =
    kind === "RECEIPT"
      ? await shopifyStartingCosts(tx, movements, averages, currencyCode)
      : new Map<string, Prisma.Decimal>();

  const shared = {
    currencyCode,
    purchaseOrderId: po.id,
    receiptId: input.receiptId,
    actorType: input.actor.type,
    actorId: input.actor.id,
  };
  const current = new Map<string, { average: Prisma.Decimal | null; eventId: string | null }>();
  for (const [variantGid, row] of averages) {
    current.set(variantGid, {
      average: row.currencyCode === currencyCode ? row.averageCost : null,
      eventId: null,
    });
  }

  // Ids are made here so the events go in one statement and each variant's
  // row can point at its last one. They share one timestamp, so the ids keep
  // their order for the history (sorted by time, then id).
  const events: Omit<Prisma.AverageCostEventCreateManyInput, "shopId">[] = [];
  const batch = randomUUID();
  const nextId = () => `${batch}-${String(events.length).padStart(4, "0")}`;
  let recorded = 0;
  for (const m of movements) {
    const unitCost = unitCosts.get(m.receiptLineId) ?? null;
    if (unitCost === null) continue;
    const state = current.get(m.variantGid)!;
    const opening = starting.get(m.variantGid);
    if (opening && state.eventId === null) {
      // The Shopify cost becomes the starting average only together with a
      // delivery weighed against it.
      const id = nextId();
      events.push({
        ...shared,
        id,
        variantGid: m.variantGid,
        kind: "OPENING",
        rule: "OPENING" satisfies AverageCostRule,
        quantity: 0,
        unitCost: opening,
        averageAfter: opening,
        source: "shopify_cost",
      });
      state.average = opening;
      state.eventId = id;
    }
    const before = stock.get(m.inventoryItemGid) ?? 0;
    let step: { average: Prisma.Decimal | null; rule: AverageCostRule } | null = nextAverageCost({
      average: state.average,
      stock: before,
      quantity: m.quantity,
      unitCost,
    });
    if (step === null) continue;
    // Stocky's "stock would go below zero / none left" keeps the average as
    // is; otherwise a reversal of the last change puts back what was there.
    if (
      restore.has(m.variantGid) &&
      step.rule !== "KEPT_STOCK_WOULD_BE_NEGATIVE" &&
      step.rule !== "KEPT_NO_STOCK_LEFT"
    ) {
      step = { average: restore.get(m.variantGid)!, rule: "RESTORED" };
    }
    const id = nextId();
    events.push({
      ...shared,
      id,
      variantGid: m.variantGid,
      kind,
      rule: step.rule,
      quantity: m.quantity,
      unitCost,
      stockBefore: before,
      averageBefore: state.average,
      averageAfter: step.average,
      receiptLineId: m.receiptLineId,
    });
    current.set(m.variantGid, { average: step.average, eventId: id });
    stock.set(m.inventoryItemGid, before + m.quantity);
    recorded += 1;
  }
  if (events.length > 0) await tx.averageCostEvent.createMany({ data: events });

  for (const [variantGid, state] of current) {
    if (state.eventId === null) continue;
    await tx.variantAverageCost.updateMany({
      where: { variantGid },
      // Back to no average: the row is an empty lock placeholder again.
      data:
        state.average === null
          ? { averageCost: null, currencyCode: null, lastEventId: null, shopifyCostPending: false }
          : {
              averageCost: state.average,
              currencyCode,
              lastEventId: state.eventId,
              shopifyCostPending: true,
            },
    });
  }
  return { recorded, skipped: movements.length - recorded };
}

/**
 * Start averages from another system's figures, as Stocky starts from the
 * averages it had. Only a variant with no average yet in the shop's currency
 * takes one: an average ProPo already moved stays as it is, so importing
 * again changes nothing. Each one set gets an OPENING event. None is marked
 * for Shopify's cost per item: only a delivery, which changes what the stock
 * cost, sends one there.
 */
export async function setOpeningAverages(
  tx: TenantDb,
  input: {
    /** One entry per variant. */
    costs: ReadonlyArray<{ variantGid: string; cost: Prisma.Decimal }>;
    currencyCode: string;
    source: string;
    actor: PurchasingActor;
  },
): Promise<{ set: number; kept: number }> {
  const { costs, currencyCode } = input;
  if (costs.length === 0) return { set: 0, kept: 0 };
  // In the order `lockAverages` uses, so a receipt queues instead of deadlocking.
  const openings = costs
    .map((entry) => ({ ...entry, eventId: randomUUID() }))
    .sort((a, b) => (a.variantGid < b.variantGid ? -1 : 1));
  const opened = (cost: Prisma.Decimal, eventId: string) => ({
    averageCost: cost,
    currencyCode,
    lastEventId: eventId,
    shopifyCostPending: false,
  });

  // On a first import nearly every variant has no row yet, so its row is
  // created with the average in it. A row that exists, or that a receipt
  // creates meanwhile, is skipped here. Nothing is looked up unless one was:
  // on a table this import is filling, each lookup can read all of it.
  const created: { count: number } = await tx.variantAverageCost.createMany({
    data: openings.map(({ variantGid, cost, eventId }) => ({ variantGid, ...opened(cost, eventId) })),
    skipDuplicates: true,
  });
  let set = new Set(openings.map((entry) => entry.eventId));
  if (created.count < openings.length) {
    const hasAverage = (row: AverageRow | undefined) =>
      row !== undefined && row.averageCost !== null && row.currencyCode === currencyCode;
    const rows = new Map(
      (await readAverages(tx, openings.map((entry) => entry.variantGid))).map((row) => [row.variantGid, row]),
    );
    set = new Set(
      openings.flatMap(({ variantGid, eventId }) =>
        rows.get(variantGid)?.lastEventId === eventId ? [eventId] : [],
      ),
    );
    const open = openings.filter(({ variantGid }) => !hasAverage(rows.get(variantGid)));
    if (open.length > 0) {
      // A receipt may have set an average since the read above.
      const locked = await lockAverages(tx, open.map((entry) => entry.variantGid));
      for (const { variantGid, cost, eventId } of open) {
        if (hasAverage(locked.get(variantGid))) continue;
        await tx.variantAverageCost.updateMany({ where: { variantGid }, data: opened(cost, eventId) });
        set.add(eventId);
      }
    }
  }

  if (set.size > 0) {
    await tx.averageCostEvent.createMany({
      data: openings
        .filter((entry) => set.has(entry.eventId))
        .map(({ variantGid, cost, eventId }) => ({
          id: eventId,
          variantGid,
          kind: "OPENING" as const,
          rule: "OPENING" satisfies AverageCostRule,
          quantity: 0,
          unitCost: cost,
          averageAfter: cost,
          currencyCode,
          source: input.source,
          actorType: input.actor.type,
          actorId: input.actor.id,
        })),
    });
  }
  return { set: set.size, kept: costs.length - set.size };
}

/** Which of these variants already have an average in the shop's currency. */
export async function variantsWithAverage(
  db: TenantDb,
  variantGids: readonly string[],
  currencyCode: string,
): Promise<Set<string>> {
  if (variantGids.length === 0) return new Set();
  const rows: Array<{ variantGid: string }> = await db.variantAverageCost.findMany({
    where: { variantGid: { in: [...variantGids] }, currencyCode, averageCost: { not: null } },
    select: { variantGid: true },
  });
  return new Set(rows.map((row) => row.variantGid));
}

export const AVERAGE_COST_PAGE_SIZE = 50;

export type AverageCostRow = {
  variantGid: string;
  name: string;
  sku: string | null;
  averageCost: string;
  currencyCode: string;
  updatedAt: Date;
};

export type AverageCostHistoryRow = {
  id: string;
  kind: "OPENING" | "RECEIPT" | "RECEIPT_REVERSAL";
  rule: AverageCostRule;
  quantity: number;
  unitCost: string;
  stockBefore: number | null;
  averageBefore: string | null;
  /** Null when a reversal put back "no average yet". */
  averageAfter: string | null;
  currencyCode: string;
  source: string | null;
  purchaseOrderId: string | null;
  createdAt: Date;
};

type Page<T> = { rows: T[]; page: number; pages: number; total: number };

function clampPage(requested: number, total: number): { page: number; pages: number } {
  const pages = Math.max(1, Math.ceil(total / AVERAGE_COST_PAGE_SIZE));
  const page = Number.isSafeInteger(requested) ? Math.min(Math.max(requested, 1), pages) : 1;
  return { page, pages };
}

async function variantNames(
  db: TenantDb,
  variantGids: string[],
): Promise<Map<string, { name: string; sku: string | null }>> {
  const snapshots = await resolveVariants(db, variantGids);
  return new Map(
    variantGids.map((gid) => {
      const snapshot = snapshots.get(gid);
      return [
        gid,
        snapshot
          ? { name: variantDisplayName(snapshot), sku: snapshot.sku }
          : { name: "Variant no longer in your catalog", sku: null },
      ];
    }),
  );
}

/** Variants with an average cost, the most recently changed first. */
export async function listAverageCosts(
  db: TenantDb,
  requestedPage: number,
): Promise<Page<AverageCostRow>> {
  const where = { averageCost: { not: null } };
  const total: number = await db.variantAverageCost.count({ where });
  const { page, pages } = clampPage(requestedPage, total);
  const rows: Array<{
    variantGid: string;
    averageCost: Prisma.Decimal;
    currencyCode: string;
    updatedAt: Date;
  }> = await db.variantAverageCost.findMany({
    where,
    orderBy: [{ updatedAt: "desc" }, { variantGid: "asc" }],
    skip: (page - 1) * AVERAGE_COST_PAGE_SIZE,
    take: AVERAGE_COST_PAGE_SIZE,
    select: { variantGid: true, averageCost: true, currencyCode: true, updatedAt: true },
  });
  const names = await variantNames(db, rows.map((row) => row.variantGid));
  return {
    page,
    pages,
    total,
    rows: rows.map((row) => ({
      variantGid: row.variantGid,
      ...names.get(row.variantGid)!,
      averageCost: row.averageCost.toString(),
      currencyCode: row.currencyCode,
      updatedAt: row.updatedAt,
    })),
  };
}

type HistoryEvent = {
  id: string;
  kind: AverageCostHistoryRow["kind"];
  rule: AverageCostRule;
  quantity: number;
  unitCost: Prisma.Decimal;
  stockBefore: number | null;
  averageBefore: Prisma.Decimal | null;
  averageAfter: Prisma.Decimal | null;
  currencyCode: string;
  source: string | null;
  purchaseOrderId: string | null;
  createdAt: Date;
};

/** One variant's average cost changes, newest first; null when it has none. */
export async function getAverageCostHistory(
  db: TenantDb,
  variantGid: string,
  requestedPage: number,
): Promise<(Page<AverageCostHistoryRow> & { name: string; sku: string | null }) | null> {
  const where = { variantGid };
  const total: number = await db.averageCostEvent.count({ where });
  if (total === 0) return null;
  const { page, pages } = clampPage(requestedPage, total);
  const [events, names] = await Promise.all([
    db.averageCostEvent.findMany({
      where,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      skip: (page - 1) * AVERAGE_COST_PAGE_SIZE,
      take: AVERAGE_COST_PAGE_SIZE,
      select: {
        id: true,
        kind: true,
        rule: true,
        quantity: true,
        unitCost: true,
        stockBefore: true,
        averageBefore: true,
        averageAfter: true,
        currencyCode: true,
        source: true,
        purchaseOrderId: true,
        createdAt: true,
      },
    }) as Promise<HistoryEvent[]>,
    variantNames(db, [variantGid]),
  ]);
  return {
    ...names.get(variantGid)!,
    page,
    pages,
    total,
    rows: events.map((event) => ({
      id: event.id,
      kind: event.kind,
      rule: event.rule,
      quantity: event.quantity,
      unitCost: event.unitCost.toString(),
      stockBefore: event.stockBefore,
      averageBefore: event.averageBefore?.toString() ?? null,
      averageAfter: event.averageAfter?.toString() ?? null,
      currencyCode: event.currencyCode,
      source: event.source,
      purchaseOrderId: event.purchaseOrderId,
      createdAt: event.createdAt,
    })),
  };
}
