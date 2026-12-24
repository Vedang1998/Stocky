/**
 * Writes and prunes a shop's daily stock history.
 *
 * A snapshot is the stock of every tracked variant at every location, as the
 * app's Shopify facts held it when the day was captured, with the variant's
 * cost and price of that moment. Shopify does not serve past inventory
 * levels, so a day that is not captured cannot be filled in later.
 *
 * A day is stored as a full copy or, on most days, as the rows that differ
 * from the day before (`docs/reports/DAILY_STOCK_SNAPSHOTS.md`). It is
 * written in parts, a range of variants at a time, each part in its own
 * transaction, so a large catalog does not depend on one long transaction
 * and a capture that was cut off goes on where it stopped.
 */
import { Prisma } from "@prisma/client";
import type { TenantDb } from "../../tenant/tenant-db.server";
import { addLocalDays, type LocalDate } from "../analytics/shop-calendar";
import {
  latestLevelsSql,
  variantRangeSql,
  type TenantTransaction,
} from "./read.server";
import {
  FULL_COPY_EVERY_DAYS,
  oldestRetainedDate,
  type SnapshotDay,
} from "./snapshot-day";

/**
 * One part, or the removal of one day: seconds on a large catalog. A part
 * that runs into this is rolled back and stored by the next run.
 */
const TRANSACTION_OPTIONS = { timeout: 120_000, maxWait: 10_000 } as const;

/**
 * Variants whose levels one part reads and stores: about 37,500 rows at 15
 * locations, a few seconds of work on a full copy and less on other days.
 */
export const CAPTURE_PART_VARIANTS = 2_500;

/** Days removed by one retention run; the rest go on the next day's run. */
const PRUNE_DAYS_PER_RUN = 120;

/**
 * Names the lock a shop's day is started under: the shop id follows. Days of
 * one shop start one after the other, so each start sees every day started
 * before it, and the days a day's parts compare with are settled before its
 * first part is stored.
 */
export const DAY_START_LOCK = "propo:stock-history-day-start:";

export type CaptureResult =
  | { captured: true; levelCount: number }
  /** The day, or a later one, already has a snapshot; nothing was written. */
  | { captured: false };

export type CaptureInput = {
  day: SnapshotDay;
  timeZone: string;
  capturedAt: Date;
  /** Variants per part; a small number makes a small catalog take several. */
  partVariants?: number;
};

export type CapturePartResult =
  /** A part was stored and the day has more to store. */
  | { status: "more" }
  /** The day's last part was stored: the day is in the history now. */
  | { status: "captured"; levelCount: number }
  /** The day, or a later one, is in the history already. */
  | { status: "nothing_to_store" };

/** Whether the day is in the history: captured, and captured to the end. */
export async function hasStockSnapshot(
  db: TenantDb,
  localDate: LocalDate,
): Promise<boolean> {
  const snapshot: { id: string } | null =
    await db.dailyStockSnapshot.findFirst({
      where: { localDate, partial: false },
      select: { id: true },
    });
  return snapshot !== null;
}

type DayHeader = {
  after: string | null;
  partial: boolean;
  baseLocalDate: string | null;
};

/** The day's header, locked until the transaction ends, so parts never overlap. */
async function lockDay(
  tx: TenantTransaction,
  localDate: LocalDate,
): Promise<DayHeader | null> {
  const [header] = await tx.$queryRaw<DayHeader>`
    SELECT "resumeAfterVariantGid" AS "after", "partial", "baseLocalDate"
    FROM "DailyStockSnapshot"
    WHERE "shopId" = ${tx.authority.shopId} AND "localDate" = ${localDate}
    FOR UPDATE
  `;
  return header ?? null;
}

/**
 * Starts the day: its header says whether its rows will be a full copy or
 * changes, and to which full copy. Nothing is started when a later day is
 * captured or under way: a day older than the newest one is never added,
 * because the days after it are stored as changes to what came before them.
 */
