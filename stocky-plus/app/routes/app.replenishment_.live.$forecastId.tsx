import { useRef, useState } from "react";
import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { redirect, useActionData, useLoaderData, useNavigation, useSubmit } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import {
  getShopEntitlements,
  requireCapabilityToRead,
  requireCapabilityToStart,
} from "../billing/entitlements.server";
import { PlanRequiredBanner } from "../components/PlanRequiredBanner";
import { ChangesLockedContext } from "../components/replenishment/changes-locked";
import { ColumnsModal } from "../components/replenishment/ColumnsModal";
import { LevelsBulkModal } from "../components/replenishment/LevelsBulkModal";
import { LineDetailModal, lineDetailContext } from "../components/replenishment/LineDetailModal";
import {
  ForecastPicker,
  LIVE_PATH,
  TICK_FIELD,
  TickedOrderBar,
} from "../components/replenishment/LiveForecast";
import { quantity } from "../components/replenishment/format";
import { Metric } from "../components/replenishment/Metric";
import { OrderPanel } from "../components/replenishment/OrderPanel";
import { PhoneRows } from "../components/replenishment/PhoneRows";
import type { WorksheetActionResult } from "../components/replenishment/types";
import { SalesImportNotice } from "../components/replenishment/SalesImportNotice";
import { WhyThisNumber } from "../components/replenishment/WhyThisNumber";
import {
  MostlyOnlineWarning,
  SalesCounted,
  WholeStoreSalesWarning,
  WorksheetNotices,
} from "../components/replenishment/WorksheetNotices";
import { WorksheetTable } from "../components/replenishment/WorksheetTable";
import {
  NoMatchingRows,
  WorksheetFilters,
  WorksheetPager,
} from "../components/replenishment/WorksheetViewControls";
import { localDateOf } from "../lib/analytics/shop-calendar";
import {
  choiceOf,
  forecastAge,
  newestForecast,
  type LiveChoice,
} from "../lib/replenishment/worksheet/live";
import {
  runLiveForecast,
  type RunForecastResult,
} from "../lib/replenishment/worksheet/live.server";
import { loadSetupOptions } from "../lib/replenishment/worksheet/options.server";
import {
  loadWorksheetScreen,
  requireWorksheet,
  worksheetAction,
} from "../services/replenishment/worksheet-page.server";
import {
  getOpenOrderNumbers,
  purchasingSources,
} from "../lib/replenishment/worksheet/purchasing.server";
import {
  getWorksheet,
  listWorksheets,
  type WorksheetLine,
} from "../lib/replenishment/worksheet/store.server";
import { worksheetViewSearch } from "../lib/replenishment/worksheet/view";
import { requirePurchasingContext } from "../services/purchasing/actor.server";
import { requireAdminTenant } from "../tenant/require-admin-tenant.server";

const TABS = ["product", "supplier"] as const;
type Tab = (typeof TABS)[number];

/**
 * The replenishment table: one forecast shown as a full-width table to order
 * from, by product or by supplier, with its age and a button to run it again.
 */
export const loader = async ({ request, params }: LoaderFunctionArgs) => {
  const { admin, tenant, db } = await requireAdminTenant({ request, params });
  const entitlements = await getShopEntitlements({ admin, db });
  requireCapabilityToRead(entitlements, "core.replenishment");

  const url = new URL(request.url);
  // Forecasts are replaced as newer ones are run; an old link opens the newest.
  // The search keeps the parameters Shopify opened the page with.
  const worksheet = params.forecastId ? await getWorksheet(db, params.forecastId) : null;
  if (!worksheet) throw redirect(`${LIVE_PATH}${url.search}`);

  const loadingOptions = loadSetupOptions(db);
  const [screen, worksheets, options, suppliers] = await Promise.all([
    loadWorksheetScreen({
      db,
      tenant,
      entitlements,
      worksheet,
      search: url.searchParams,
      options: loadingOptions,
    }),
    listWorksheets(db),
    loadingOptions,
    purchasingSources.listSuppliers(db),
  ]);
  const choice = choiceOf(worksheet);
  const newest = choice ? newestForecast(worksheets, choice) : null;
  const openOrders = await getOpenOrderNumbers(
    db,
    screen.lines.map((line) => line.variantGid),
  );
  const tab: Tab = url.searchParams.get("tab") === "supplier" ? "supplier" : "product";

  return {
    ...screen,
    tab,
    openOrders,
    age: forecastAge(worksheet.asOfLocalDate, localDateOf(new Date(), worksheet.timeZone)),
    newerForecastId: newest && newest.id !== worksheet.id ? newest.id : null,
    picker: {
      // From a forecast with its own filters, a new location means all its products.
      choice: choice ?? { scopeKey: worksheet.scopeKey, supplierId: null, vendor: null },
      ownProducts: choice == null,
      locations: options.locations,
      vendors: options.vendors,
      suppliers: suppliers.map((supplier) => ({ id: supplier.id, name: supplier.name })),
    },
  };
};

