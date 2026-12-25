/**
 * Sending average costs to Shopify's cost per item (Q-005: off by default).
 *
 * Only acted on where FEATURE_COST_SYNC is on and the shop switched it on.
 * A send overwrites the cost in Shopify and cannot be taken back. A variant
 * whose average changed is marked pending; a send that works clears the mark,
 * one that fails keeps it and stores the reason, so the page can offer to try
 * again. Sends never fail the receipt that caused them.
 */
import type { Prisma } from "@prisma/client";
import { currencyFractionDigits } from "../../lib/analytics/money";
import { featureFlags } from "../../lib/feature-flags.server";
import {
  COST_NOT_CONFIRMED,
  costRefusedMessage,
  costSendFailedMessage,
} from "../../lib/merchant-messages";
import { roundTo } from "../../lib/purchasing/decimal";
import { getCostSyncSetting } from "../../lib/replenishment/settings.server";
import { readShopReportingProfile } from "../../tenant/bootstrap.server";
import type { TenantDb } from "../../tenant/tenant-db.server";
import { shopifyGraphQL, type AdminGraphQLClient } from "../shopify-gql.server";
import { resolveVariants } from "./variants.server";

/** Variants sent per call: one Shopify request each. */
export const COST_SYNC_BATCH = 50;
const DEFAULT_DEADLINE_MS = 10_000;

const INVENTORY_ITEM_COST_UPDATE = `#graphql
  mutation StockyInventoryItemCostUpdate($id: ID!, $input: InventoryItemInput!) {
    inventoryItemUpdate(id: $id, input: $input) {
      inventoryItem {
        id
      }
      userErrors {
        field
        message
      }
    }
  }
`;

type UpdateResult = {
  inventoryItemUpdate: {
    inventoryItem: { id: string } | null;
    userErrors: Array<{ field: string[] | null; message: string }>;
  } | null;
};

export type CostSyncState = {
  /** FEATURE_COST_SYNC is on in this environment. */
  available: boolean;
  /** The shop switched sending on. */
  enabled: boolean;
};

export type CostSyncOutcome = { sent: number; failed: number; left: number };

export async function readCostSyncState(db: TenantDb): Promise<CostSyncState> {
  const available = featureFlags.costSync();
  return { available, enabled: available && (await getCostSyncSetting(db)) };
}

type PendingRow = {
  id: string;
  variantGid: string;
  averageCost: Prisma.Decimal | null;
  currencyCode: string | null;
  shopifyCost: Prisma.Decimal | null;
};

const clip = (message: string) => message.slice(0, 1000);

/**
 * Send pending averages to Shopify, at most `limit` and within the deadline.
 * Limited to `variantGids` when given (the variants a receipt just moved).
 * Does nothing unless sending is available and switched on for the shop.
 */
export async function pushAverageCosts(
  db: TenantDb,
  admin: AdminGraphQLClient,
  options: { variantGids?: string[]; limit?: number; deadlineMs?: number } = {},
): Promise<CostSyncOutcome> {
  const none = { sent: 0, failed: 0, left: 0 };
  if (!(await readCostSyncState(db)).enabled) return none;
  const { currencyCode } = await readShopReportingProfile(db.authority);
  if (!currencyCode) return none;
  // Whole yen; the sent cost is stored with two decimals, so never more.
  const digits = Math.min(2, currencyFractionDigits(currencyCode));

  const where = {
    shopifyCostPending: true,
    ...(options.variantGids ? { variantGid: { in: options.variantGids } } : {}),
  };
  const rows: PendingRow[] = await db.variantAverageCost.findMany({
    where,
    orderBy: [{ updatedAt: "asc" }, { id: "asc" }],
    take: options.limit ?? COST_SYNC_BATCH,
    select: {
      id: true,
      variantGid: true,
      averageCost: true,
      currencyCode: true,
      shopifyCost: true,
    },
  });
  const items = await resolveVariants(
    db,
    rows.map((row) => row.variantGid),
  );
  const stopAt = Date.now() + (options.deadlineMs ?? DEFAULT_DEADLINE_MS);

  let sent = 0;
  let failed = 0;
  for (const row of rows) {
    if (Date.now() >= stopAt) break;
    const settle = (data: Prisma.VariantAverageCostUpdateManyMutationInput) =>
      db.variantAverageCost.updateMany({
        // Only while the average is the one that was read, so a receipt
        // landing meanwhile keeps its pending mark.
        where: { id: row.id, averageCost: row.averageCost },
        data,
      });
    if (row.averageCost === null || row.currencyCode !== currencyCode) {
      await settle({
        shopifyCostError: "The average is not in the shop's currency, so it was not sent.",
      });
      failed += 1;
      continue;
    }
    const cost = roundTo(row.averageCost, digits);
    if (row.shopifyCost?.equals(cost)) {
      await settle({ shopifyCostPending: false, shopifyCostError: null });
      continue;
    }
    const itemGid = items.get(row.variantGid)?.inventoryItemGid;
    if (!itemGid) {
      await settle({
        shopifyCostError: "This variant is no longer in your catalog, so its cost was not sent.",
      });
      failed += 1;
      continue;
    }
    let error: string | null;
    try {
      const result = await shopifyGraphQL<UpdateResult>(admin, INVENTORY_ITEM_COST_UPDATE, {
        id: itemGid,
        input: { cost: cost.toFixed(digits) },
      });
      const payload = result.data?.inventoryItemUpdate;
      error = payload?.userErrors.length
        ? costRefusedMessage(payload.userErrors.map((e) => e.message))
        : payload?.inventoryItem
          ? null
          : COST_NOT_CONFIRMED;
    } catch (thrown) {
      const reason = thrown instanceof Error ? thrown.message : String(thrown);
      console.warn("[average-cost] the cost send did not finish", { itemGid, reason });
      error = costSendFailedMessage(reason);
    }
    if (error) {
      await settle({ shopifyCostError: clip(error) });
      failed += 1;
    } else {
      const sentAt = new Date();
      const recorded = await settle({
        shopifyCostPending: false,
        shopifyCost: cost,
        shopifyCostSentAt: sentAt,
        shopifyCostError: null,
      });
      if (recorded.count === 0) {
        // A receipt moved the average while this older figure was on its way
        // (and its own send may already have gone): Shopify now holds what
        // was sent here, so the current average waits to be sent again.
        await db.variantAverageCost.updateMany({
          where: { id: row.id },
          data: { shopifyCostPending: true, shopifyCost: cost, shopifyCostSentAt: sentAt },
        });
      }
      sent += 1;
    }
  }
  const left: number = await db.variantAverageCost.count({ where: { shopifyCostPending: true } });
  return { sent, failed, left };
}

/** Variants whose average has not reached Shopify, and how many of them failed. */
export async function costSyncBacklog(
  db: TenantDb,
): Promise<{ pending: number; failing: number }> {
  const [pending, failing]: [number, number] = await Promise.all([
    db.variantAverageCost.count({ where: { shopifyCostPending: true } }),
    db.variantAverageCost.count({
      where: { shopifyCostPending: true, shopifyCostError: { not: null } },
    }),
  ]);
  return { pending, failing };
}
