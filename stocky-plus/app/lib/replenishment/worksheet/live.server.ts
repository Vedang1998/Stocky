/**
 * "Run forecast" on the replenishment table: a new worksheet for the chosen
 * location and products, with the shown forecast's settings or the shop's
 * defaults. Problems the merchant can fix come back as a message.
 */
import type { TenantAuthority } from "../../../tenant/authority.server";
import { readShopReportingProfile } from "../../../tenant/bootstrap.server";
import type { TenantDb } from "../../../tenant/tenant-db.server";
import { AnalyticsPrerequisiteError, requireShopCurrency } from "../../analytics/errors";
import { requireShopTimeZone } from "../../analytics/shop-calendar";
import { SHOP_SCOPE } from "../scope";
import { getReplenishmentDefaults } from "../settings.server";
import { generateWorksheet, WorksheetError } from "./generate.server";
import { MAX_WORKSHEET_VARIANTS } from "./limits";
import { forecastSettings, parseLiveChoice, STORE_DETAILS_MISSING } from "./live";
import { purchasingSources } from "./purchasing.server";
import type { WorksheetSettings } from "./settings";

const DEFAULTS_INCOMPLETE =
  "Your default method is a target stock level, but no target is saved. Set one in Settings, then run the forecast.";

export type RunForecastResult = { ok: true; worksheetId: string } | { ok: false; message: string };

/**
 * Runs a forecast for the location and products named in the form. With
 * none named and a forecast shown, that forecast is re-run exactly as it was
 * set up, product type filter included.
 */
export async function runLiveForecast(
  db: TenantDb,
  tenant: TenantAuthority,
  form: FormData,
  base: WorksheetSettings | null,
  now: Date = new Date(),
): Promise<RunForecastResult> {
  const fields = new URLSearchParams();
  for (const name of ["scope", "supplier", "vendor"]) {
    const value = form.get(name);
    if (typeof value === "string") fields.set(name, value);
  }
  const choice = parseLiveChoice(fields);

  const [defaults, profile, activeLocations] = await Promise.all([
    getReplenishmentDefaults(db),
    readShopReportingProfile(tenant),
    db.shopifyLocationFact.count({ where: { existenceState: "LIVE", isActive: true } }),
  ]);
  const settings =
    !choice && base
      ? base
      : forecastSettings(
          base,
          defaults,
          choice ?? { scopeKey: SHOP_SCOPE, supplierId: null, vendor: null },
          // The only location ships the online orders too.
          activeLocations > 1 ? "LOCATION" : "WHOLE_STORE",
        );
  if (!settings) return { ok: false, message: DEFAULTS_INCOMPLETE };

  try {
    const worksheet = await generateWorksheet(db, purchasingSources, {
      settings,
      shop: {
        timeZone: requireShopTimeZone(profile.ianaTimezone),
        currencyCode: requireShopCurrency(profile.currencyCode),
        installedAt: profile.installedAt,
      },
      defaults,
      now,
    });
    return { ok: true, worksheetId: worksheet.id };
  } catch (error) {
    if (error instanceof WorksheetError) {
      return error.code === "too_many_variants"
        ? {
            ok: false,
            message: `These products have more than ${MAX_WORKSHEET_VARIANTS.toLocaleString("en-US")} variants, more than one forecast can hold, so no forecast was made. Choose one supplier or vendor under Products and run the forecast for each in turn.`,
          }
        : { ok: false, message: error.message };
    }
    if (error instanceof AnalyticsPrerequisiteError) {
      return { ok: false, message: STORE_DETAILS_MISSING };
    }
    throw error;
  }
}