type RunForecastFailure = Extract<RunForecastResult, { ok: false }> & { intent: "runForecast" };

export const action = async ({
  request,
  params,
}: ActionFunctionArgs): Promise<WorksheetActionResult | RunForecastFailure | Response> => {
  const context = await requirePurchasingContext({ request, params });
  const entitlements = await getShopEntitlements({ admin: context.admin, db: context.db });
  await requireCapabilityToStart(context.db, entitlements, "core.replenishment");
  const worksheet = await requireWorksheet(context.db, params.forecastId);
  const form = await request.formData();

  if (form.get("intent") === "runForecast") {
    const result = await runLiveForecast(context.db, context.tenant, form, worksheet.settings);
    if (result.ok) return redirect(`${LIVE_PATH}/${result.worksheetId}`);
    return { intent: "runForecast", ...result };
  }
  return worksheetAction({ ...context, worksheet, form });
};

const DETAIL_MODAL_ID = "live-line-detail";
const COLUMNS_MODAL_ID = "live-columns";
const LEVELS_MODAL_ID = "live-levels";

/** Desktop table from this width up; a card per variant below it. */
const WIDE = "@container (inline-size >= 600px)";

function TabButtons({ tab, path, suppliers }: { tab: Tab; path: string; suppliers: number }) {
  const labels: Record<Tab, string> = {
    product: "By product",
    supplier: suppliers > 0 ? `By supplier (${suppliers})` : "By supplier",
  };
  return (
    <s-stack direction="inline" gap="small-200">
      {TABS.map((value) => (
        <s-button
          key={value}
          href={value === "product" ? path : `${path}?tab=${value}`}
          variant={value === tab ? "secondary" : "tertiary"}
          accessibilityLabel={value === tab ? `${labels[value]}, shown` : labels[value]}
        >
          {labels[value]}
        </s-button>
      ))}
    </s-stack>
  );
}

export default function LiveReplenishment() {
  const { locked } = useLoaderData<typeof loader>();
  return (
    <ChangesLockedContext.Provider value={locked}>
      <LiveReplenishmentPage />
    </ChangesLockedContext.Provider>
  );
}

