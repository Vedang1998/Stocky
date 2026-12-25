/**
 * Tenant-scoped loader for dated variant unit events over a shop-local range.
 *
 * Reads only canonical PR6 order facts through `TenantDb` and hands them to
 * `deriveUnitEvents`. Two sources can produce events inside the range:
 *
 * 1. Orders processed inside the range: every eligible sale, with refunds and
 *    removals restated to the order's date (so they always land in range) and
 *    later additions dated by their agreement (kept only if inside the range).
 * 2. Orders processed before or after the range whose later edit/exchange
 *    agreements happened inside it: only their ADDED units can land in range.
 *
 * Only `LIVE` facts are read at every level. Both scans page by keyset over an
 * indexed timestamp, so a page costs the same however long the range is.
 *
 * Shop-wide grain only: Shopify exposes no stable per-line sale location (Q-014).
 */
import type { TenantDb } from "../../tenant/tenant-db.server";
import { toDecimalOrNull } from "./money";
import {
  CANCELLED_ORDERS_POLICY,
  NET_REVENUE_POLICY,
  NET_UNITS_POLICY,
  aggregateDaily,
  deriveUnitEvents,
  emptyNetUnitsDiagnostics,
  mergeNetUnitsDiagnostics,
  type NetUnitsDiagnostics,
  type SalesAgreementInput,
  type SalesLineInput,
  type SalesOrderInput,
  type SalesSaleInput,
  type UnitEvent,
  type UnitEventKind,
  type VariantDailySales,
} from "./net-units";
import { ORDER_HISTORY_WINDOW_DAYS } from "../order-facts/apply/constants";
import { readOrderHistoryState } from "../order-facts/sync/history-state";
import {
  addLocalDays,
  isWithinLocalRange,
  localDateOf,
  localRangeToUtc,
  requireShopTimeZone,
  type LocalDate,
} from "./shop-calendar";
import { sharedText } from "./shared-text";
import { readShopRows } from "./tenant-read.server";

/**
 * Step 2 of a variant-limited read: orders holding the variants, processed
 * outside the range, with an ORDER-action sale inside it. Found from the
 * variants' side, so the work grows with those variants' orders rather than
 * with every sale the shop made in the range.
 */
async function outsideOrdersHoldingVariants(
  db: TenantDb,
  holding: ReturnType<typeof ordersHoldingVariants>,
  startUtc: Date,
  endUtcExclusive: Date,
): Promise<string[]> {
  const rows: Array<{ shopifyGid: string }> = await db.shopifyOrderFact.findMany({
    where: {
      existenceState: LIVE,
      ...holding,
      OR: [
        { processedAt: null },
        { processedAt: { lt: startUtc } },
        { processedAt: { gte: endUtcExclusive } },
      ],
      agreements: {
        some: {
          sales: {
            some: {
              existenceState: LIVE,
              actionType: ORDER_ACTION,
              happenedAt: { gte: startUtc, lt: endUtcExclusive },
            },
          },
        },
      },
    },
    select: { shopifyGid: true },
  });
  return rows.map((row) => row.shopifyGid);
}

/** Orders read, and turned into unit events, at a time. */
export const SALES_HISTORY_ORDER_BATCH = 10_000;

export type SalesHistoryInput = {
  startLocalDate: LocalDate;
  /** Inclusive. */
  endLocalDate: LocalDate;
  timeZone: string | null;
  /** Shop currency (`Shop.currencyCode`); null reports units without revenue. */
  reportCurrency: string | null;
  /** Restrict events to these variants. */
  variantGids?: readonly string[];
  /**
   * With `variantGids` (required), read only orders that hold a line for
   * one of them, both those processed in range and those with later
   * additions in range, so the read grows with those variants' orders
   * instead of the whole shop's. Events are the same; order-level
   * diagnostics then describe only those orders.
   */
  onlyOrdersWithVariants?: boolean;
  /** The shop's last install, for coverage until the history import has run. */
  installedAt?: Date | null;
  /** Orders per page; defaults to `SALES_HISTORY_ORDER_BATCH`. */
  orderBatchSize?: number;
};

