/**
 * The worksheet screen's data and forms, shared by the worksheet page and the
 * replenishment table, which shows the newest worksheet in its own layout.
 */
import { pagePlanLock } from "../../billing/entitlements.server";
import type {
  PreviewFormValues,
  WorksheetActionResult,
} from "../../components/replenishment/types";
import { plural } from "../../components/replenishment/format";
import { AnalyticsPrerequisiteError } from "../../lib/analytics/errors";
import { localDateOf } from "../../lib/analytics/shop-calendar";
import {
  applyRuleChanges,
  parseRuleChangesForm,
  ReplenishmentRuleError,
} from "../../lib/replenishment/rules.server";
import { isTransactionAbandoned } from "../../lib/replenishment/db-errors.server";
import { salesImportOf, suggestsFromSales } from "../../lib/replenishment/sales-import";
import { SHOP_SCOPE } from "../../lib/replenishment/scope";
import {
  getReplenishmentDefaults,
  getWorksheetColumns,
  saveWorksheetColumns,
} from "../../lib/replenishment/settings.server";
import {
  MAX_QUANTITY,
  PARITY_METHOD_LABELS,
  SALES_BASED_METHODS,
} from "../../lib/replenishment/types";
import {
  describeIncoming,
  describeMethod,
  describeSelection,
  formatInstant,
  formatLocalDate,
} from "../../lib/replenishment/worksheet/describe";
import { WorksheetError } from "../../lib/replenishment/worksheet/generate.server";
import {
  loadSetupOptions,
  type SetupOptions,
} from "../../lib/replenishment/worksheet/options.server";
import {
  createDraftOrders,
  getOrderGroups,
  loadPendingSelection,
  type OrderSelection,
} from "../../lib/replenishment/worksheet/orders.server";
import { previewLineSuggestion } from "../../lib/replenishment/worksheet/preview.server";
import {
  draftOrderPort,
  purchasingSources,
} from "../../lib/replenishment/worksheet/purchasing.server";
import {
  parseMethodParameters,
  setupFormFromSettings,
} from "../../lib/replenishment/worksheet/settings";
import {
  getWorksheet,
  getWorksheetLine,
  getWorksheetTotals,
  listViewVariantGids,
  loadWorksheetPage,
  setFinalQuantity,
  chooseLineSupplier,
  WorksheetEditError,
  type WorksheetHeader,
} from "../../lib/replenishment/worksheet/store.server";
import { parseWorksheetView, WORKSHEET_SHOW } from "../../lib/replenishment/worksheet/view";
import { PurchasingError } from "../purchasing/errors";
import { readShopReportingProfile } from "../../tenant/bootstrap.server";
import { smartForecastColumn } from "../../lib/smart-forecast/worksheet.server";
import { readOrderHistoryStatus } from "../../sync/sync-status.server";
import type { TenantDb } from "../../tenant/tenant-db.server";
import type { ShopEntitlements } from "../../billing/entitlements";
import type { PurchasingContext } from "../purchasing/actor.server";
import type { TenantAuthority } from "../../tenant/authority.server";

const NOT_FOUND =
  "That worksheet no longer exists. It may have been deleted, or replaced by newer worksheets.";

export async function requireWorksheet(db: TenantDb, worksheetId: string | undefined) {
  const worksheet = worksheetId ? await getWorksheet(db, worksheetId) : null;
  if (!worksheet) {
    throw new Response(NOT_FOUND, {
      status: 404,
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    });
  }
  return worksheet;
}

function describeRounding(worksheet: WorksheetHeader): string {
  const rounding = worksheet.settings?.rounding;
  if (!rounding) return "";
  const rules = [
    rounding.applyMinimumOrderQuantity ? "raised to supplier minimums" : null,
    rounding.roundUpToPackSize ? "rounded up to full packs" : null,
  ].filter((rule): rule is string => rule != null);
  return rules.length > 0 ? `Suggestions ${rules.join(" and ")}` : "No supplier rules applied";
}