async function startDay(
  tx: TenantTransaction,
  input: CaptureInput,
): Promise<void> {
  const { localDate } = input.day;
  await tx.$queryRaw`
    SELECT 1 AS "locked"
    FROM pg_advisory_xact_lock(
      hashtextextended(${DAY_START_LOCK + tx.authority.shopId}, 0)
    )
  `;
  const newer: { id: string } | null = await tx.dailyStockSnapshot.findFirst({
    where: { localDate: { gte: localDate } },
    select: { id: true },
  });
  if (newer) return;

  // A day whose capture window closed before its last part was stored is
  // lost; what was stored of it is removed.
  await tx.dailyStockSnapshot.deleteMany({
    where: { localDate: { lt: localDate }, partial: true },
  });

  const previous: {
    localDate: string;
    baseLocalDate: string | null;
  } | null = await tx.dailyStockSnapshot.findFirst({
    where: { localDate: { lt: localDate }, partial: false },
    select: { localDate: true, baseLocalDate: true },
    orderBy: { localDate: "desc" },
  });
  const fullCopyDate = previous
    ? (previous.baseLocalDate ?? previous.localDate)
    : null;
  const baseLocalDate =
    fullCopyDate && (await changesStillPay(tx, fullCopyDate, localDate))
      ? fullCopyDate
      : null;

  await tx.$queryRaw`
    INSERT INTO "DailyStockSnapshot" (
      "id", "shopId", "localDate", "timeZone", "dayEndedAt", "capturedAt",
      "baseLocalDate", "partial"
    )
    VALUES (
      gen_random_uuid()::text, ${tx.authority.shopId}, ${localDate},
      ${input.timeZone},
      ${input.day.dayEndedAt.toISOString()}::timestamptz AT TIME ZONE 'UTC',
      ${input.capturedAt.toISOString()}::timestamptz AT TIME ZONE 'UTC',
      ${baseLocalDate}, true
    )
  `;
}

/**
 * Whether one more day of changes on `fullCopyDate` is still the cheaper way
 * to store and to read: the full copy is not older than the period after
 * which a new one is made, and the changes stored on it so far are fewer
 * rows than the full copy itself. A shop whose every level changes every day
 * therefore gets a full copy every other day, and a day of its history never
 * needs more than about three days' rows to read.
 */
async function changesStillPay(
  tx: TenantDb,
  fullCopyDate: LocalDate,
  localDate: LocalDate,
): Promise<boolean> {
  if (addLocalDays(fullCopyDate, FULL_COPY_EVERY_DAYS) <= localDate) {
    return false;
  }
  const [fullCopy, changes]: [
    { rowCount: number } | null,
    { _sum: { rowCount: number | null } },
  ] = await Promise.all([
    tx.dailyStockSnapshot.findFirst({
      where: { localDate: fullCopyDate },
      select: { rowCount: true },
    }),
    tx.dailyStockSnapshot.aggregate({
      where: { baseLocalDate: fullCopyDate, partial: false },
      _sum: { rowCount: true },
    }),
  ]);
  return fullCopy !== null && (changes._sum.rowCount ?? 0) < fullCopy.rowCount;
}

/**
 * Stores the next part of the day: the levels of the next variants after the
 * ones already stored, starting the day if nobody has. One transaction: the
 * header row is locked first, so two runs never store the same part, and the
 * place to go on from moves together with the rows.
 *
 * Listed are the rows the stock on hand report lists: live, active levels of
 * tracked items whose variant, product and location still exist. Should the
 * facts ever hold two live items for one variant, one of them is taken, the
 * same one every time, rather than failing the whole day.
 *
 * On a day of changes a row is stored when the level is new or differs from
 * the stock on the day before, and a row with `listed` false when a level of
 * the day before is no longer listed.
 */
