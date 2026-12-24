/**
 * The purchase-order list: saved views, search, paging and per-view counts.
 */
import type { Prisma } from "@prisma/client";
import type { TenantDb } from "../../tenant/tenant-db.server";
import { formatCalendarDate, parseCalendarDate } from "../../lib/purchasing/form-input";
import {
  INCOMING_STATUSES,
  isIncoming,
  type PurchaseOrderStatus,
} from "../../lib/purchasing/status";
import { remainingQuantity, totalsFor } from "./purchase-order-records.server";
import { likeLiteral } from "../../lib/like-literal";

export const PURCHASE_ORDER_VIEWS = [
  "open",
  "draft",
  "incoming",
  "overdue",
  "received",
  "cancelled",
  "archived",
  "all",
] as const;

export type PurchaseOrderView = (typeof PURCHASE_ORDER_VIEWS)[number];

export const PURCHASE_ORDER_VIEW_LABELS: Record<PurchaseOrderView, string> = {
  open: "Open",
  draft: "Drafts",
  incoming: "Incoming",
  overdue: "Overdue",
  received: "Received",
  cancelled: "Cancelled",
  archived: "Archived",
  all: "All",
};

export const PURCHASE_ORDER_PAGE_SIZE = 50;
const MAX_SEARCH_LENGTH = 100;

export type PurchaseOrderListItem = {
  id: string;
  poNumber: string;
  status: PurchaseOrderStatus;
  archived: boolean;
  supplierId: string;
  supplierName: string;
  locationGid: string;
  currency: string;
  /** Order total in the purchase order's currency, as a decimal string. */
  total: string;
  orderedUnits: number;
  receivedUnits: number;
  remainingUnits: number;
  /** YYYY-MM-DD, or null when no date is set. */
  expectedOn: string | null;
  /** Still incoming with an expected date before today. */
  overdue: boolean;
  updatedAt: string;
};

export type PurchaseOrderList = {
  view: PurchaseOrderView;
  items: PurchaseOrderListItem[];
  page: number;
  hasNextPage: boolean;
  counts: Record<PurchaseOrderView, number>;
};

export function isPurchaseOrderView(value: string): value is PurchaseOrderView {
  return (PURCHASE_ORDER_VIEWS as readonly string[]).includes(value);
}

/**
 * `today` is the merchant's calendar date. Without it nothing is overdue,
 * because the server's own date can be a day off from the merchant's.
 */
function viewWhere(
  view: PurchaseOrderView,
  today: Date | null,
): Prisma.PurchaseOrderWhereInput {
  switch (view) {
    case "open":
      return { archivedAt: null, status: { in: ["DRAFT", ...INCOMING_STATUSES] } };
    case "draft":
      return { archivedAt: null, status: "DRAFT" };
    case "incoming":
      return { archivedAt: null, status: { in: [...INCOMING_STATUSES] } };
    case "overdue":
      return today
        ? {
            archivedAt: null,
            status: { in: [...INCOMING_STATUSES] },
            expectedOn: { lt: today },
          }
        : { id: { in: [] } };
    case "received":
      return { archivedAt: null, status: { in: ["RECEIVED", "CLOSED"] } };
    case "cancelled":
      return { archivedAt: null, status: "CANCELLED" };
    case "archived":
      return { archivedAt: { not: null } };
    case "all":
      return {};
  }
}

function searchWhere(search: string): Prisma.PurchaseOrderWhereInput {
  const contains = { contains: likeLiteral(search), mode: "insensitive" as const };
  // One query: the tenant client limits the supplier relation filter to this
  // shop's suppliers (SEC-29), so no supplier id list is built (R209-3).
  return {
    OR: [
      { poNumber: contains },
      { supplierOrderNumber: contains },
      { invoiceNumber: contains },
      { supplier: { name: contains } },
    ],
  };
}

/**
 * What a list row shows and its total is worked out from. An export reads
 * thousands of orders with every line, so it leaves the other columns out.
 */
const LIST_ROW_SELECT = {
  id: true,
  poNumber: true,
  status: true,
  archivedAt: true,
  supplierId: true,
  locationId: true,
  currency: true,
  expectedOn: true,
  updatedAt: true,
  freightCost: true,
  customsCost: true,
  landedCostMethod: true,
  supplier: { select: { name: true } },
  lineItems: {
    select: {
      id: true,
      position: true,
      orderedQty: true,
      cancelledQty: true,
      receivedQty: true,
      unitCost: true,
      discountPercent: true,
      taxRatePercent: true,
      weight: true,
      volume: true,
    },
  },
  charges: { orderBy: [{ position: "asc" }, { id: "asc" }] },
} satisfies Prisma.PurchaseOrderSelect;

type ListRow = Prisma.PurchaseOrderGetPayload<{ select: typeof LIST_ROW_SELECT }>;

function toListItem(po: ListRow, today: Date | null): PurchaseOrderListItem {
  const orderedUnits = po.lineItems.reduce(
    (sum, line) => sum + Math.max(0, line.orderedQty - line.cancelledQty),
    0,
  );
  const receivedUnits = po.lineItems.reduce((sum, line) => sum + line.receivedQty, 0);
  return {
    id: po.id,
    poNumber: po.poNumber ?? po.id,
    status: po.status,
    archived: po.archivedAt !== null,
    supplierId: po.supplierId,
    supplierName: po.supplier.name,
    locationGid: po.locationId,
    currency: po.currency,
    total: totalsFor(po).totalAmount.toFixed(2),
    orderedUnits,
    receivedUnits,
    remainingUnits: po.lineItems.reduce((sum, line) => sum + remainingQuantity(line), 0),
    expectedOn: formatCalendarDate(po.expectedOn),
    overdue:
      today !== null &&
      po.archivedAt === null &&
      isIncoming(po.status) &&
      po.expectedOn !== null &&
      po.expectedOn.getTime() < today.getTime(),
    updatedAt: po.updatedAt.toISOString(),
  };
}