/**
 * Everything the worksheet screen shows for one worksheet: the rows of the
 * current view, totals, the order panel and the shop's options. The caller
 * has already checked the shop may read replenishment.
 */
export async function loadWorksheetScreen({
  db,
  tenant,
  entitlements,
  worksheet,
  search,
  options: loadingOptions,
}: {
  db: TenantDb;
  tenant: TenantAuthority;
  entitlements: ShopEntitlements;
  worksheet: WorksheetHeader;
  search: URLSearchParams;
  /** The shop's options, when the caller is already loading them. */
  options?: Promise<SetupOptions>;
}) {
  const view = parseWorksheetView(search);
  const selection = worksheet.settings?.selection ?? null;

  const [access, page, totals, orders, options, defaults, suppliers, columns, orderHistory] = await Promise.all([
    pagePlanLock(db, entitlements),
    loadWorksheetPage(db, worksheet.id, view),
    getWorksheetTotals(db, worksheet.id),
    getOrderGroups(db, worksheet.id),
    loadingOptions ?? loadSetupOptions(db),
    getReplenishmentDefaults(db),
    selection?.supplierId ? purchasingSources.listSuppliers(db) : [],
    getWorksheetColumns(db),
    readOrderHistoryStatus(tenant),
  ]);

  // Smart Forecast is read only for the rows on this page, and only when the
  // merchant chose its column; a failure shows in the column, not the page.
  const smartForecast = await smartForecastColumn(db, {
    shown: columns.includes("smartForecast"),
    entitlements,
    worksheet,
    rows: page.lines,
    readProfile: () => readShopReportingProfile(tenant),
  });

  const { summary, settings } = worksheet;
  const salesImport = salesImportOf(summary?.orderHistory, orderHistory);
  const scopeLocation = options.locations.find((location) => location.gid === worksheet.scopeKey);
  const previewDefaults: PreviewFormValues | null = settings
    ? (({ method, sampleDays, suggestDays, startDate, endDate, targetQuantity }) => ({
        method,
        sampleDays,
        suggestDays,
        startDate,
        endDate,
        targetQuantity,
      }))(setupFormFromSettings(settings, defaults))
    : null;

  return {
    ...access,
    columns,
    worksheet: {
      id: worksheet.id,
      generatedAt: formatInstant(worksheet.generatedAt, worksheet.timeZone),
      method: settings ? describeMethod(settings.params) : PARITY_METHOD_LABELS[worksheet.method],
      scope: worksheet.scopeName ?? "All locations together",
      scopeKey: worksheet.scopeKey,
      usesSales: SALES_BASED_METHODS.has(worksheet.method),
      /** Whose sales were counted, for one of several locations. */
      salesFrom:
        worksheet.scopeKey !== SHOP_SCOPE && options.locations.length > 1
          ? (settings?.salesFrom ?? "WHOLE_STORE")
          : null,
      selection: selection
        ? describeSelection(
            selection,
            selection.supplierId
              ? (suppliers.find((supplier) => supplier.id === selection.supplierId)?.name ??
                  "Removed supplier")
              : null,
          )
        : "",
      incoming: settings ? describeIncoming(settings.incomingSource, summary?.incomingNotCounted) : "",
      rounding: describeRounding(worksheet),
      readable: settings != null,
    },
    summary: summary && {
      currencyCode: summary.currencyCode,
      salesPeriod: `${formatLocalDate(summary.salesWindow.start)} to ${formatLocalDate(summary.salesWindow.end)}`,
      salesDays: summary.salesWindow.days,
      abcPeriod: summary.abcWindow
        ? `${formatLocalDate(summary.abcWindow.start)} to ${formatLocalDate(summary.abcWindow.end)}`
        : null,
      coverage: summary.coverage.kind,
      historyStart: summary.historyStartLocalDate
        ? formatLocalDate(summary.historyStartLocalDate)
        : null,
      netUnits: summary.netUnits ?? null,
      salesNotCounted: summary.salesNotCounted ?? null,
      notStockedAtLocation: summary.notStockedAtLocation,
      excludedOrders: summary.excludedOrders,
    },
    salesImport,
    /** The quantities to order may be too low, because they come from those sales. */
    lowQuantities: salesImport != null && suggestsFromSales(worksheet.method),
    view: { ...view, page: page.page },
    lines: page.lines,
    smartForecast,
    matching: page.matching,
    pageCount: page.pageCount,
    totals,
    orders,
    // A worksheet for one location delivers there; its orders can't go elsewhere.
    destination:
      worksheet.scopeKey === SHOP_SCOPE
        ? null
        : {
            gid: worksheet.scopeKey,
            name: scopeLocation?.name ?? worksheet.scopeName ?? "",
          },
    locations: options.locations,
    previewDefaults,
  };
}