export async function captureStockSnapshotPart(
  db: TenantDb,
  input: CaptureInput,
): Promise<CapturePartResult> {
  const shopId = db.authority.shopId;
  const { localDate } = input.day;
  const capturedAt = input.capturedAt.toISOString();
  const partVariants = input.partVariants ?? CAPTURE_PART_VARIANTS;

  return db.$transaction(async (tenantTx) => {
    const tx = tenantTx as TenantTransaction;
    let header = await lockDay(tx, localDate);
    if (!header) {
      await startDay(tx, input);
      header = await lockDay(tx, localDate);
    }
    if (!header?.partial) return { status: "nothing_to_store" };

    // The days whose rows, the newest first, give the stock on the day before.
    const chain: Array<{ localDate: string }> =
      header.baseLocalDate === null
        ? []
        : await tx.dailyStockSnapshot.findMany({
            where: {
              localDate: { gte: header.baseLocalDate, lt: localDate },
              partial: false,
            },
            select: { localDate: true },
          });
    const chainDays = chain.map((day) => day.localDate);

    const after = header.after ?? "";
    const [boundary] = await tx.$queryRaw<{ upTo: string }>`
      SELECT "shopifyGid" AS "upTo"
      FROM "ShopifyVariantFact"
      WHERE "shopId" = ${shopId} AND "shopifyGid" > ${after}
      ORDER BY "shopifyGid"
      OFFSET ${partVariants - 1}
      LIMIT 1
    `;
    // Fewer variants are left than a part holds: this part takes the rest,
    // and with it any earlier level whose variant the facts no longer have.
    const upTo = boundary?.upTo ?? null;
    const sourceVariants = variantRangeSql(
      Prisma.sql`item."shopifyVariantGid"`,
      after,
      upTo,
    );
    const previousVariants = variantRangeSql(
      Prisma.sql`"variantGid"`,
      after,
      upTo,
    );

    const [stored] = await tx.$queryRaw<{
      levelCount: number;
      partial: boolean;
    }>`
      WITH source AS MATERIALIZED (
        SELECT DISTINCT ON (item."shopifyVariantGid", lvl."locationGid")
          item."shopifyVariantGid" AS "variantGid",
          lvl."locationGid",
          lvl."availableQuantity",
          lvl."onHandQuantity",
          CASE WHEN item."unitCostCurrencyCode" IS NOT NULL
            THEN item."unitCostAmount" END AS "unitCostAmount",
          CASE WHEN item."unitCostAmount" IS NOT NULL
            THEN item."unitCostCurrencyCode" END AS "unitCostCurrencyCode",
          variant."priceAmount",
          variant."currencyCode" AS "priceCurrencyCode"
        FROM "ShopifyInventoryItemFact" item
        JOIN "ShopifyInventoryLevelFact" lvl
          ON lvl."shopId" = item."shopId"
         AND lvl."inventoryItemGid" = item."shopifyGid"
        JOIN "ShopifyLocationFact" loc
          ON loc."shopId" = lvl."shopId"
         AND loc."shopifyGid" = lvl."locationGid"
        JOIN "ShopifyVariantFact" variant
          ON variant."shopId" = item."shopId"
         AND variant."shopifyGid" = item."shopifyVariantGid"
        JOIN "ShopifyProductFact" product
          ON product."shopId" = variant."shopId"
         AND product."shopifyGid" = variant."shopifyProductGid"
        WHERE item."shopId" = ${shopId}
          AND ${sourceVariants}
          AND lvl."existenceState" = 'LIVE'
          AND lvl."isActive"
          AND loc."existenceState" = 'LIVE'
          AND item."existenceState" = 'LIVE'
          AND item."tracked"
          AND variant."existenceState" = 'LIVE'
          AND product."existenceState" = 'LIVE'
        ORDER BY item."shopifyVariantGid", lvl."locationGid", item."shopifyGid"
      ),
      previous AS MATERIALIZED (
        ${latestLevelsSql(shopId, chainDays, previousVariants)}
      ),
      changed AS (
        -- A full join, so that the two sides are matched in one pass however
        -- the planner counts them.
        SELECT
          COALESCE(source."variantGid", previous."variantGid") AS "variantGid",
          COALESCE(source."locationGid", previous."locationGid") AS "locationGid",
          source."variantGid" IS NOT NULL AS "listed",
          CASE WHEN source."variantGid" IS NOT NULL
            THEN source."availableQuantity"
            ELSE previous."availableQuantity" END AS "availableQuantity",
          CASE WHEN source."variantGid" IS NOT NULL
            THEN source."onHandQuantity"
            ELSE previous."onHandQuantity" END AS "onHandQuantity",
          CASE WHEN source."variantGid" IS NOT NULL
            THEN source."unitCostAmount"
            ELSE previous."unitCostAmount" END AS "unitCostAmount",
          CASE WHEN source."variantGid" IS NOT NULL
            THEN source."unitCostCurrencyCode"
            ELSE previous."unitCostCurrencyCode" END AS "unitCostCurrencyCode",
          CASE WHEN source."variantGid" IS NOT NULL
            THEN source."priceAmount"
            ELSE previous."priceAmount" END AS "priceAmount",
          CASE WHEN source."variantGid" IS NOT NULL
            THEN source."priceCurrencyCode"
            ELSE previous."priceCurrencyCode" END AS "priceCurrencyCode"
        FROM source
        FULL JOIN previous
          ON previous."variantGid" = source."variantGid"
         AND previous."locationGid" = source."locationGid"
        WHERE CASE
          -- No longer listed: say so once.
          WHEN source."variantGid" IS NULL THEN previous."listed"
          -- New, or listed again.
          WHEN previous."variantGid" IS NULL OR NOT previous."listed" THEN true
          ELSE (
            source."availableQuantity", source."onHandQuantity",
            source."unitCostAmount", source."unitCostCurrencyCode",
            source."priceAmount", source."priceCurrencyCode"
          ) IS DISTINCT FROM (
            previous."availableQuantity", previous."onHandQuantity",
            previous."unitCostAmount", previous."unitCostCurrencyCode",
            previous."priceAmount", previous."priceCurrencyCode"
          )
        END
      ),
      stored AS (
        INSERT INTO "DailyStockLevel" (
          "id", "shopId", "localDate", "variantGid", "locationGid",
          "availableQuantity", "onHandQuantity",
          "unitCostAmount", "unitCostCurrencyCode",
          "priceAmount", "priceCurrencyCode", "listed"
        )
        SELECT
          gen_random_uuid()::text, ${shopId}, ${localDate},
          changed."variantGid", changed."locationGid",
          changed."availableQuantity", changed."onHandQuantity",
          changed."unitCostAmount", changed."unitCostCurrencyCode",
          changed."priceAmount", changed."priceCurrencyCode", changed."listed"
        FROM changed
        RETURNING 1
      ),
      part AS (
        SELECT
          count(*)::int AS "levels",
          sum("onHandQuantity")::bigint AS "onHand",
          (count(*) - count("onHandQuantity"))::int AS "unreported",
          (SELECT count(*) FROM stored)::int AS "rows"
        FROM source
      )
      UPDATE "DailyStockSnapshot" AS snapshot
      SET "levelCount" = snapshot."levelCount" + part."levels",
          "rowCount" = snapshot."rowCount" + part."rows",
          "onHandTotal" = CASE
            WHEN snapshot."onHandTotal" IS NULL AND part."onHand" IS NULL
              THEN NULL
            ELSE COALESCE(snapshot."onHandTotal", 0) + COALESCE(part."onHand", 0)
          END,
          "unreportedLevelCount" =
            snapshot."unreportedLevelCount" + part."unreported",
          "resumeAfterVariantGid" = ${upTo},
          "partial" = ${upTo !== null},
          "capturedAt" = ${capturedAt}::timestamptz AT TIME ZONE 'UTC'
      FROM part
      WHERE snapshot."shopId" = ${shopId}
        AND snapshot."localDate" = ${localDate}
      RETURNING snapshot."levelCount", snapshot."partial"
    `;
    return stored.partial
      ? { status: "more" }
      : { status: "captured", levelCount: stored.levelCount };
  }, TRANSACTION_OPTIONS);
}