export type SalesHistoryCoverage = {
  /** Earliest non-test stored order, as a shop-local date. */
  earliestOrderLocalDate: LocalDate | null;
  latestOrderLocalDate: LocalDate | null;
  /**
   * First shop-local date the stored facts can speak for: the day the history
   * import has read back to, or `ORDER_HISTORY_WINDOW_DAYS` before the last
   * install until it has run. Null when no order facts are stored yet.
   */
  historyStartLocalDate: LocalDate | null;
  /**
   * True when the requested range starts before `historyStartLocalDate`, so
   * missing history must not be read as zero sales.
   */
  startsBeforeCoverage: boolean;
  /** Most recent Shopify-side order change the stored facts reflect. */
  latestOrderChangeAt: Date | null;
};

/** The order behind a unit event, for order-level reports. */
export type SalesOrderSummary = {
  orderGid: string;
  /** Shopify order name, such as `#1001`. */
  name: string;
  processedAt: Date;
  localDate: LocalDate;
  /** Where an in-person sale was made; null for online and other orders. */
  retailLocationGid: string | null;
};

/** What a line was sold as, which can differ from today's catalog. */
export type SaleLineDescriptor = {
  lineGid: string;
  title: string;
  variantTitle: string | null;
  sku: string | null;
  vendor: string | null;
};

export type SalesHistory = {
  policies: {
    netUnits: typeof NET_UNITS_POLICY;
    cancelledOrders: typeof CANCELLED_ORDERS_POLICY;
    revenue: typeof NET_REVENUE_POLICY;
  };
  startLocalDate: LocalDate;
  endLocalDate: LocalDate;
  timeZone: string;
  reportCurrency: string | null;
  events: UnitEvent[];
  /** `events` per variant and day; added up when first read. */
  readonly daily: VariantDailySales[];
  /** Every order with at least one returned event, by order GID. */
  orders: Map<string, SalesOrderSummary>;
  /** Every line with at least one returned event, by line GID. */
  lines: Map<string, SaleLineDescriptor>;
  diagnostics: NetUnitsDiagnostics;
  coverage: SalesHistoryCoverage;
};

const LIVE = "LIVE";
const ORDER_ACTION = { equals: "ORDER", mode: "insensitive" } as const;

/**
 * Order filter for orders holding a live line sold as one of `variantGids`.
 * Callers that count the orders a variant-limited read will scan use this
 * same filter, so the count and the scan stay in step.
 */
function ordersHoldingVariants(variantGids: readonly string[]) {
  return {
    lines: { some: { existenceState: LIVE, variantGidAtSale: { in: [...variantGids] } } },
  };
}

/** The variants are on more orders in the range than the caller allowed reading. */
export class SalesHistoryTooLargeError extends Error {
  constructor(
    readonly orders: number,
    readonly maxOrders: number,
  ) {
    super(
      `The requested variants are on ${orders} orders in the history window; at most ${maxOrders} are read here.`,
    );
    this.name = "SalesHistoryTooLargeError";
  }
}

/**
 * Refuses, after one count, a variant-limited read (`onlyOrdersWithVariants`)
 * of more than `maxOrders` orders. Counts the orders `loadSalesHistory` scans:
 * live orders holding a requested variant, by `processedAt` over the same
 * local-date window. If that scan's filter or timestamp changes, change this
 * count with it.
 */
export async function requireOrdersWithin(
  db: TenantDb,
  input: {
    startLocalDate: LocalDate;
    endLocalDate: LocalDate;
    timeZone: string;
    variantGids: readonly string[];
    maxOrders: number;
  },
): Promise<void> {
  const { startUtc, endUtcExclusive } = localRangeToUtc(
    input.startLocalDate,
    input.endLocalDate,
    input.timeZone,
  );
  const orders: number = await db.shopifyOrderFact.count({
    where: {
      existenceState: LIVE,
      ...ordersHoldingVariants(input.variantGids),
      processedAt: { gte: startUtc, lt: endUtcExclusive },
    },
  });
  if (orders > input.maxOrders) {
    throw new SalesHistoryTooLargeError(orders, input.maxOrders);
  }
}

