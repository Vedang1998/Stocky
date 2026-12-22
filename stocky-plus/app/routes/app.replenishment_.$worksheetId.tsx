import { useState } from "react";
import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useLoaderData } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import {
  getShopEntitlements,
  requireCapabilityToRead,
  requireCapabilityToStart,
} from "../billing/entitlements.server";
import {
  LineDetailModal,
  type LineDetailContext,
} from "../components/replenishment/LineDetailModal";
import { WhyThisNumber } from "../components/replenishment/WhyThisNumber";
import { PlanRequiredBanner } from "../components/PlanRequiredBanner";
import { OrderPanel } from "../components/replenishment/OrderPanel";
import type { WorksheetActionResult } from "../components/replenishment/types";
import { ChangesLockedContext } from "../components/replenishment/changes-locked";
import { ColumnsModal } from "../components/replenishment/ColumnsModal";
import { LevelsBulkModal } from "../components/replenishment/LevelsBulkModal";
import { WorksheetTable } from "../components/replenishment/WorksheetTable";
import { WorksheetNotices } from "../components/replenishment/WorksheetNotices";
import {
  NoMatchingRows,
  WorksheetFilters,
  WorksheetPager,
} from "../components/replenishment/WorksheetViewControls";
import type { WorksheetLine } from "../lib/replenishment/worksheet/store.server";
import { worksheetViewSearch } from "../lib/replenishment/worksheet/view";
import { requirePurchasingContext } from "../services/purchasing/actor.server";
import {
  loadWorksheetScreen,
  requireWorksheet,
  worksheetAction,
} from "../services/replenishment/worksheet-page.server";
import { requireAdminTenant } from "../tenant/require-admin-tenant.server";

export const loader = async ({ request, params }: LoaderFunctionArgs) => {
  const { admin, tenant, db } = await requireAdminTenant({ request, params });
  const entitlements = await getShopEntitlements({ admin, db });
  requireCapabilityToRead(entitlements, "core.replenishment");
  const worksheet = await requireWorksheet(db, params.worksheetId);
  return loadWorksheetScreen({
    db,
    tenant,
    entitlements,
    worksheet,
    search: new URL(request.url).searchParams,
  });
};

export const action = async ({
  request,
  params,
}: ActionFunctionArgs): Promise<WorksheetActionResult> => {
  const context = await requirePurchasingContext({ request, params });
  const entitlements = await getShopEntitlements({ admin: context.admin, db: context.db });
  await requireCapabilityToStart(context.db, entitlements, "core.replenishment");
  const worksheet = await requireWorksheet(context.db, params.worksheetId);
  return worksheetAction({ ...context, entitlements, worksheet, form: await request.formData() });
};

const DETAIL_MODAL_ID = "worksheet-line-detail";
const COLUMNS_MODAL_ID = "worksheet-columns";
const LEVELS_MODAL_ID = "worksheet-levels";

function Metric({ label, value }: { label: string; value: number }) {
  return (
    <s-stack direction="block" gap="none">
      <s-text color="subdued">{label}</s-text>
      <s-text type="strong">{value.toLocaleString("en-US")}</s-text>
    </s-stack>
  );
}

function plural(count: number, one: string, many: string): string {
  return `${count.toLocaleString("en-US")} ${count === 1 ? one : many}`;
}

export default function Worksheet() {
  // Without an active plan, or over its limits, every action here is
  // refused, so its forms are disabled (R228-15); the worksheet stays
  // readable and exportable.
  const { locked } = useLoaderData<typeof loader>();
  return (
    <ChangesLockedContext.Provider value={locked}>
      <WorksheetPage />
    </ChangesLockedContext.Provider>
  );
}

