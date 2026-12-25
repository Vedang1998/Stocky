/**
 * Low and out-of-stock variants as the shop's latest replenishment worksheet
 * recorded them.
 *
 * The worksheet is where stock status, reorder point, days of stock and the
 * suggested quantity are worked out. Reading its stored lines, rather than
 * working the figures out again here, means this report can never disagree
 * with the worksheet the merchant orders from.
 */
import type { TenantDb } from "../../tenant/tenant-db.server";
import type { OrderHistoryStatus } from "../../sync/sync-status.server";
import { SHOP_SCOPE } from "../replenishment/scope";
import {
  readWorksheetSettings,
  type WorksheetSelection,
} from "../replenishment/worksheet/settings";
import type { SalesFrom } from "../replenishment/types";
import { readWorksheetSummary } from "../replenishment/worksheet/store.server";
import type { Decimal } from "./money";

const PAGE_SIZE = 500;

export type LowStockWorksheet = {
  id: string;
  generatedAt: Date;
  /** Location name at the time, or null when the worksheet counted every location. */
  locationName: string | null;
  allLocations: boolean;
  /** Whose sales a worksheet for one location counted. */
  salesFrom: SalesFrom;
  /** Null when the stored settings could not be read. */
  selection: WorksheetSelection | null;
  /** Whether the shop's orders were all in when it was generated, if it recorded that. */
  orderHistory?: OrderHistoryStatus;
};

export type LowStockLine = {
  variantGid: string;
  productGid: string;
  productTitle: string;
  variantTitle: string;
  sku: string | null;
  vendor: string | null;
  supplierName: string | null;
  status: "LOW" | "OUT_OF_STOCK";
  available: number | null;
  onHand: number | null;
  committed: number | null;
  incoming: number | null;
  unitsPerDay: Decimal | null;
  daysOfStock: Decimal | null;
  depletionDate: string | null;
  leadTimeDays: number | null;
  reorderPoint: number | null;
  price: Decimal | null;
  priceCurrencyCode: string | null;
  suggestedQuantity: number | null;
  /** Quantity on the purchase order made from the worksheet, 0 when none. */
  orderQuantity: number;
  purchaseOrderNumber: string | null;
};

export type LowStock = {
  worksheet: LowStockWorksheet | null;
  lines: LowStockLine[];
};

/** The shop's most recently generated worksheet, or null when it has none. */
async function loadLatestWorksheet(
  db: TenantDb,
): Promise<LowStockWorksheet | null> {
  const sheet = await db.replenishmentWorksheet.findFirst({
    orderBy: [{ generatedAt: "desc" }, { id: "desc" }],
    select: {
      id: true,
      generatedAt: true,
      scopeKey: true,
      scopeName: true,
      settings: true,
      summary: true,
    },
  });
  if (!sheet) return null;

  const settings = readWorksheetSettings(sheet.settings);
  const allLocations = sheet.scopeKey === SHOP_SCOPE;
  return {
    id: sheet.id,
    generatedAt: sheet.generatedAt,
    locationName: allLocations ? null : sheet.scopeName,
    allLocations,
    salesFrom: settings?.salesFrom ?? "WHOLE_STORE",
    selection: settings?.selection ?? null,
    orderHistory: readWorksheetSummary(sheet.summary)?.orderHistory,
  };
}

/** Low and out-of-stock lines of the shop's most recently generated worksheet. */
export async function loadLowStock(db: TenantDb): Promise<LowStock> {
  const worksheet = await loadLatestWorksheet(db);
  if (!worksheet) return { worksheet: null, lines: [] };
  const sheet = worksheet;

  const lines: LowStockLine[] = [];
  let afterId: string | null = null;
  for (;;) {
    const page: Awaited<
      ReturnType<typeof db.replenishmentWorksheetLine.findMany>
    > = await db.replenishmentWorksheetLine.findMany({
      where: {
        worksheetId: sheet.id,
        stockStatus: { in: ["LOW", "OUT_OF_STOCK"] },
        ...(afterId ? { id: { gt: afterId } } : {}),
      },
      orderBy: { id: "asc" },
      take: PAGE_SIZE,
    });
    for (const line of page) {
      lines.push({
        variantGid: line.variantGid,
        productGid: line.productGid,
        productTitle: line.productTitle,
        variantTitle: line.variantTitle,
        sku: line.sku,
        vendor: line.vendor,
        supplierName: line.supplierName,
        status: line.stockStatus === "OUT_OF_STOCK" ? "OUT_OF_STOCK" : "LOW",
        available: line.availableQuantity,
        onHand: line.onHandQuantity,
        committed: line.committedQuantity,
        incoming: line.incomingQuantity,
        unitsPerDay: line.unitsPerDay,
        daysOfStock: line.daysOfStock,
        depletionDate: line.depletionDate,
        leadTimeDays: line.leadTimeDays,
        reorderPoint: line.reorderPoint,
        price: line.priceAmount,
        priceCurrencyCode: line.priceCurrencyCode,
        suggestedQuantity: line.suggestedQuantity,
        orderQuantity: line.orderQuantity,
        purchaseOrderNumber: line.purchaseOrderNumber,
      });
    }
    if (page.length < PAGE_SIZE) return { worksheet, lines };
    afterId = page[page.length - 1]!.id;
  }
}

