/**
 * Choosing a supplier for a saved row gives the row the worksheet would have
 * made with that supplier preferred, and is refused where it would not.
 */
import { Prisma } from "@prisma/client";
import { describe, expect, it } from "vitest";
import { rowWithChosenSupplier } from "./choose-supplier";
import { supplierChoice } from "./supplier-choice";
import type { WorksheetSummary } from "./generate.server";
import { buildWorksheetLine, type LineContext, type LineFacts, type WorksheetLineRecord } from "./line";
import type { WorksheetSettings } from "./settings";
import type { SupplierTerms } from "./sources";
import type { WorksheetLine } from "./store.server";

const SETTINGS: WorksheetSettings = {
  params: { method: "LAST_X_DAYS", sampleDays: 30, suggestDays: 30 },
  scopeKey: "SHOP",
  incomingSource: "SHOPIFY_INCOMING",
  rounding: { applyMinimumOrderQuantity: true, roundUpToPackSize: true },
  selection: {} as WorksheetSettings["selection"],
};
const SUMMARY = {
  salesWindow: { start: "2026-10-11", end: "2026-11-09", days: 30 },
  coverage: { kind: "FULL" },
} as WorksheetSummary;
const WORKSHEET = { asOfLocalDate: "2026-11-10", settings: SETTINGS, summary: SUMMARY };

function context(shopLeadTimeDays: number | null, settings = SETTINGS): LineContext {
  return {
    params: settings.params,
    salesWindow: SUMMARY.salesWindow,
    coverage: SUMMARY.coverage,
    asOf: "2026-11-10",
    incomingSource: settings.incomingSource,
    rounding: settings.rounding,
    shopLeadTimeDays,
  };
}

const ACME: SupplierTerms = {
  supplierId: "sup_acme",
  supplierName: "Acme Wines",
  currency: "USD",
  vendorSku: "ACME-1",
  moq: 24,
  packSize: 12,
  supplierCost: "8.50",
  isPreferred: false,
  leadTimeDays: 7,
  leadTimeSource: "supplier_default",
};
const BOLT: SupplierTerms = {
  supplierId: "sup_bolt",
  supplierName: "Bolt Imports",
  currency: "EUR",
  vendorSku: null,
  moq: null,
  packSize: 6,
  supplierCost: "7.10",
  isPreferred: false,
  leadTimeDays: 13.5,
  leadTimeSource: "measured",
};

function facts(overrides: Partial<LineFacts> = {}): LineFacts {
  return {
    variant: {
      variantGid: "gid://shopify/ProductVariant/1",
      productGid: "gid://shopify/Product/1",
      productTitle: "Merlot",
      variantTitle: "750 ml",
      sku: "MER-750",
      barcode: null,
      vendor: "Acme",
      productType: "Wine",
      priceAmount: new Prisma.Decimal("19.99"),
      priceCurrencyCode: "USD",
      unitCost: null,
      unitCostCurrencyCode: null,
      tracked: true,
    },
    imageUrl: null,
    stock: { available: 10, onHand: 14, committed: 4, incoming: 5 },
    appIncoming: null,
    sales: { netUnits: 60, distinctOrders: 41, revenue: new Prisma.Decimal("1199.40") },
    abcClass: "A",
    rule: null,
    supplier: null,
    suppliers: [ACME, BOLT],
    ...overrides,
  };
}

/** A built row as the store reads it back: JSON detail, an id, not ordered. */
function stored(record: WorksheetLineRecord, overrides: Partial<WorksheetLine> = {}): WorksheetLine {
  return {
    ...(JSON.parse(JSON.stringify(record)) as WorksheetLine),
    id: "line-1",
    purchaseOrderId: null,
    purchaseOrderNumber: null,
    ...overrides,
  };
}

/** The supplier-dependent part of a row, for comparing two rows. */
function supplierPart(row: Record<string, unknown>) {
  const keys = [
    "supplierId", "supplierName", "supplierCostAmount", "supplierCostCurrencyCode", "vendorSku",
    "minimumOrderQuantity", "packSize", "stockStatus", "daysOfStock", "depletionDate",
    "leadTimeDays", "leadTimeSource", "reorderPoint", "reorderPointSource", "forecastDemand",
    "parityQuantity", "suggestedQuantity", "warningCodes", "detail",
  ];
  const part = JSON.parse(JSON.stringify(Object.fromEntries(keys.map((key) => [key, row[key]]))));
  // What the row was before the choice is bookkeeping, not a figure.
  delete part.detail.beforeChoice;
  return part;
}