function WorksheetPage() {
  const data = useLoaderData<typeof loader>();
  const {
    worksheet,
    summary,
    view,
    lines,
    matching,
    pageCount,
    totals,
    columns,
    smartForecast,
    locked,
    planEnded,
    overLimit,
  } = data;
  const [selected, setSelected] = useState<WorksheetLine | null>(null);

  const path = `/app/replenishment/${worksheet.id}`;
  const exportSearch = worksheetViewSearch(view, { page: 1 }).toString();

  // The open row follows the loaded page, so an edit shows up in the detail.
  const detailLine = selected
    ? (lines.find((line) => line.id === selected.id) ?? selected)
    : null;
  const detailContext: LineDetailContext = {
    worksheetId: worksheet.id,
    currencyCode: summary?.currencyCode ?? null,
    salesPeriod: summary?.salesPeriod ?? "",
    salesDays: summary?.salesDays ?? null,
    abcPeriod: summary?.abcPeriod ?? null,
    scope: { key: worksheet.scopeKey, name: worksheet.scope },
  };

  const excluded = summary?.excludedOrders;

  return (
    <s-page heading="Replenishment worksheet" inlineSize="large">
      <s-link slot="breadcrumb-actions" href="/app/replenishment">
        Replenishment
      </s-link>
      <s-button
        slot="secondary-actions"
        href={`${path}/export${exportSearch ? `?${exportSearch}` : ""}`}
        target="_blank"
      >
        Export CSV
      </s-button>
      <s-button slot="secondary-actions" href={`/app/replenishment?from=${worksheet.id}`}>
        Generate again
      </s-button>

      {locked && (
        <PlanRequiredBanner records="This worksheet" ended={planEnded} overLimit={overLimit} />
      )}

      <WorksheetNotices readable={worksheet.readable} summary={summary} />

      <s-section heading={`Generated ${worksheet.generatedAt}`}>
        <s-stack direction="block" gap="base">
          <s-stack direction="block" gap="small-200">
            <s-text>{worksheet.method}</s-text>
            <s-text color="subdued">
              {[
                `Stock: ${worksheet.scope}`,
                worksheet.selection,
                worksheet.incoming ? `Incoming: ${worksheet.incoming}` : "",
                worksheet.rounding,
              ]
                .filter(Boolean)
                .join(" · ")}
            </s-text>
            {summary && (
              <s-text color="subdued">
                {[
                  `Sales period: ${summary.salesPeriod}`,
                  excluded && excluded.test > 0
                    ? `${plural(excluded.test, "test order", "test orders")} left out`
                    : "",
                  excluded && excluded.cancelled > 0
                    ? `${plural(excluded.cancelled, "cancelled order", "cancelled orders")} left out`
                    : "",
                  summary.notStockedAtLocation > 0
                    ? `${plural(summary.notStockedAtLocation, "variant", "variants")} not stocked at this location left out`
                    : "",
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </s-text>
            )}
          </s-stack>
          <s-grid gridTemplateColumns="repeat(auto-fit, minmax(130px, 1fr))" gap="base">
            <Metric label="Variants" value={totals.variants} />
            <Metric label="Rows to order" value={totals.toOrder} />
            <Metric label="Units to order" value={totals.unitsToOrder} />
            <Metric label="Low or out of stock" value={totals.lowStock} />
            <Metric label="With warnings" value={totals.withWarnings} />
            <Metric label="Edited by you" value={totals.edited} />
            <Metric label="On purchase orders" value={totals.ordered} />
          </s-grid>
        </s-stack>
      </s-section>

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
              <WhyThisNumber lines={lines} detailModalId={DETAIL_MODAL_ID} onOpenDetail={setSelected} />
              <WorksheetTable
                lines={lines}
                columns={columns}
                currencyCode={summary?.currencyCode ?? null}
                salesDays={summary?.salesDays ?? null}
                smartForecast={smartForecast}
                view={view}
                path={path}
                detailModalId={DETAIL_MODAL_ID}
                onOpenDetail={setSelected}
              />
              <WorksheetPager view={view} path={path} matching={matching} pageCount={pageCount} />
            </>
          )}
        </s-stack>
      </s-section>

      <OrderPanel
        groups={data.orders.groups}
        linesWithoutSupplier={data.orders.linesWithoutSupplier}
        destination={data.destination}
        locations={data.locations}
      />

      <ColumnsModal key={columns.join(",")} id={COLUMNS_MODAL_ID} columns={columns} />

      <LevelsBulkModal
        // A new filter, search or count starts the dialog afresh, so an
        // earlier result never sits above a button for different rows.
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