const ADDED_ONLY: ReadonlySet<UnitEventKind> = new Set(["ADDED"]);
type Cursor = { at: Date; id: string };

type OrderRow = {
  id: string;
  shopifyGid: string;
  name: string;
  processedAt: Date | null;
  test: boolean;
  cancelledAt: Date | null;
  unitDiagnosticState: string | null;
  retailLocationGid: string | null;
};

const ORDER_SELECT = {
  id: true,
  shopifyGid: true,
  name: true,
  processedAt: true,
  test: true,
  cancelledAt: true,
  unitDiagnosticState: true,
  retailLocationGid: true,
} as const;

/**
 * One page of LIVE orders processed in `[startUtc, endUtcExclusive)`, in
 * `(processedAt, id)` order after `cursor`; with `holding`, only those orders.
 */
async function readOrderPage(
  db: TenantDb,
  range: { startUtc: Date; endUtcExclusive: Date },
  holding: ReturnType<typeof ordersHoldingVariants> | null,
  cursor: Cursor | null,
  limit: number,
): Promise<OrderRow[]> {
  const from = cursor?.at ?? range.startUtc;
  const until = range.endUtcExclusive;
  if (holding) {
    return db.shopifyOrderFact.findMany({
      where: {
        existenceState: LIVE,
        ...holding,
        processedAt: { gte: from, lt: until },
        ...(cursor
          ? { NOT: { processedAt: cursor.at, id: { lte: cursor.id } } }
          : {}),
      },
      select: ORDER_SELECT,
      orderBy: [{ processedAt: "asc" }, { id: "asc" }],
      take: limit,
    });
  }
  return readShopRows<OrderRow>(
    db,
    (reader, shopId) => reader.$queryRaw`
      SELECT
        "id", "shopifyGid", "name", "processedAt",
        "test", "cancelledAt", "unitDiagnosticState", "retailLocationGid"
      FROM "ShopifyOrderFact"
      WHERE "shopId" = ${shopId}
        AND "existenceState" = 'LIVE'
        AND "processedAt" >= ${from.toISOString()}::timestamptz
        AND "processedAt" < ${until.toISOString()}::timestamptz
        AND NOT (
          "processedAt" = ${from.toISOString()}::timestamptz
          AND "id" <= ${cursor?.id ?? ""}
        )
      ORDER BY "processedAt", "id"
      LIMIT ${limit}
    `,
  );
}