async function countViews(
  db: TenantDb,
  today: Date | null,
): Promise<Record<PurchaseOrderView, number>> {
  const [byStatus, archived, overdue]: [
    Array<{ status: PurchaseOrderStatus; _count: { _all: number } }>,
    number,
    number,
  ] = await Promise.all([
    db.purchaseOrder.groupBy({
      by: ["status"],
      where: { archivedAt: null },
      _count: { _all: true },
    }),
    db.purchaseOrder.count({ where: viewWhere("archived", today) }),
    today ? db.purchaseOrder.count({ where: viewWhere("overdue", today) }) : 0,
  ]);
  const count = (...statuses: PurchaseOrderStatus[]) =>
    byStatus
      .filter((row) => statuses.includes(row.status))
      .reduce((sum, row) => sum + row._count._all, 0);
  const active = byStatus.reduce((sum, row) => sum + row._count._all, 0);
  return {
    open: count("DRAFT", ...INCOMING_STATUSES),
    draft: count("DRAFT"),
    incoming: count(...INCOMING_STATUSES),
    overdue,
    received: count("RECEIVED", "CLOSED"),
    cancelled: count("CANCELLED"),
    archived,
    all: active + archived,
  };
}

export async function listPurchaseOrders(
  db: TenantDb,
  options: {
    view?: PurchaseOrderView;
    search?: string | null;
    supplierId?: string | null;
    /** Only orders delivering to this location. */
    locationGid?: string | null;
    page?: number;
    /** The merchant's calendar date as YYYY-MM-DD. */
    today?: string | null;
  } = {},
): Promise<PurchaseOrderList> {
  const view = options.view ?? "open";
  const page = Number.isSafeInteger(options.page) && options.page! > 0 ? options.page! : 1;
  const today = options.today ? parseCalendarDate(options.today) : null;
  const search = options.search?.trim().slice(0, MAX_SEARCH_LENGTH) ?? "";

  const filters: Prisma.PurchaseOrderWhereInput[] = [viewWhere(view, today)];
  if (options.supplierId) filters.push({ supplierId: options.supplierId });
  if (options.locationGid) filters.push({ locationId: options.locationGid });
  if (search) filters.push(searchWhere(search));

  const [rows, counts]: [ListRow[], Record<PurchaseOrderView, number>] =
    await Promise.all([
      db.purchaseOrder.findMany({
        where: { AND: filters },
        select: LIST_ROW_SELECT,
        orderBy:
          view === "overdue" || view === "incoming"
            ? [{ expectedOn: { sort: "asc", nulls: "last" } }, { id: "asc" }]
            : [{ createdAt: "desc" }, { id: "desc" }],
        skip: (page - 1) * PURCHASE_ORDER_PAGE_SIZE,
        take: PURCHASE_ORDER_PAGE_SIZE + 1,
      }),
      countViews(db, today),
    ]);

  return {
    view,
    items: rows.slice(0, PURCHASE_ORDER_PAGE_SIZE).map((po) => toListItem(po, today)),
    page,
    hasNextPage: rows.length > PURCHASE_ORDER_PAGE_SIZE,
    counts,
  };
}

/** Most purchase orders one export holds; the newest are kept. */
export const PURCHASE_ORDER_EXPORT_LIMIT = 5_000;
const EXPORT_BATCH_SIZE = 250;

export type PurchaseOrderExport = {
  view: PurchaseOrderView;
  items: PurchaseOrderListItem[];
  /** True when more orders matched than the export holds. */
  truncated: boolean;
};

/**
 * Every purchase order in a view and search, newest first, read in batches
 * so a large export never holds every order's lines at once.
 */
export async function exportPurchaseOrders(
  db: TenantDb,
  options: {
    view?: PurchaseOrderView;
    search?: string | null;
    /** The merchant's calendar date as YYYY-MM-DD. */
    today?: string | null;
    limit?: number;
    /** Orders read per query. */
    batchSize?: number;
  } = {},
): Promise<PurchaseOrderExport> {
  const view = options.view ?? "all";
  const limit = Math.min(
    options.limit ?? PURCHASE_ORDER_EXPORT_LIMIT,
    PURCHASE_ORDER_EXPORT_LIMIT,
  );
  const batchSize = Math.min(
    options.batchSize ?? EXPORT_BATCH_SIZE,
    EXPORT_BATCH_SIZE,
  );
  const today = options.today ? parseCalendarDate(options.today) : null;
  const search = options.search?.trim().slice(0, MAX_SEARCH_LENGTH) ?? "";

  const filters: Prisma.PurchaseOrderWhereInput[] = [viewWhere(view, today)];
  if (search) filters.push(searchWhere(search));

  const items: PurchaseOrderListItem[] = [];
  let cursor: string | null = null;
  while (items.length <= limit) {
    const rows: ListRow[] = await db.purchaseOrder.findMany({
      where: { AND: filters },
      select: LIST_ROW_SELECT,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: Math.min(batchSize, limit + 1 - items.length),
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    });
    for (const po of rows) items.push(toListItem(po, today));
    if (rows.length === 0 || items.length > limit) break;
    cursor = rows[rows.length - 1]!.id;
    if (rows.length < batchSize) break;
  }

  return {
    view,
    items: items.slice(0, limit),
    truncated: items.length > limit,
  };
}