describe("rowWithChosenSupplier", () => {
  it.each([
    ["the store default lead time", 5, null],
    ["the variant's own lead time", 5, 3],
    ["no lead time anywhere", null, null],
  ])("gives the row the worksheet would have made with that supplier, using %s", (_case, shop, ruleLead) => {
    const rule = {
      minimumQuantity: 4,
      shelfLimitQuantity: null,
      safetyStockQuantity: 2,
      reorderPointQuantity: null,
      leadTimeDays: ruleLead,
      leadTimeFromShopScope: false,
    };
    const none = buildWorksheetLine(context(shop), facts({ rule }));
    expect(none.supplierId).toBeNull();
    for (const terms of [ACME, BOLT]) {
      const expected = buildWorksheetLine(context(shop), facts({ rule, supplier: terms }));
      const result = rowWithChosenSupplier(WORKSHEET, stored(none), terms.supplierId);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(supplierPart(result.fields)).toEqual(supplierPart(expected));
      expect(result.fields.orderQuantity).toBe(expected.suggestedQuantity ?? 0);
    }
  });

  it("refigures the suggestion with the chosen supplier's minimum and pack size", () => {
    const none = buildWorksheetLine(context(null), facts());
    const acme = rowWithChosenSupplier(WORKSHEET, stored(none), ACME.supplierId);
    const bolt = rowWithChosenSupplier(WORKSHEET, stored(none), BOLT.supplierId);
    if (!acme.ok || !bolt.ok) throw new Error("expected both to be allowed");
    expect(acme.fields.suggestedQuantity! % 12).toBe(0);
    expect(acme.fields.suggestedQuantity!).toBeGreaterThanOrEqual(24);
    expect(bolt.fields.suggestedQuantity! % 6).toBe(0);
    expect(bolt.fields.leadTimeDays).toBe(14);
    expect(bolt.fields.leadTimeSource).toBe("SUPPLIER_MEASURED");
  });

  it("can change a chosen supplier again, to the row the other supplier would have made", () => {
    const rule = {
      minimumQuantity: null,
      shelfLimitQuantity: null,
      safetyStockQuantity: null,
      reorderPointQuantity: null,
      leadTimeDays: null,
      leadTimeFromShopScope: false,
    };
    const none = buildWorksheetLine(context(5), facts({ rule }));
    const first = rowWithChosenSupplier(WORKSHEET, stored(none), BOLT.supplierId);
    if (!first.ok) throw new Error("expected the first choice");
    const afterFirst = stored({ ...none, ...first.fields } as WorksheetLineRecord);
    const second = rowWithChosenSupplier(WORKSHEET, afterFirst, ACME.supplierId);
    const expected = buildWorksheetLine(context(5), facts({ rule, supplier: ACME }));
    expect(second.ok && supplierPart(second.fields)).toEqual(supplierPart(expected));
    // The store default lead time is still known after the first choice.
    expect(second.ok && second.fields.detail.beforeChoice).toEqual({
      leadTimeDays: 5,
      leadTimeSource: "SHOP_DEFAULT",
    });
  });

  it("offers the choice only for several suppliers with none preferred", () => {
    const none = stored(buildWorksheetLine(context(null), facts()));
    expect(supplierChoice(none)).toBe("AVAILABLE");
    expect(supplierChoice({ ...none, purchaseOrderId: "po-1" })).toBe("NONE");
    const preferred = stored(
      buildWorksheetLine(context(null), facts({ suppliers: [{ ...ACME, isPreferred: true }, BOLT] })),
    );
    expect(supplierChoice(preferred)).toBe("NONE");
    const single = stored(buildWorksheetLine(context(null), facts({ suppliers: [ACME] })));
    expect(supplierChoice(single)).toBe("NONE");
    // A worksheet made for one supplier sets it from the run: no form.
    expect(supplierChoice({ ...none, supplierId: ACME.supplierId })).toBe("NONE");
  });

  it("keeps a quantity the merchant typed", () => {
    const none = buildWorksheetLine(context(null), facts());
    const result = rowWithChosenSupplier(
      WORKSHEET,
      stored(none, { finalQuantity: 7, orderQuantity: 7 }),
      ACME.supplierId,
    );
    expect(result.ok && result.fields.orderQuantity).toBe(7);
  });

  it("uses the worksheet's own incoming source", () => {
    const settings = { ...SETTINGS, incomingSource: "APP_PURCHASE_ORDERS" as const };
    const incoming = { appIncoming: 9, onTransfers: 4 };
    const none = buildWorksheetLine(context(null, settings), facts(incoming));
    const expected = buildWorksheetLine(
      context(null, settings),
      facts({ ...incoming, supplier: ACME }),
    );
    expect(expected.incomingQuantity).toBe(9);
    expect(expected.detail.trace[0].text).toContain("5 on open ProPo purchase orders, 4 on ProPo transfers");
    const result = rowWithChosenSupplier({ ...WORKSHEET, settings }, stored(none), ACME.supplierId);
    expect(result.ok && supplierPart(result.fields)).toEqual(supplierPart(expected));
  });

  it("refuses an ordered row, a row with a supplier, an unknown supplier and an older worksheet", () => {
    const none = buildWorksheetLine(context(null), facts());
    expect(
      rowWithChosenSupplier(WORKSHEET, stored(none, { purchaseOrderId: "po-1" }), ACME.supplierId),
    ).toEqual({ ok: false, reason: "ALREADY_ORDERED" });
    const withAcme = buildWorksheetLine(context(null), facts({ supplier: ACME }));
    expect(rowWithChosenSupplier(WORKSHEET, stored(withAcme), BOLT.supplierId)).toEqual({
      ok: false,
      reason: "HAS_SUPPLIER",
    });
    expect(rowWithChosenSupplier(WORKSHEET, stored(none), "sup_other")).toEqual({
      ok: false,
      reason: "SUPPLIER_NOT_ON_ROW",
    });
    const old = stored(none);
    old.detail.suppliers = old.detail.suppliers.map((terms) => {
      const copy = { ...terms };
      delete copy.leadTimeSource;
      return copy;
    });
    expect(rowWithChosenSupplier(WORKSHEET, old, ACME.supplierId)).toEqual({
      ok: false,
      reason: "SAVED_BEFORE_CHOICE",
    });
  });
});