const LEVELS_NOT_SAVED = "Levels were not saved. Try again.";
const LEVELS_VIEW_CHANGED =
  "The rows this would change are not the ones the dialog showed. Reload the page and try again.";

function field(form: FormData, name: string): string {
  const value = form.get(name);
  return typeof value === "string" ? value.trim() : "";
}

/** An empty quantity clears the merchant's number and returns to the suggestion. */
function parseQuantity(text: string): number | null | "invalid" {
  if (text === "") return null;
  if (!/^\d{1,8}$/.test(text)) return "invalid";
  return Number(text);
}

/**
 * One submitted form of the worksheet screen. The caller has already checked
 * the shop may change replenishment and that the worksheet is the shop's.
 */
export async function worksheetAction({
  admin,
  tenant,
  db,
  actor,
  worksheet,
  form,
}: PurchasingContext & {
  worksheet: WorksheetHeader;
  form: FormData;
}): Promise<WorksheetActionResult> {
  const intent = field(form, "intent");
  const lineId = field(form, "lineId");

  if (intent === "saveColumns") {
    const columns = await saveWorksheetColumns(db, form.getAll("column"));
    return { intent, ok: true, columns };
  }

  if (intent === "setLevels") {
    const parsed = parseRuleChangesForm(form);
    if (!parsed.ok) return { intent, ok: false, errors: parsed.errors };
    // The rows the merchant is looking at: the same filter and search as the
    // page. A bulk overwrite never falls back to "all rows": an unknown
    // filter, or a count that no longer matches what the dialog said, is
    // refused with nothing written.
    const show = field(form, "show");
    if (!(WORKSHEET_SHOW as readonly string[]).includes(show)) {
      return { intent, ok: false, errors: {}, message: LEVELS_VIEW_CHANGED };
    }
    const view = parseWorksheetView(new URLSearchParams({ show, q: field(form, "q") }));
    const variantGids = await listViewVariantGids(db, worksheet.id, view);
    if (field(form, "expectedCount") !== String(variantGids.length)) {
      return { intent, ok: false, errors: {}, message: LEVELS_VIEW_CHANGED };
    }
    try {
      const outcome = await applyRuleChanges(db, {
        variantGids,
        scopeKey: worksheet.scopeKey,
        changes: parsed.changes,
        byUserId: actor.type === "STAFF" ? actor.id : null,
      });
      return { intent, ok: true, variants: variantGids.length, outcome };
    } catch (error) {
      if (error instanceof ReplenishmentRuleError) {
        return { intent, ok: false, errors: {}, message: error.message };
      }
      if (isTransactionAbandoned(error)) {
        return { intent, ok: false, errors: {}, message: LEVELS_NOT_SAVED };
      }
      throw error;
    }
  }

  if (intent === "setQuantity") {
    const quantity = parseQuantity(field(form, "quantity"));
    if (quantity === "invalid") {
      return {
        intent,
        lineId,
        ok: false,
        message: `Enter a whole number from 0 to ${MAX_QUANTITY.toLocaleString("en-US")}.`,
      };
    }
    try {
      const saved = await setFinalQuantity(db, {
        worksheetId: worksheet.id,
        lineId,
        quantity,
      });
      return { intent, lineId, ok: true, ...saved };
    } catch (error) {
      if (error instanceof WorksheetEditError) {
        return { intent, lineId, ok: false, message: error.message };
      }
      throw error;
    }
  }

  if (intent === "chooseSupplier") {
    const supplierId = field(form, "supplierId");
    if (!supplierId || supplierId.length > 256) {
      return {
        intent,
        lineId,
        ok: false,
        message: "Choose a supplier for this row.",
      };
    }
    const active = await purchasingSources.listSuppliers(db);
    const chosen = await chooseLineSupplier(db, {
      worksheetId: worksheet.id,
      lineId,
      supplierId,
      activeSupplierIds: new Set(active.map((supplier) => supplier.id)),
    });
    return chosen.ok
      ? {
          intent,
          lineId,
          ok: true,
          supplierName: chosen.line.supplierName,
          orderQuantity: chosen.line.orderQuantity,
        }
      : { intent, lineId, ok: false, message: chosen.message };
  }

  if (intent === "preview") {
    const { settings, summary } = worksheet;
    if (!settings) {
      return {
        intent,
        lineId,
        ok: false,
        errors: {},
        message:
          "This worksheet was saved by another version of the app and can't be recalculated. Generate a new worksheet to try other periods.",
      };
    }
    const parsed = parseMethodParameters(form, worksheet.asOfLocalDate);
    if (!parsed.ok) return { intent, lineId, ok: false, errors: parsed.errors };
    const line = await getWorksheetLine(db, worksheet.id, lineId);
    if (!line) {
      return {
        intent,
        lineId,
        ok: false,
        errors: {},
        message: "That row is no longer on this worksheet.",
      };
    }
    try {
      const profile = await readShopReportingProfile(tenant);
      const suggestion = await previewLineSuggestion(db, {
        worksheet: {
          asOfLocalDate: worksheet.asOfLocalDate,
          timeZone: worksheet.timeZone,
          settings,
          currencyCode: summary?.currencyCode ?? profile.currencyCode,
        },
        line,
        params: parsed.params,
        installedAt: profile.installedAt,
      });
      return { intent, lineId, ok: true, suggestion };
    } catch (error) {
      if (error instanceof AnalyticsPrerequisiteError) {
        return {
          intent,
          lineId,
          ok: false,
          errors: {},
          message:
            "Your store's time zone and currency have not synced from Shopify yet. Try again in a few minutes.",
        };
      }
      throw error;
    }
  }

  if (intent === "createOrders") {
    // Ticked rows when the merchant ticked any; otherwise whole suppliers.
    const values = (name: string) =>
      form
        .getAll(name)
        .filter((value): value is string => typeof value === "string" && value !== "");
    const lineIds = values("orderLineId");
    const orderSelection: OrderSelection =
      lineIds.length > 0
        ? { kind: "lines", lineIds }
        : { kind: "suppliers", supplierIds: values("supplierId") };
    const now = new Date();
    try {
      const port = draftOrderPort(db, {
        actor,
        admin,
        today: localDateOf(now, worksheet.timeZone),
      });
      const selection = await loadPendingSelection(db, worksheet.id, orderSelection);
      if (selection.withoutSupplier > 0) {
        return {
          intent,
          ok: false,
          message: `${plural(selection.withoutSupplier, "ticked row has", "ticked rows have")} no supplier. If a row's details list several suppliers, choose one there. Otherwise add the variant to a supplier and run the forecast again, or untick ${selection.withoutSupplier === 1 ? "it" : "them"} to order the rest.`,
        };
      }
      const orders = await createDraftOrders(db, port, {
        worksheet: { id: worksheet.id, scopeKey: worksheet.scopeKey },
        selection,
        locationGid: field(form, "locationGid") || null,
      });
      return { intent, ok: true, orders };
    } catch (error) {
      if (error instanceof WorksheetError || error instanceof PurchasingError) {
        return { intent, ok: false, message: error.message };
      }
      throw error;
    }
  }

  throw new Response("Unknown action.", {
    status: 400,
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  });
}