function LiveReplenishmentPage() {
  const data = useLoaderData<typeof loader>();
  const result = useActionData<typeof action>();
  const navigation = useNavigation();
  const submit = useSubmit();
  const ticks = useRef<HTMLFormElement>(null);
  const [selected, setSelected] = useState<WorksheetLine | null>(null);
  const { worksheet, summary, view, lines, matching, pageCount, totals, columns, age } = data;
  const { locked, planEnded, overLimit } = data;

  const path = `${LIVE_PATH}/${worksheet.id}`;
  const exportSearch = worksheetViewSearch(view, { page: 1 }).toString();
  const running =
    navigation.state !== "idle" && navigation.formData?.get("intent") === "runForecast";
  const runError = result && "intent" in result && result.intent === "runForecast" ? result : null;
  const runForecast = () => submit({ intent: "runForecast" }, { method: "post" });

  const detailLine = selected ? (lines.find((line) => line.id === selected.id) ?? selected) : null;
  const detailContext = lineDetailContext(worksheet, summary);
  const choice: LiveChoice = data.picker.choice;

  return (
    <s-page heading="Replenishment" inlineSize="large">
      <s-button
        slot="primary-action"
        variant="primary"
        {...(locked ? { disabled: true } : {})}
        {...(running ? { loading: true } : {})}
        onClick={runForecast}
      >
        Run forecast
      </s-button>
      <s-button
        slot="secondary-actions"
        href={`/app/replenishment/${worksheet.id}/export${exportSearch ? `?${exportSearch}` : ""}`}
        target="_blank"
      >
        Export CSV
      </s-button>
      <s-button slot="secondary-actions" href="/app/replenishment/settings">
        Settings
      </s-button>
      <s-button slot="secondary-actions" href={`/app/replenishment?from=${worksheet.id}`}>
        Custom worksheet
      </s-button>

      {locked && (
        <PlanRequiredBanner records="Your forecasts" ended={planEnded} overLimit={overLimit} />
      )}
      {runError && (
        <s-banner tone="critical" heading="No forecast was made">
          <s-paragraph>{runError.message}</s-paragraph>
        </s-banner>
      )}
      {data.newerForecastId ? (
        <s-banner tone="info" heading="A newer forecast exists">
          <s-paragraph>
            This one was run {worksheet.generatedAt}.{" "}
            <s-link href={`${LIVE_PATH}/${data.newerForecastId}`}>Open the newest forecast</s-link>
          </s-paragraph>
        </s-banner>
      ) : (
        age.stale && (
          <s-banner tone="warning" heading={`This forecast is from ${age.label}`}>
            <s-paragraph>
              Sales, stock and incoming orders have changed since {worksheet.generatedAt}. Run the
              forecast again before ordering.
            </s-paragraph>
          </s-banner>
        )
      )}
      <SalesImportNotice state={data.salesImport} />
      <WorksheetNotices readable={worksheet.readable} summary={summary} />
      {worksheet.usesSales && worksheet.salesFrom === "WHOLE_STORE" && (
        <WholeStoreSalesWarning location={worksheet.scope} />
      )}
      {worksheet.usesSales && worksheet.salesFrom === "LOCATION" && (
        <MostlyOnlineWarning location={worksheet.scope} summary={summary} />
      )}

      <s-section>
        <s-stack direction="block" gap="base">
          <ForecastPicker
            choice={choice}
            locations={data.picker.locations}
            suppliers={data.picker.suppliers}
            vendors={data.picker.vendors}
            ownProducts={data.picker.ownProducts}
          />
          <s-stack direction="block" gap="small-200">
            <s-stack direction="inline" gap="small-200" alignItems="center">
              <s-text type="strong">Updated {worksheet.generatedAt}</s-text>
              <s-badge tone={age.stale ? "warning" : "success"}>{age.badge}</s-badge>
            </s-stack>
            <s-text color="subdued">
              {[
                worksheet.method,
                worksheet.selection,
                worksheet.incoming && `Incoming: ${worksheet.incoming}`,
                worksheet.rounding,
              ]
                .filter(Boolean)
                .join(" · ")}
            </s-text>
            <SalesCounted summary={summary} salesFrom={worksheet.salesFrom} />
          </s-stack>
          {totals && (
            <s-grid gridTemplateColumns="repeat(auto-fit, minmax(120px, 1fr))" gap="base">
              <Metric label="To order" value={quantity(totals.toOrder)} />
              <Metric label="Units to order" value={quantity(totals.unitsToOrder)} />
              <Metric label="Low or out of stock" value={quantity(totals.lowStock)} />
              <Metric label="On purchase orders" value={quantity(totals.ordered)} />
            </s-grid>
          )}
        </s-stack>
      </s-section>

      <TabButtons tab={data.tab} path={path} suppliers={data.orders.groups.length} />

      {data.tab === "supplier" ? (
        <OrderPanel
          key={worksheet.id}
          groups={data.orders.groups}
          linesWithoutSupplier={data.orders.linesWithoutSupplier}
          destination={data.destination}
          locations={data.locations}
          lowQuantities={data.lowQuantities}
        />
      ) : (
        <s-section heading="Variants">
          <s-stack direction="block" gap="base">
            <WorksheetFilters
              view={view}
              path={path}
              columnsModalId={COLUMNS_MODAL_ID}
              levelsModalId={LEVELS_MODAL_ID}
            />
            {lines.length === 0 ? (
              <NoMatchingRows view={view} path={path} />
            ) : (
              <>
                <WhyThisNumber
                  lines={lines}
                  detailModalId={DETAIL_MODAL_ID}
                  onOpenDetail={setSelected}
                />
                <TickedOrderBar
                  key={worksheet.id}
                  ticks={ticks}
                  destination={data.destination}
                  locations={data.locations}
                  lowQuantities={data.lowQuantities}
                  rowsKey={lines
                    .map((line) => `${line.id}:${line.purchaseOrderId ?? ""}:${line.orderQuantity}`)
                    .join(",")}
                />
                <form ref={ticks} onSubmit={(event) => event.preventDefault()}>
                  <s-query-container>
                    <s-box display={`${WIDE} auto, none`}>
                      <WorksheetTable
                        lines={lines}
                        columns={columns}
                        currencyCode={summary?.currencyCode ?? null}
                        salesDays={summary?.salesDays ?? null}
                        smartForecast={data.smartForecast}
                        view={view}
                        path={path}
                        detailModalId={DETAIL_MODAL_ID}
                        onOpenDetail={setSelected}
                        tickName={TICK_FIELD}
                        openOrders={data.openOrders}
                      />
                    </s-box>
                    <s-box display={`${WIDE} none, auto`}>
                      <PhoneRows
                        lines={lines}
                        tickName={TICK_FIELD}
                        openOrders={data.openOrders}
                        detailModalId={DETAIL_MODAL_ID}
                        onOpenDetail={setSelected}
                      />
                    </s-box>
                  </s-query-container>
                </form>
                <WorksheetPager view={view} path={path} matching={matching} pageCount={pageCount} />
              </>
            )}
          </s-stack>
        </s-section>
      )}

      <ColumnsModal key={columns.join(",")} id={COLUMNS_MODAL_ID} columns={columns} />
      <LevelsBulkModal
        key={`${view.show}|${view.query}|${matching}`}
        id={LEVELS_MODAL_ID}
        matching={matching}
        scopeName={worksheet.scope}
        show={view.show}
        query={view.query}
      />
      <LineDetailModal
        id={DETAIL_MODAL_ID}
        line={detailLine}
        context={detailContext}
        previewDefaults={data.previewDefaults}
      />
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
