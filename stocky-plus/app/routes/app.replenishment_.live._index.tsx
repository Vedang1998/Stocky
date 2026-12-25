import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { Form, redirect, useActionData, useLoaderData, useNavigation } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import {
  getShopEntitlements,
  pagePlanLock,
  requireCapabilityToRead,
  requireCapabilityToStart,
} from "../billing/entitlements.server";
import { PlanRequiredBanner } from "../components/PlanRequiredBanner";
import { ChoiceFields, ForecastPicker, LIVE_PATH } from "../components/replenishment/LiveForecast";
import { BeforeForecastNotice } from "../components/replenishment/SalesImportNotice";
import { getReplenishmentDefaults } from "../lib/replenishment/settings.server";
import { SHOP_SCOPE } from "../lib/replenishment/scope";
import { describeMethod } from "../lib/replenishment/worksheet/describe";
import {
  forecastSettings,
  newestForecast,
  parseLiveChoice,
  STORE_DETAILS_MISSING,
} from "../lib/replenishment/worksheet/live";
import { runLiveForecast } from "../lib/replenishment/worksheet/live.server";
import { loadSetupOptions } from "../lib/replenishment/worksheet/options.server";
import { purchasingSources } from "../lib/replenishment/worksheet/purchasing.server";
import { listWorksheets } from "../lib/replenishment/worksheet/store.server";
import { readOrderHistoryStatus } from "../sync/sync-status.server";
import { readShopReportingProfile } from "../tenant/bootstrap.server";
import { requireAdminTenant } from "../tenant/require-admin-tenant.server";

/**
 * The replenishment table's way in: it opens the newest forecast for the
 * chosen location and products, and when there is none it offers to run one
 * with the shop's default settings.
 */
export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin, tenant, db } = await requireAdminTenant({ request });
  const entitlements = await getShopEntitlements({ admin, db });
  requireCapabilityToRead(entitlements, "core.replenishment");

  const url = new URL(request.url);
  const requested = parseLiveChoice(url.searchParams);
  const worksheets = await listWorksheets(db);
  const newest = newestForecast(worksheets, requested);
  // Shopify opens the page with parameters the next request needs to sign in;
  // a redirect that drops them leaves the admin's frame blank.
  if (newest) throw redirect(`${LIVE_PATH}/${newest.id}${url.search}`);

  const choice = requested ?? { scopeKey: SHOP_SCOPE, supplierId: null, vendor: null };
  const [defaults, options, suppliers, profile, access, orderHistory] = await Promise.all([
    getReplenishmentDefaults(db),
    loadSetupOptions(db),
    purchasingSources.listSuppliers(db),
    readShopReportingProfile(tenant),
    pagePlanLock(db, entitlements),
    readOrderHistoryStatus(tenant),
  ]);
  const settings = forecastSettings(null, defaults, choice);
  return {
    ...access,
    choice,
    method: settings ? describeMethod(settings.params) : null,
    locations: options.locations,
    vendors: options.vendors,
    suppliers: suppliers.map((supplier) => ({ id: supplier.id, name: supplier.name })),
    orderHistory,
    storeDetailsMissing: !profile.ianaTimezone || !profile.currencyCode,
    hasForecasts: worksheets.length > 0,
  };
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { admin, tenant, db } = await requireAdminTenant({ request });
  await requireCapabilityToStart(
    db,
    await getShopEntitlements({ admin, db }),
    "core.replenishment",
  );
  const result = await runLiveForecast(db, tenant, await request.formData(), null);
  if (result.ok) return redirect(`${LIVE_PATH}/${result.worksheetId}`);
  return result;
};

export default function LiveReplenishmentStart() {
  const data = useLoaderData<typeof loader>();
  const { locked, planEnded, overLimit } = data;
  const result = useActionData<typeof action>();
  const navigation = useNavigation();
  const running = navigation.state !== "idle" && navigation.formMethod === "POST";

  return (
    <s-page heading="Replenishment" inlineSize="large">
      <s-button slot="secondary-actions" href="/app/replenishment/settings">
        Settings
      </s-button>
      {locked && (
        <PlanRequiredBanner records="Your forecasts" ended={planEnded} overLimit={overLimit} />
      )}
      {data.storeDetailsMissing && (
        <s-banner tone="warning" heading="Store details are still syncing">
          <s-paragraph>{STORE_DETAILS_MISSING}</s-paragraph>
        </s-banner>
      )}
      <BeforeForecastNotice orderHistory={data.orderHistory} />
      {result && !result.ok && (
        <s-banner tone="critical" heading="No forecast was made">
          <s-paragraph>{result.message}</s-paragraph>
        </s-banner>
      )}

      <s-section>
        <ForecastPicker
          choice={data.choice}
          locations={data.locations}
          suppliers={data.suppliers}
          vendors={data.vendors}
        />
      </s-section>

      <s-section
        heading={data.hasForecasts ? "No forecast for this choice yet" : "See what to reorder"}
      >
        <s-stack direction="block" gap="base">
          <s-paragraph>
            A forecast reads your sales, stock and incoming orders and suggests how much of each
            variant to order, with the steps behind every number.
          </s-paragraph>
          {data.method ? (
            <s-text color="subdued">
              It uses your default settings: {data.method}. You can change them in Settings.
            </s-text>
          ) : (
            <s-text color="subdued">
              Your default method is a target stock level with no target saved. Set one in Settings
              first.
            </s-text>
          )}
          <Form method="post">
            <ChoiceFields choice={data.choice} />
            <s-button
              type="submit"
              variant="primary"
              {...(data.storeDetailsMissing || locked || !data.method ? { disabled: true } : {})}
              {...(running ? { loading: true } : {})}
            >
              Run forecast
            </s-button>
          </Form>
          <s-text color="subdued">
            Need other dates or rules for one run?{" "}
            <s-link href="/app/replenishment">Build a custom worksheet</s-link>.
          </s-text>
        </s-stack>
      </s-section>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
