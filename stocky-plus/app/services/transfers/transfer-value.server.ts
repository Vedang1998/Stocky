/**
 * The value of stock in transit at Shopify's unit cost.
 *
 * A unit is in transit from the moment it leaves the source until it is in
 * stock at the destination, rejected there or put back at the source
 * (`transferInTransitQuantity`). It is valued at the cost last synced from
 * Shopify (`InventoryItem.unitCost`); no cost is kept on a transfer, so the
 * figure moves when costs change. Amounts are decimals from the database to
 * the text; no JavaScript number carries money.
 *
 * A transfer Shopify moves itself (`shopifyTransferId`) has no figure: it is
 * received in Shopify, and ProPo does not know how much of it has arrived.
 */
import type { TenantDb } from "../../tenant/tenant-db.server";
import {
  addValue,
  listCurrencyTotals,
  readUnitCosts,
  valueOf,
  type CurrencyTotals,
  type UnitCost,
} from "../stocktakes/stocktake-value.server";
import {
  transferInTransitQuantity,
  type TransferLineQuantities,
} from "./transfer-quantities";
import type {
  InTransitValue,
  ShopInTransitValue,
  TooManyInTransit,
} from "./transfer-value";

/** Lines of transfers in transit are read this many at a time. */
const PAGE = 2_000;

/**
 * The list of transfers adds up every transfer in transit on each load. Past
 * this many lines it says so and leaves the figure to the transfers' own
 * pages, which stay cheap.
 */
export const IN_TRANSIT_LINE_LIMIT = 50_000;

/** The part of a transfer that decides whether its stock in transit is valued. */
interface ValuedTransfer {
  id: string;
  status: string;
  shopifyTransferId: string | null;
}

const isValued = (transfer: ValuedTransfer) =>
  transfer.status === "IN_TRANSIT" && transfer.shopifyTransferId === null;

interface ValueLine extends TransferLineQuantities {
  id: string;
  shopifyVariantId: string;
}

const VALUE_LINE_SELECT = {
  id: true,
  transferOrderId: true,
  shopifyVariantId: true,
  quantity: true,
  pickedQty: true,
  shippedQty: true,
  receivedQty: true,
  pendingReceiveQty: true,
  rejectedQty: true,
  returnedQty: true,
} as const;

/** One line's units in transit and the unit cost they are valued at, if it has one. */
export interface InTransitUnits {
  units: number;
  unitCost: UnitCost | null;
}

/** Running sums of stock in transit; lines are added a page at a time. */
class InTransitSum {
  private units = 0;
  private uncostedUnits = 0;
  private readonly byCurrency: CurrencyTotals = new Map();

  add({ units, unitCost }: InTransitUnits): void {
    if (units <= 0) return;
    this.units += units;
    if (unitCost) addValue(this.byCurrency, units, unitCost);
    else this.uncostedUnits += units;
  }

  value(): InTransitValue {
    return {
      units: this.units,
      totals: listCurrencyTotals(this.byCurrency),
      uncostedUnits: this.uncostedUnits,
    };
  }
}

/** Add up units in transit at their unit costs. Lines with nothing in transit are ignored. */
export function sumInTransitValue(
  lines: Iterable<InTransitUnits>,
): InTransitValue {
  const sum = new InTransitSum();
  for (const line of lines) sum.add(line);
  return sum.value();
}

/**
 * The lines of transfers in transit that have units on the way, each with
 * the cost it is valued at. Costs are read only for those lines.
 */
async function valueLines<Line extends ValueLine>(
  db: TenantDb,
  lines: readonly Line[],
): Promise<Array<InTransitUnits & { line: Line }>> {
  const moving = lines.flatMap((line) => {
    const units = transferInTransitQuantity("IN_TRANSIT", line);
    return units > 0 ? [{ line, units }] : [];
  });
  const costs = await readUnitCosts(
    db,
    moving.map(({ line }) => line.shopifyVariantId),
  );
  return moving.map(({ line, units }) => ({
    line,
    units,
    unitCost: costs.get(line.shopifyVariantId) ?? null,
  }));
}

/**
 * What a transfer's stock in transit is worth. Null unless the transfer is
 * in transit and ProPo moves its stock.
 */
export async function getTransferInTransitValue(
  db: TenantDb,
  transfer: ValuedTransfer,
): Promise<InTransitValue | null> {
  if (!isValued(transfer)) return null;
  const lines = (await db.transferLineItem.findMany({
    where: { transferOrderId: transfer.id },
    select: VALUE_LINE_SELECT,
  })) as ValueLine[];
  return sumInTransitValue(await valueLines(db, lines));
}

export interface TransferLineValue {
  /** Units of the line in transit. */
  units: number;
  /** Null when the item has no unit cost in Shopify. */
  unitCost: UnitCost | null;
  /** The units at that cost: a plain decimal, exact, not rounded to the currency. */
  value: string | null;
}

/**
 * The units in transit of each of these lines that has any, with their unit
 * cost and value, by line ID, for the transfer report. Empty unless the
 * transfer is in transit and ProPo moves its stock.
 */
export async function listTransferLineValues(
  db: TenantDb,
  transfer: ValuedTransfer,
  lines: readonly ValueLine[],
): Promise<Map<string, TransferLineValue>> {
  const values = new Map<string, TransferLineValue>();
  if (!isValued(transfer)) return values;
  for (const { line, units, unitCost } of await valueLines(db, lines)) {
    values.set(line.id, {
      units,
      unitCost,
      value: unitCost ? valueOf(units, unitCost).toFixed() : null,
    });
  }
  return values;
}

/**
 * What every transfer in transit holds together, for the list of transfers.
 * Null when nothing is in transit; `TOO_MANY_LINES` when the transfers in
 * transit have more lines than `lineLimit`.
 */
export async function getShopInTransitValue(
  db: TenantDb,
  { lineLimit = IN_TRANSIT_LINE_LIMIT }: { lineLimit?: number } = {},
): Promise<ShopInTransitValue | TooManyInTransit | null> {
  const where = {
    transferOrder: { status: "IN_TRANSIT", shopifyTransferId: null },
  } as const;
  const lineCount = (await db.transferLineItem.count({ where })) as number;
  if (lineCount === 0) return null;
  if (lineCount > lineLimit) return "TOO_MANY_LINES";

  const sum = new InTransitSum();
  const transfers = new Set<string>();
  let after: string | undefined;
  for (;;) {
    const page = (await db.transferLineItem.findMany({
      where: after === undefined ? where : { ...where, id: { gt: after } },
      select: VALUE_LINE_SELECT,
      orderBy: { id: "asc" },
      take: PAGE,
    })) as Array<ValueLine & { transferOrderId: string }>;
    for (const valued of await valueLines(db, page)) {
      sum.add(valued);
      transfers.add(valued.line.transferOrderId);
    }
    if (page.length < PAGE) break;
    after = page[page.length - 1].id;
  }
  if (transfers.size === 0) return null;
  return { ...sum.value(), transferCount: transfers.size };
}