export type LowStockPreviewLine = {
  variantGid: string;
  productTitle: string;
  variantTitle: string;
  sku: string | null;
  status: "LOW" | "OUT_OF_STOCK";
  available: number | null;
  daysOfStock: Decimal | null;
};

export type LowStockPreview = {
  worksheet: LowStockWorksheet | null;
  outOfStockCount: number;
  lowCount: number;
  /** Variants the worksheet found well stocked, with no more than the overstock cover. */
  healthyCount: number;
  /** Stocked variants with no recent sales: no days of stock, so neither healthy nor overstocked. */
  notSellingCount: number;
  /** Well-stocked variants whose stock would last longer than the overstock cover. */
  overstockedCount: number;
  /** Out-of-stock variants first (fastest sellers first), then low ones that run out soonest. */
  lines: LowStockPreviewLine[];
};

/**
 * A few low and out-of-stock lines of the latest worksheet, with the totals,
 * for the Home page. Reads five counts and at most `take` lines, however many
 * variants are low, so Home stays quick on a large catalog.
 */
export async function loadLowStockPreview(
  db: TenantDb,
  take: number,
  overstockCoverDays: number,
): Promise<LowStockPreview> {
  const worksheet = await loadLatestWorksheet(db);
  if (!worksheet) {
    return {
      worksheet: null,
      outOfStockCount: 0,
      lowCount: 0,
      healthyCount: 0,
      notSellingCount: 0,
      overstockedCount: 0,
      lines: [],
    };
  }
  const inSheet = { worksheetId: worksheet.id };
  const [outOfStockCount, lowCount, healthyCount, notSellingCount, overstockedCount] =
    await Promise.all([
    db.replenishmentWorksheetLine.count({
      where: { ...inSheet, stockStatus: "OUT_OF_STOCK" },
    }),
    db.replenishmentWorksheetLine.count({
      where: { ...inSheet, stockStatus: "LOW" },
    }),
    db.replenishmentWorksheetLine.count({
      where: {
        ...inSheet,
        stockStatus: "OK",
        daysOfStock: { lte: overstockCoverDays },
      },
    }),
    db.replenishmentWorksheetLine.count({
      where: { ...inSheet, stockStatus: "OK", daysOfStock: null },
    }),
    db.replenishmentWorksheetLine.count({
      where: {
        ...inSheet,
        stockStatus: "OK",
        daysOfStock: { gt: overstockCoverDays },
      },
    }),
  ]);

  const toLine = (
    line: Awaited<
      ReturnType<typeof db.replenishmentWorksheetLine.findMany>
    >[number],
  ): LowStockPreviewLine => ({
    variantGid: line.variantGid,
    productTitle: line.productTitle,
    variantTitle: line.variantTitle,
    sku: line.sku,
    status: line.stockStatus === "OUT_OF_STOCK" ? "OUT_OF_STOCK" : "LOW",
    available: line.availableQuantity,
    daysOfStock: line.daysOfStock,
  });

  const out = await db.replenishmentWorksheetLine.findMany({
    where: { ...inSheet, stockStatus: "OUT_OF_STOCK" },
    orderBy: [{ unitsPerDay: { sort: "desc", nulls: "last" } }, { id: "asc" }],
    take,
  });
  const low =
    out.length < take
      ? await db.replenishmentWorksheetLine.findMany({
          where: { ...inSheet, stockStatus: "LOW" },
          orderBy: [
            { daysOfStock: { sort: "asc", nulls: "last" } },
            { id: "asc" },
          ],
          take: take - out.length,
        })
      : [];
  return {
    worksheet,
    outOfStockCount,
    lowCount,
    healthyCount,
    notSellingCount,
    overstockedCount,
    lines: [...out, ...low].map(toLine),
  };
}