/**
 * Captures one day, part by part, until its last part is stored. A day that
 * is in the history already is left as it is, and a day that another run
 * started is carried on from where that run stopped, so a repeated, a
 * concurrent and a restarted run are all harmless. Until the last part is
 * stored the day is not history: nothing reads it.
 *
 * The parts are read one after the other, so the levels of a day are those
 * of the moments its parts were stored, not of one instant.
 */
export async function captureStockSnapshot(
  db: TenantDb,
  input: CaptureInput,
): Promise<CaptureResult> {
  for (;;) {
    const part = await captureStockSnapshotPart(db, input);
    if (part.status === "captured") {
      return { captured: true, levelCount: part.levelCount };
    }
    if (part.status === "nothing_to_store") return { captured: false };
  }
}

/**
 * Deletes the days that fall out of the retention period once `newest` has
 * been captured; their levels go with them. A day of changes cannot be read
 * without the full copy it is based on and the days in between, so a full
 * copy and its days stay until the last of them has left the period, and go
 * newest first, each in its own transaction: whatever is still there can be
 * read at any moment. Returns the number of days removed.
 */
export async function pruneStockSnapshots(
  db: TenantDb,
  newest: LocalDate,
): Promise<number> {
  const oldestKept: {
    localDate: string;
    baseLocalDate: string | null;
  } | null = await db.dailyStockSnapshot.findFirst({
    where: { localDate: { gte: oldestRetainedDate(newest) }, partial: false },
    select: { localDate: true, baseLocalDate: true },
    orderBy: { localDate: "asc" },
  });
  if (!oldestKept) return 0;
  const keepFrom = oldestKept.baseLocalDate ?? oldestKept.localDate;

  let removed = 0;
  while (removed < PRUNE_DAYS_PER_RUN) {
    const { count }: { count: number } = await db.$transaction(async (tx) => {
      const last: { localDate: string } | null =
        await tx.dailyStockSnapshot.findFirst({
          where: { localDate: { lt: keepFrom } },
          select: { localDate: true },
          orderBy: { localDate: "desc" },
        });
      if (!last) return { count: 0 };
      return tx.dailyStockSnapshot.deleteMany({
        where: { localDate: last.localDate },
      });
    }, TRANSACTION_OPTIONS);
    if (count === 0) break;
    removed += count;
  }
  return removed;
}
