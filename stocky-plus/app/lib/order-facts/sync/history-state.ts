/**
 * How far back a shop's order history goes, and how far the history import
 * (`history.ts`) has come. Kept in the shop's `order_facts_history` sync
 * cursor; one from before the shop's last install is ignored.
 */
import { getControlPlanePrisma } from "../../../sync/control-plane-db.server";
import { lastInstalledAt } from "../../../sync/last-installed";
import { isLocalDate, type LocalDate } from "../../analytics/shop-calendar";
import {
  ORDER_FACTS_CURSOR_HISTORY,
  ORDER_FACTS_SYNC_DOMAIN,
  ORDER_FACTS_SYNC_JOB_TYPE,
} from "./constants";
import { persistOrderFactsCursor } from "./control-plane";

/**
 * - `filling`: older days are still being read.
 * - `complete`: the history goes back to `target`.
 * - `limited`: Shopify gives the app recent orders only (the shop has not
 *   granted `read_all_orders`), so nothing older can be read.
 */
export type OrderHistoryProgress = "filling" | "complete" | "limited";

export type OrderHistoryState = {
  /** The install the state belongs to. */
  installedAt: string;
  /** Zone the days are in, fixed so that a zone change leaves no gap. */
  timeZone: string;
  progress: OrderHistoryProgress;
  /** Every day from this one on has been read completely. */
  from: LocalDate;
  /** The day the import works back to. */
  target: LocalDate;
  /** Listing position inside the day before `from`. */
  after: string | null;
  /** Passes that could not finish the page at `after`. */
  tries: number;
};

/** The SyncCursor column holds at most this many characters. */
const STATE_MAX_LENGTH = 512;

const PROGRESS: readonly string[] = ["filling", "complete", "limited"];

function parseState(value: string): OrderHistoryState | null {
  try {
    const parsed = JSON.parse(value) as Partial<OrderHistoryState>;
    return typeof parsed.installedAt === "string" &&
      typeof parsed.timeZone === "string" &&
      PROGRESS.includes(parsed.progress ?? "") &&
      isLocalDate(parsed.from) &&
      isLocalDate(parsed.target) &&
      (parsed.after === null || typeof parsed.after === "string") &&
      Number.isSafeInteger(parsed.tries)
      ? (parsed as OrderHistoryState)
      : null;
  } catch {
    return null;
  }
}

export type StoredOrderHistory = {
  /** The shop's last install. */
  installedAt: Date;
  /** The history state since that install, if any. */
  state: OrderHistoryState | null;
  savedAt: Date | null;
};

export async function readOrderHistoryState(
  shopId: string,
): Promise<StoredOrderHistory> {
  const prisma = getControlPlanePrisma();
  const [shop, cursor] = await Promise.all([
    prisma.shop.findUniqueOrThrow({
      where: { id: shopId },
      select: { createdAt: true, reinstalledAt: true },
    }),
    prisma.syncCursor.findUnique({
      where: {
        shopId_syncDomain: { shopId, syncDomain: ORDER_FACTS_CURSOR_HISTORY },
      },
      select: { cursorValue: true, updatedAt: true },
    }),
  ]);
  const installedAt = lastInstalledAt(shop);
  const state = cursor?.cursorValue ? parseState(cursor.cursorValue) : null;
  return {
    installedAt,
    state: state?.installedAt === installedAt.toISOString() ? state : null,
    savedAt: cursor?.updatedAt ?? null,
  };
}

/**
 * When the first import that succeeded since the install began. Its export
 * goes back from there (`import.ts`), however long its job had waited.
 */
export async function readFirstImportAt(
  shopId: string,
  installedAt: Date,
): Promise<Date> {
  const run = await getControlPlanePrisma().syncRun.findFirst({
    where: {
      shopId,
      syncDomain: ORDER_FACTS_SYNC_DOMAIN,
      source: ORDER_FACTS_SYNC_JOB_TYPE,
      status: "SUCCEEDED",
      createdAt: { gte: installedAt },
    },
    orderBy: { createdAt: "asc" },
    select: { createdAt: true },
  });
  return run?.createdAt ?? installedAt;
}

export async function saveOrderHistoryState(
  shopId: string,
  state: OrderHistoryState,
): Promise<void> {
  const value = JSON.stringify(state);
  await persistOrderFactsCursor({
    shopId,
    domain: ORDER_FACTS_CURSOR_HISTORY,
    // Without its position a day is read again from its first page.
    cursorValue:
      value.length <= STATE_MAX_LENGTH
        ? value
        : JSON.stringify({ ...state, after: null }),
  });
}