function chunk<T>(items: readonly T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

function toOrderInput(row: OrderRow): SalesOrderInput {
  return {
    orderGid: row.shopifyGid,
    processedAt: row.processedAt,
    test: row.test,
    cancelledAt: row.cancelledAt,
    unitDiagnosticState: row.unitDiagnosticState,
  };
}

type LineRow = SalesLineInput & SaleLineDescriptor;

async function loadOrderChildren(
  db: TenantDb,
  orderGids: readonly string[],
  shared: ReturnType<typeof sharedText>,
): Promise<{
  lines: SalesLineInput[];
  agreements: SalesAgreementInput[];
  sales: SalesSaleInput[];
  descriptors: SaleLineDescriptor[];
}> {
  const [lineRows, agreements, sales] = await Promise.all([
    readShopRows<LineRow>(
      db,
      (reader, shopId) => reader.$queryRaw`
        SELECT
          "shopifyGid" AS "lineGid",
          "shopifyOrderGid" AS "orderGid",
          "title",
          "variantTitle",
          "sku",
          "vendor",
          "variantGidAtSale",
          "productGidAtSale",
          "isGiftCard",
          "orderShopCurrencyCode",
          "discountedUnitPriceAfterAllDiscountsShopAmount"
            AS "unitPriceAfterDiscounts",
          "discountedUnitPriceAfterAllDiscountsShopCurrencyCode"
            AS "unitPriceCurrencyCode",
          "unitDiagnosticState"
        FROM "ShopifyOrderLineFact"
        WHERE "shopId" = ${shopId}
          AND "existenceState" = 'LIVE'
          AND "shopifyOrderGid" = ANY(${orderGids}::text[])
      `,
    ),
    readShopRows<SalesAgreementInput>(
      db,
      (reader, shopId) => reader.$queryRaw`
        SELECT
          "shopifyGid" AS "agreementGid",
          "shopifyOrderGid" AS "orderGid",
          "reason",
          "happenedAt"
        FROM "ShopifyOrderAgreementFact"
        WHERE "shopId" = ${shopId}
          AND "existenceState" = 'LIVE'
          AND "shopifyOrderGid" = ANY(${orderGids}::text[])
      `,
    ),
    readShopRows<SalesSaleInput>(
      db,
      (reader, shopId) => reader.$queryRaw`
        SELECT
          "shopifyGid" AS "saleGid",
          "shopifyAgreementGid" AS "agreementGid",
          "shopifyOrderGid" AS "orderGid",
          "shopifyLineItemGid" AS "lineItemGid",
          "lineType",
          "actionType",
          "saleTypename",
          "quantity"
        FROM "ShopifyOrderAgreementSaleFact"
        WHERE "shopId" = ${shopId}
          AND "existenceState" = 'LIVE'
          AND "shopifyOrderGid" = ANY(${orderGids}::text[])
      `,
    ),
  ]);

  const lines: SalesLineInput[] = [];
  const descriptors: SaleLineDescriptor[] = [];
  for (const { title, variantTitle, sku, vendor, ...line } of lineRows) {
    lines.push({
      ...line,
      variantGidAtSale: shared(line.variantGidAtSale),
      productGidAtSale: shared(line.productGidAtSale),
      unitPriceAfterDiscounts: toDecimalOrNull(line.unitPriceAfterDiscounts),
    });
    descriptors.push({
      lineGid: line.lineGid,
      title: shared(title),
      variantTitle: shared(variantTitle),
      sku: shared(sku),
      vendor: shared(vendor),
    });
  }
  return { lines, agreements, sales, descriptors };
}

/**
 * Orders not processed in the range that hold an ORDER-action sale inside it:
 * the only ones whose later additions can land in the range.
 */
async function ordersAddedToInRange(
  db: TenantDb,
  startUtc: Date,
  endUtcExclusive: Date,
): Promise<string[]> {
  const from = startUtc.toISOString();
  const until = endUtcExclusive.toISOString();
  // `processedAt` has a time zone and `happenedAt` is UTC without one, so only
  // the second is compared with a UTC wall time.
  const rows = await readShopRows<{ orderGid: string }>(
    db,
    (reader, shopId) => reader.$queryRaw`
      SELECT DISTINCT ord."shopifyGid" AS "orderGid"
      FROM "ShopifyOrderAgreementSaleFact" sale
      JOIN "ShopifyOrderFact" ord
        ON ord."shopId" = sale."shopId"
       AND ord."shopifyGid" = sale."shopifyOrderGid"
      WHERE sale."shopId" = ${shopId}
        AND sale."existenceState" = 'LIVE'
        AND upper(sale."actionType") = 'ORDER'
        AND sale."happenedAt" >= ${from}::timestamptz AT TIME ZONE 'UTC'
        AND sale."happenedAt" < ${until}::timestamptz AT TIME ZONE 'UTC'
        AND ord."existenceState" = 'LIVE'
        AND (
          ord."processedAt" IS NULL
          OR ord."processedAt" < ${from}::timestamptz
          OR ord."processedAt" >= ${until}::timestamptz
        )
      ORDER BY ord."shopifyGid"
    `,
  );
  return rows.map((row) => row.orderGid);
}

/**
 * How far back the stored order facts reach, judged against `startLocalDate`.
 * `timeZone` must already be validated.
 */
export async function loadSalesCoverage(
  db: TenantDb,
  timeZone: string,
  startLocalDate: LocalDate,
  installedAt: Date | null,
): Promise<SalesHistoryCoverage> {
  const [stored, bounds, freshness] = await Promise.all([
    readOrderHistoryState(db.authority.shopId),
    db.shopifyOrderFact.aggregate({
      where: { test: false, existenceState: LIVE, processedAt: { not: null } },
      _min: { processedAt: true },
      _max: { processedAt: true },
    }),
    db.shopifyOrderFact.aggregate({
      where: { existenceState: LIVE },
      _max: { shopifyUpdatedAt: true },
    }),
  ]);
  const earliest: Date | null = bounds._min.processedAt ?? null;
  const latest: Date | null = bounds._max.processedAt ?? null;
  const earliestOrderLocalDate = earliest ? localDateOf(earliest, timeZone) : null;
  let historyStartLocalDate: LocalDate | null = null;
  if (earliestOrderLocalDate != null) {
    // Not the earliest stored order: single old orders arrive when they are
    // edited, and a day still being filled in holds only some of its orders.
    historyStartLocalDate =
      stored.state?.from ??
      (installedAt
        ? addLocalDays(localDateOf(installedAt, timeZone), -ORDER_HISTORY_WINDOW_DAYS)
        : earliestOrderLocalDate);
  }
  return {
    earliestOrderLocalDate,
    latestOrderLocalDate: latest ? localDateOf(latest, timeZone) : null,
    historyStartLocalDate,
    startsBeforeCoverage:
      historyStartLocalDate == null || startLocalDate < historyStartLocalDate,
    latestOrderChangeAt: freshness._max.shopifyUpdatedAt ?? null,
  };
}

/**
 * Load unit events and daily rows for `[startLocalDate, endLocalDate]`.
 * Throws `AnalyticsPrerequisiteError` when the shop time zone is unknown and
 * `ShopCalendarError` when the range is invalid; never substitutes UTC.
 */
export async function loadSalesHistory(
  db: TenantDb,
  input: SalesHistoryInput,
): Promise<SalesHistory> {
  const timeZone = requireShopTimeZone(input.timeZone);
  const { startLocalDate, endLocalDate } = input;
  const { startUtc, endUtcExclusive } = localRangeToUtc(
    startLocalDate,
    endLocalDate,
    timeZone,
  );
  const batchSize = input.orderBatchSize ?? SALES_HISTORY_ORDER_BATCH;
  if (!Number.isInteger(batchSize) || batchSize < 1) {
    throw new RangeError("orderBatchSize must be a positive integer");
  }
  const variantFilter = input.variantGids ? new Set(input.variantGids) : null;
  if (input.onlyOrdersWithVariants && !input.variantGids) {
    throw new RangeError("onlyOrdersWithVariants needs variantGids");
  }
  const holding = input.onlyOrdersWithVariants
    ? ordersHoldingVariants(input.variantGids ?? [])
    : null;
  const inRange = (localDate: LocalDate) =>
    isWithinLocalRange(localDate, startLocalDate, endLocalDate);

  const events: UnitEvent[] = [];
  const orders = new Map<string, SalesOrderSummary>();
  const lines = new Map<string, SaleLineDescriptor>();
  const diagnostics = emptyNetUnitsDiagnostics();
  const shared = sharedText();
  const keep = (
    batch: UnitEvent[],
    orderRows: readonly OrderRow[],
    descriptors: readonly SaleLineDescriptor[],
  ) => {
    const orderByGid = new Map(orderRows.map((row) => [row.shopifyGid, row]));
    const descriptorByGid = new Map(descriptors.map((d) => [d.lineGid, d]));
    for (const event of batch) {
      if (variantFilter && !variantFilter.has(event.variantGid)) continue;
      events.push(event);
      const order = orderByGid.get(event.orderGid);
      // An event is only derived from an order that has a processedAt.
      if (order?.processedAt && !orders.has(order.shopifyGid)) {
        orders.set(order.shopifyGid, {
          orderGid: order.shopifyGid,
          name: order.name,
          processedAt: order.processedAt,
          localDate: localDateOf(order.processedAt, timeZone),
          retailLocationGid: order.retailLocationGid,
        });
      }
      const descriptor = descriptorByGid.get(event.lineGid);
      if (descriptor && !lines.has(descriptor.lineGid)) {
        lines.set(descriptor.lineGid, descriptor);
      }
    }
  };

  // 1. Orders processed inside the range.
  let orderCursor: Cursor | null = null;
  for (;;) {
    const rows = await readOrderPage(
      db,
      { startUtc, endUtcExclusive },
      holding,
      orderCursor,
      batchSize,
    );
    if (rows.length === 0) break;
    const last = rows[rows.length - 1];
    // The range filter guarantees a processedAt on every row.
    orderCursor = { at: last.processedAt as Date, id: last.id };

    const { descriptors, ...children } = await loadOrderChildren(
      db,
      rows.map((row) => row.shopifyGid),
      shared,
    );
    const derived = deriveUnitEvents({
      timeZone,
      reportCurrency: input.reportCurrency,
      orders: rows.map(toOrderInput),
      ...children,
      includeDate: inRange,
    });
    keep(derived.events, rows, descriptors);
    mergeNetUnitsDiagnostics(diagnostics, derived.diagnostics);
    if (rows.length < batchSize) break;
  }

  // 2. Later additions inside the range on orders processed outside it.
  const outsideOrderGids = holding
    ? await outsideOrdersHoldingVariants(db, holding, startUtc, endUtcExclusive)
    : await ordersAddedToInRange(db, startUtc, endUtcExclusive);
  for (const batch of chunk(outsideOrderGids, batchSize)) {
    const rows: OrderRow[] = await db.shopifyOrderFact.findMany({
      where: { existenceState: LIVE, shopifyGid: { in: batch } },
      select: ORDER_SELECT,
    });
    if (rows.length === 0) continue;
    const { descriptors, ...children } = await loadOrderChildren(
      db,
      rows.map((row) => row.shopifyGid),
      shared,
    );
    const derived = deriveUnitEvents({
      timeZone,
      reportCurrency: input.reportCurrency,
      orders: rows.map(toOrderInput),
      ...children,
      includeDate: inRange,
      includeKinds: ADDED_ONLY,
    });
    keep(derived.events, rows, descriptors);
    // Order-level counters describe the in-range population only; keep the
    // sale/event counters for late additions.
    mergeNetUnitsDiagnostics(diagnostics, {
      ...derived.diagnostics,
      ordersEvaluated: 0,
      ordersExcludedTest: 0,
      ordersExcludedCancelled: 0,
      ordersExcludedSignInconsistent: 0,
      ordersWithoutProcessedAt: 0,
      ordersWithoutLedger: 0,
    });
  }

  events.sort((a, b) =>
    a.localDate === b.localDate
      ? a.saleGid < b.saleGid
        ? -1
        : a.saleGid > b.saleGid
          ? 1
          : 0
      : a.localDate < b.localDate
        ? -1
        : 1,
  );

  let daily: VariantDailySales[] | undefined;
  return {
    policies: {
      netUnits: NET_UNITS_POLICY,
      cancelledOrders: CANCELLED_ORDERS_POLICY,
      revenue: NET_REVENUE_POLICY,
    },
    startLocalDate,
    endLocalDate,
    timeZone,
    reportCurrency: input.reportCurrency,
    events,
    get daily() {
      return (daily ??= aggregateDaily(events));
    },
    orders,
    lines,
    diagnostics,
    coverage: await loadSalesCoverage(
      db,
      timeZone,
      startLocalDate,
      input.installedAt ?? null,
    ),
  };
}
