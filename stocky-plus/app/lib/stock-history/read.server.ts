/**
 * How the stored daily stock history is put back together
 * (`docs/reports/DAILY_STOCK_SNAPSHOTS.md`).
 *
 * A day is stored as a full copy or as the rows that changed since the day
 * before. The stock on a day is therefore the newest row of each variant and
 * location among the days from its full copy up to the day itself, leaving
 * out the rows that say the level is no longer listed. Everything that reads
 * levels goes through here, so that rule is written once.
 */
import { Prisma } from "@prisma/client";
import type { TenantDb } from "../../tenant/tenant-db.server";
import type { LocalDate } from "../analytics/shop-calendar";

/** TenantDb exposes tagged `$queryRaw` only inside an open transaction. */
export type TenantTransaction = TenantDb & {
  $queryRaw: <Row>(
    strings: TemplateStringsArray,
    ...values: unknown[]
  ) => Promise<Row[]>;
};

/** A day in the history, with what is needed to read the days after it. */
export type HistoryDay = {
  localDate: LocalDate;
  /** Its rows are every listed level; otherwise only the changed ones. */
  fullCopy: boolean;
  /** Level rows stored for the day. */
  rowCount: number;
};

/** About this many level rows are read for one page, over all its days. */
const PAGE_ROWS = 30_000;

/** One page of a large catalog is a fraction of a second; this is the ceiling. */
const READ_OPTIONS = { timeout: 60_000, maxWait: 10_000 } as const;

/**
 * The days whose rows give the stock on every captured day from `start` to
 * `end`, oldest first: those days, and before the first of them the days
 * back to the full copy it builds on. Empty when no day in the range was
 * captured. A day that is still being written is not history and is left out.
 */
export async function loadHistoryDays(
  db: TenantDb,
  start: LocalDate,
  end: LocalDate,
): Promise<HistoryDay[]> {
  const first: { localDate: string; baseLocalDate: string | null } | null =
    await db.dailyStockSnapshot.findFirst({
      where: { localDate: { gte: start, lte: end }, partial: false },
      select: { localDate: true, baseLocalDate: true },
      orderBy: { localDate: "asc" },
    });
  if (!first) return [];
  const days: Array<{
    localDate: string;
    baseLocalDate: string | null;
    rowCount: number;
  }> = await db.dailyStockSnapshot.findMany({
    where: {
      localDate: { gte: first.baseLocalDate ?? first.localDate, lte: end },
      partial: false,
    },
    select: { localDate: true, baseLocalDate: true, rowCount: true },
    orderBy: { localDate: "asc" },
  });
  return days.map((day) => ({
    localDate: day.localDate,
    fullCopy: day.baseLocalDate === null,
    rowCount: day.rowCount,
  }));
}

/**
 * The newest row of each variant and location among `days`, for the variants
 * `variants` selects: the stock on the last of the days when the days are one
 * full copy and the days of changes after it. Rows with `listed` false are
 * included; they say the level was no longer listed.
 */
export function latestLevelsSql(
  shopId: string,
  days: readonly LocalDate[],
  variants: Prisma.Sql,
): Prisma.Sql {
  return Prisma.sql`
    SELECT DISTINCT ON ("variantGid", "locationGid")
      "variantGid", "locationGid", "listed",
      "availableQuantity", "onHandQuantity",
      "unitCostAmount", "unitCostCurrencyCode",
      "priceAmount", "priceCurrencyCode"
    FROM "DailyStockLevel"
    WHERE "shopId" = ${shopId}
      AND "localDate" = ANY(${days}::text[])
      AND ${variants}
    ORDER BY "variantGid", "locationGid", "localDate" DESC
  `;
}

/** The variants after `after`, up to and including `upTo` when there is one. */
export function variantRangeSql(
  column: Prisma.Sql,
  after: string,
  upTo: string | null,
): Prisma.Sql {
  return upTo === null
    ? Prisma.sql`${column} > ${after}`
    : Prisma.sql`${column} > ${after} AND ${column} <= ${upTo}`;
}

/**
 * Calls `read` once per page of the history's variants, in the database's
 * order of variant ids, each page in its own transaction: a large catalog
 * never arrives in one result. `read` gets the condition that selects the
 * page's variants, and reads their rows on every one of `days`.
 *
 * A page is cut by counting rows on the day that has the most of them, and
 * that day gets its share of `pageRows`: a range with several full copies has
 * several times the rows per variant, so its pages hold fewer variants.
 */
export async function forEachVariantPage(
  db: TenantDb,
  days: readonly HistoryDay[],
  read: (tx: TenantTransaction, variants: Prisma.Sql) => Promise<void>,
  pageRows: number = PAGE_ROWS,
): Promise<void> {
  if (days.length === 0) return;
  const shopId = db.authority.shopId;
  const largest = days.reduce((most, day) =>
    day.rowCount > most.rowCount ? day : most,
  );
  const allRows = days.reduce((sum, day) => sum + day.rowCount, 0);
  const cutAfter =
    allRows === 0
      ? pageRows
      : Math.max(1, Math.floor((pageRows * largest.rowCount) / allRows));
  let after = "";
  for (;;) {
    const upTo = await db.$transaction(async (tenantTx) => {
      const tx = tenantTx as TenantTransaction;
      const [boundary] = await tx.$queryRaw<{ upTo: string }>`
        SELECT "variantGid" AS "upTo"
        FROM "DailyStockLevel"
        WHERE "shopId" = ${shopId}
          AND "localDate" = ${largest.localDate}
          AND "variantGid" > ${after}
        ORDER BY "variantGid"
        OFFSET ${cutAfter - 1}
        LIMIT 1
      `;
      const pageEnd = boundary?.upTo ?? null;
      await read(tx, variantRangeSql(Prisma.sql`"variantGid"`, after, pageEnd));
      return pageEnd;
    }, READ_OPTIONS);
    if (upTo === null) return;
    after = upTo;
  }
}

/** Calls `read` once, in one transaction, for exactly the variants given. */
export async function forVariants(
  db: TenantDb,
  variantGids: readonly string[],
  read: (tx: TenantTransaction, variants: Prisma.Sql) => Promise<void>,
): Promise<void> {
  await db.$transaction(
    (tx) =>
      read(
        tx as TenantTransaction,
        Prisma.sql`"variantGid" = ANY(${variantGids}::text[])`,
      ),
    READ_OPTIONS,
  );
}
