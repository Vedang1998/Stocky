/**
 * The replenishment table opens on the newest forecast for what the merchant
 * is looking at (a location, and all products or one supplier or vendor) and
 * re-runs it with one button. A forecast is a saved worksheet: these helpers
 * pick which one to show, how old it is, and the settings a re-run uses.
 */
import { daysBetween, type LocalDate } from "../local-date";
import { isScopeKey, SHOP_SCOPE } from "../scope";
import type { MethodParameters, SalesFrom } from "../types";
import type { SetupDefaults, WorksheetSettings } from "./settings";

export const STORE_DETAILS_MISSING =
  "Your store's time zone and currency have not synced from Shopify yet. Forecasts need both to read sales by day. Try again in a few minutes.";

const MAX_CHOICE_LENGTH = 255;

/** Whose stock and which products a forecast covers. */
export type LiveChoice = {
  scopeKey: string;
  supplierId: string | null;
  vendor: string | null;
};

type ForecastHeader = {
  id: string;
  scopeKey: string;
  settings: WorksheetSettings | null;
};

function textParam(search: URLSearchParams, name: string): string | null {
  const value = search.get(name)?.trim() ?? "";
  return value !== "" && value.length <= MAX_CHOICE_LENGTH ? value : null;
}

/**
 * The choice named in the URL, or null when it names none, in which case the
 * newest forecast of any kind is shown. A supplier wins over a vendor.
 */
export function parseLiveChoice(search: URLSearchParams): LiveChoice | null {
  const scope = textParam(search, "scope");
  const supplierId = textParam(search, "supplier");
  const vendor = supplierId ? null : textParam(search, "vendor");
  if (!scope && !supplierId && !vendor) return null;
  return {
    scopeKey: scope && isScopeKey(scope) ? scope : SHOP_SCOPE,
    supplierId,
    vendor,
  };
}

/** Always names the location: an empty search means nothing was chosen. */
export function liveChoiceSearch(choice: LiveChoice): URLSearchParams {
  const search = new URLSearchParams({ scope: choice.scopeKey });
  if (choice.supplierId) search.set("supplier", choice.supplierId);
  else if (choice.vendor) search.set("vendor", choice.vendor);
  return search;
}

/**
 * The choice a forecast answers. Null when its settings can't be read, or
 * when it covers fewer products than a choice names: a product type, or one
 * vendor's products from one supplier.
 */
export function choiceOf(header: ForecastHeader): LiveChoice | null {
  const selection = header.settings?.selection;
  if (!selection || selection.productType || (selection.supplierId && selection.vendor)) {
    return null;
  }
  return {
    scopeKey: header.scopeKey,
    supplierId: selection.supplierId,
    vendor: selection.vendor,
  };
}

function sameChoice(a: LiveChoice, b: LiveChoice): boolean {
  return a.scopeKey === b.scopeKey && a.supplierId === b.supplierId && a.vendor === b.vendor;
}

/** The newest forecast for a choice, or the newest of all; headers come newest first. */
export function newestForecast<T extends ForecastHeader>(
  headers: readonly T[],
  choice: LiveChoice | null,
): T | null {
  if (!choice) return headers[0] ?? null;
  return (
    headers.find((header) => {
      const own = choiceOf(header);
      return own != null && sameChoice(own, choice);
    }) ?? null
  );
}

function paramsFromDefaults(defaults: SetupDefaults): MethodParameters | null {
  switch (defaults.defaultMethod) {
    case "LAST_X_DAYS":
      return {
        method: "LAST_X_DAYS",
        sampleDays: defaults.sampleDays,
        suggestDays: defaults.suggestDays,
      };
    case "SAME_PERIOD_LAST_YEAR":
      return {
        method: "SAME_PERIOD_LAST_YEAR",
        suggestDays: defaults.suggestDays,
      };
    case "TARGET_STOCK_LEVEL":
      return defaults.targetQuantity == null
        ? null
        : {
            method: "TARGET_STOCK_LEVEL",
            targetQuantity: defaults.targetQuantity,
          };
    case "FILL_SHELVES":
    case "FILL_SHELVES_IF_BELOW_MIN":
      return { method: defaults.defaultMethod };
  }
}

/**
 * What "Run forecast" runs: the shown forecast's method, periods, incoming
 * stock and supplier rules, or the shop's saved defaults when there is none,
 * for the chosen location and products. Null when the defaults are not
 * complete enough to run (a target stock level without a target).
 */
export function forecastSettings(
  base: WorksheetSettings | null,
  defaults: SetupDefaults,
  choice: LiveChoice,
  /** What a first forecast for a location counts. */
  firstSalesFrom: SalesFrom = "LOCATION",
): WorksheetSettings | null {
  const selection = {
    vendor: choice.supplierId ? null : choice.vendor,
    productType: null,
    supplierId: choice.supplierId,
  };
  // A location's own choice of sales stays with it; another location starts anew.
  const salesFrom =
    choice.scopeKey === SHOP_SCOPE
      ? undefined
      : base?.scopeKey === choice.scopeKey
        ? base.salesFrom
        : firstSalesFrom;
  if (base) return { ...base, scopeKey: choice.scopeKey, salesFrom, selection };
  const params = paramsFromDefaults(defaults);
  if (!params) return null;
  return {
    params,
    scopeKey: choice.scopeKey,
    salesFrom,
    incomingSource: defaults.incomingSource,
    rounding: {
      applyMinimumOrderQuantity: defaults.applyMinimumOrderQuantity,
      roundUpToPackSize: defaults.roundUpToPackSize,
    },
    selection,
  };
}

export type ForecastAge = { label: string; badge: string; stale: boolean };

/**
 * How old a forecast is in the shop's days. A forecast from an earlier day
 * misses that day's sales and stock changes, so it is marked out of date.
 */
export function forecastAge(asOf: LocalDate, today: LocalDate): ForecastAge {
  const days = Math.max(0, daysBetween(asOf, today));
  const label = days === 0 ? "today" : days === 1 ? "yesterday" : `${days} days ago`;
  const badge = label.charAt(0).toUpperCase() + label.slice(1);
  return { label, badge, stale: days > 0 };
}
