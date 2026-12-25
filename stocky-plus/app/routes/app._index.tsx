import type {
  ActionFunctionArgs,
  HeadersFunction,
  LoaderFunctionArgs,
} from "react-router";
import { useLoaderData, useNavigation } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { requireAdminTenant } from "../tenant/require-admin-tenant.server";
import { AnalyticsPrerequisiteError } from "../lib/analytics/errors";
import { loadLowStockPreview } from "../lib/analytics/low-stock.server";
import { describeWorksheetLimits } from "../lib/analytics/worksheet-limits";
import { salesImportOf } from "../lib/replenishment/sales-import";
import { DEFAULT_OVERSTOCK_COVER_DAYS } from "../lib/reports/overstock-days";
import { loadOverdueOrdersPreview } from "../lib/analytics/overdue-orders.server";
import {
  activityWindow,
  loadActivitySummary,
} from "../lib/analytics/activity-summary.server";
import { loadSmallWins } from "../lib/analytics/small-wins.server";
import {
  localDateOf,
  requireShopTimeZone,
} from "../lib/analytics/shop-calendar";
import { readShopReportingProfile } from "../tenant/bootstrap.server";
import { formatAge } from "../lib/stock-format";
import { variantLabel } from "../lib/replenishment/worksheet/labels";
import { loadSetupGuide } from "../services/setup-guide.server";
import { closeAppTour, loadAppTour } from "../services/app-tour.server";
import {
  enqueueCatalogSync,
  enqueueOrderFactsSync,
} from "../jobs/queue.server";
import { SetupGuide } from "../components/SetupGuide";
import { AppTour, CLOSE_TOUR_INTENT, useAppTour } from "../components/AppTour";
import { SyncAttentionBanner, SyncStatus } from "../components/SyncStatus";
import { buildSyncStatusView } from "../lib/sync-status";
import { useRevalidateWhile } from "../lib/use-revalidate-while";
import { readOrderHistoryState } from "../lib/order-facts/sync/history-state";
import { orderHistoryNote } from "../lib/order-history-note";
import { readCatalogSyncStatus, readOrderHistoryStatus } from "../sync/sync-status.server";
import { planSummary } from "../billing/plan-display";
import {
  snapshotPlanUnrecognized,
  storedPlanLacks,
} from "../billing/entitlements";
import { planNamesWith } from "../billing/plans";
import {
  planHasLapsed,
  planLimitRefusal,
  planLimitWarning,
  readPlanSnapshot,
  requireActivePlanSnapshot,
  snapshotAllowsChanges,
  snapshotHasEnded,
} from "../billing/entitlements.server";
import { PlanRequiredBanner } from "../components/PlanRequiredBanner";
import {
  BeforeForecastNotice,
  SalesImportNotice,
} from "../components/replenishment/SalesImportNotice";
import { StockHealth } from "../components/StockHealth";
import { TrialEndBanner } from "../components/TrialEndBanner";
import { trialEndNotice } from "../lib/trial-end-notice";
import {
  isAppPageLoad,
  noPlanRedirectUrl,
} from "../billing/plan-selection.server";

/** How many low-stock variants Home lists; the report has the rest. */
const LOW_STOCK_ON_HOME = 5;
/** How many overdue orders Home lists; the purchase-order list's Overdue view has the rest. */
const OVERDUE_ORDERS_ON_HOME = 5;
/** How many recently received orders Home names; the rest are counted. */
const RECEIVED_ORDERS_ON_HOME = 3;

/**
 * The shop's calendar day, or null until its time zone has been synced:
 * "overdue" and "this week" need that day, and Home never guesses it.
 */
async function readShopToday(
  tenant: Parameters<typeof readShopReportingProfile>[0],
  now: Date,
) {
  try {
    const profile = await readShopReportingProfile(tenant);
    return localDateOf(now, requireShopTimeZone(profile.ianaTimezone));
  } catch (error) {
    if (error instanceof AnalyticsPrerequisiteError) return null;
    throw error;
  }
}

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin, tenant, db, redirect } = await requireAdminTenant({ request });

  // Opening the app without ever having had a plan goes to Shopify's plan
  // selection (1.2.2). Home is where the app opens; other pages stay readable
  // for export. Only the page load decides, not the open page's own refreshes
  // (R219-3).
  const planSelection =
    redirect && isAppPageLoad(request)
      ? await noPlanRedirectUrl({ admin, db })
      : null;
  if (planSelection && redirect) {
    throw redirect(planSelection, { target: "_top" });
  }

  const [settings, lowStock, openPOs, supplierCount, cachedVariants] =
    await Promise.all([
      // Never creates the row (the afterAuth hook does, TEN-02). It stores a
      // plan only when one whose recorded end has passed is read from
      // Shopify again (R180-5).
      readPlanSnapshot(db, admin),
      loadLowStockPreview(db, LOW_STOCK_ON_HOME, DEFAULT_OVERSTOCK_COVER_DAYS),
      // The same orders as the Open view of the purchase-order list.
      db.purchaseOrder.count({
        where: {
          archivedAt: null,
          status: { in: ["DRAFT", "SENT", "ORDERED", "PARTIAL"] },
        },
      }),
      db.supplier.count({ where: { status: "ACTIVE" } }),
      db.shopifyVariantCache.count({ where: {} }),
    ]);
  // One clock for the plan card, the gate, the banner and "overdue".
  const now = new Date();
  const range = activityWindow(now);
  const [setupGuide, syncDomains, history, today, activity, tour, orderImport] = await Promise.all([
    loadSetupGuide(db),
    readCatalogSyncStatus(tenant),
    readOrderHistoryState(tenant.shopId),
    readShopToday(tenant, now),
    loadActivitySummary(db, range.since, range.until),
    loadAppTour(db),
    readOrderHistoryStatus(tenant),
  ]);
  const [overdue, smallWins] = today
    ? await Promise.all([
        loadOverdueOrdersPreview(db, today, OVERDUE_ORDERS_ON_HOME),
        loadSmallWins(db, now, today, RECEIVED_ORDERS_ON_HOME),
      ])
    : [null, null];
  const planActive = snapshotAllowsChanges(settings, now);
  const planEnded = snapshotHasEnded(settings, now);
  // Over the plan's location or active variant limit (owner decision 4).
  // Home's only action, a catalog sync, stays open then: it is how the
  // counts come back down after the merchant archives or deactivates.
  const overLimit = planActive ? await planLimitRefusal(db, settings) : null;
  // Close to a limit: say so before the block above applies. Both read the
  // same cached counts.
  const nearLimit =
    planActive && !overLimit ? await planLimitWarning(db, settings) : null;

  return {
    plan: planSummary(settings, now),
    planActive,
    planEnded,
    // Shopify confirmed the plan is over, unlike `planEnded`, which waits for
    // the plan to be read again.
    planLapsed: await planHasLapsed(db, settings),
    planUnrecognized: snapshotPlanUnrecognized(settings),
    posIncluded: !storedPlanLacks(settings, "pos.receiving"),
    overLimit,
    nearLimit,
    lowStock: {
      hasWorksheet: lowStock.worksheet !== null,
      generatedAt: lowStock.worksheet?.generatedAt.toISOString() ?? null,
      outOfStockCount: lowStock.outOfStockCount,
      lowCount: lowStock.lowCount,
      healthyCount: lowStock.healthyCount,
      notSellingCount: lowStock.notSellingCount,
      salesImport: lowStock.worksheet
        ? salesImportOf(lowStock.worksheet.orderHistory, orderImport)
        : null,
      limits: lowStock.worksheet ? describeWorksheetLimits(lowStock.worksheet) : [],
      overstockedCount: lowStock.overstockedCount,
      lines: lowStock.lines.map((line) => ({
        variantGid: line.variantGid,
        name: variantLabel(line),
        sku: line.sku,
        outOfStock: line.status === "OUT_OF_STOCK",
        available: line.available,
        daysOfStock: line.daysOfStock?.toFixed(1) ?? null,
      })),
    },
    overdueOrders: overdue,
    smallWins,
    activity,
    openPOs,
    supplierCount,
    cachedVariants,
    setupGuide,
    tour,
    syncStatus: buildSyncStatusView(
      syncDomains.map((domain) => ({
        ...domain,
        lastSucceededAt: domain.lastSucceededAt?.toISOString() ?? null,
      })),
      now,
    ),
    // Without a forecast yet, a store that never synced has the setup guide.
    importingOrders: orderImport === "importing",
    orderHistory: orderHistoryNote(history.state),
    // The stored end can pass between plan reads, so it is compared to now.
    // Never next to the plan-ended banner (a stale snapshot can show both).
    trialNotice: planActive
      ? trialEndNotice(settings?.trialEndsAt ?? null, now, activity)
      : null,
    now: now.getTime(),
  };
};

const SYNC_REFRESH = { intervalMs: 5000, maxMs: 15 * 60 * 1000 };

export const action = async ({ request }: ActionFunctionArgs) => {
  const { admin, tenant, db } = await requireAdminTenant({ request });
  const form = await request.formData();
  const intent = form.get("intent") as string;

  // Closing the tour only records a preference, so a store without a plan
  // can close it too.
  if (intent === CLOSE_TOUR_INTENT) {
    await closeAppTour(db, new Date());
    return { tourClosed: true };
  }

  // Every other action here starts work or changes a record (SEC-18). A shop over
  // its plan's limits may still sync: the sync is what brings the counts
  // back within the plan (owner decision 4).
  await requireActivePlanSnapshot(db, admin, { limits: false });

  if (intent === "syncCatalog") {
    // Each does nothing when a sync of its kind for this shop is already
    // queued or running.
    await Promise.all([
      enqueueCatalogSync(tenant),
      enqueueOrderFactsSync(tenant),
    ]);
    return { synced: true };
  }

  return { ok: false };
};

export default function Dashboard() {
  const {
    plan,
    planActive,
    planEnded,
    planLapsed,
    planUnrecognized,
    posIncluded,
    overLimit,
    nearLimit,
    lowStock,
    overdueOrders,
    smallWins,
    activity,
    openPOs,
    supplierCount,
    cachedVariants,
    setupGuide,
    tour,
    syncStatus,
    importingOrders,
    orderHistory,
    trialNotice,
    now,
  } = useLoaderData<typeof loader>();
  const appTour = useAppTour(tour.shop, tour.closed);
  const navigation = useNavigation();
  const syncing =
    navigation.state === "submitting" &&
    navigation.formData?.get("intent") === "syncCatalog";
  // A first sync takes from seconds to several minutes; follow it so the
  // status and the setup guide update on their own.
  useRevalidateWhile(syncStatus.inProgress, SYNC_REFRESH);
  // Zero products after a finished sync is a store without products; during
  // the first sync it only means they have not arrived.
  const firstSync = syncStatus.inProgress && cachedVariants === 0;
  const emptyStore =
    !syncStatus.inProgress &&
    cachedVariants === 0 &&
    Boolean(
      syncStatus.rows.find((row) => row.domain === "catalog")?.lastSucceededAt,
    );

  return (
    <s-page heading="Home">
      {(!planActive || overLimit) && (
        <PlanRequiredBanner
          records="Your ProPo records"
          ended={planEnded}
          lapsed={planLapsed}
          unrecognized={planUnrecognized}
          overLimit={overLimit}
        />
      )}
      <TrialEndBanner notice={trialNotice} />
      {nearLimit && (
        <s-banner tone="info" heading="Close to your ProPo plan's limits">
          <s-paragraph>
            {nearLimit} <s-link href="/app/billing">Open Billing</s-link>
          </s-paragraph>
        </s-banner>
      )}
      {syncStatus.attention && (
        <SyncAttentionBanner attention={syncStatus.attention} />
      )}
      {appTour.open && (
        <AppTour shop={tour.shop} stops={tour.stops} onClose={appTour.close} />
      )}
      {!setupGuide.complete && (
        <SetupGuide
          guide={setupGuide}
          syncing={syncing}
          inProgress={syncStatus.inProgress}
          emptyStore={emptyStore}
          locked={!planActive}
        />
      )}

      <SalesImportNotice state={lowStock.salesImport} />
      {!lowStock.hasWorksheet && importingOrders && (
        <BeforeForecastNotice orderHistory="importing" />
      )}
      <StockHealth
        hasWorksheet={lowStock.hasWorksheet}
        outOfStock={lowStock.outOfStockCount}
        atRisk={lowStock.lowCount}
        healthy={lowStock.healthyCount}
        notSelling={lowStock.notSellingCount}
        age={formatAge(lowStock.generatedAt, now) ?? "earlier"}
        limits={lowStock.limits}
        overstocked={lowStock.overstockedCount}
        overstockDays={DEFAULT_OVERSTOCK_COVER_DAYS}
      />

      <s-section heading="Overview">
        <s-query-container>
          <s-grid
            gridTemplateColumns="@container (inline-size > 480px) 1fr 1fr 1fr, 1fr 1fr"
            gap="base"
          >
            <s-box padding="base" borderWidth="base" borderRadius="base">
              <s-heading>{supplierCount}</s-heading>
              <s-paragraph>Suppliers</s-paragraph>
            </s-box>
            <s-box padding="base" borderWidth="base" borderRadius="base">
              <s-heading>{openPOs}</s-heading>
              <s-paragraph>Open purchase orders</s-paragraph>
            </s-box>
            <s-box padding="base" borderWidth="base" borderRadius="base">
              <s-heading>{firstSync ? "Syncing…" : cachedVariants}</s-heading>
              <s-paragraph>Variants synced</s-paragraph>
            </s-box>
          </s-grid>
        </s-query-container>
      </s-section>

      <s-section heading="Low stock">
        {!lowStock.hasWorksheet ? (
          <s-paragraph>
            Nothing is listed until a forecast has been run. See Stock health
            above.
          </s-paragraph>
        ) : lowStock.lines.length === 0 ? (
          <s-paragraph>
            Nothing is low or out of stock in the forecast from{" "}
            {formatAge(lowStock.generatedAt, now) ?? "earlier"}.
          </s-paragraph>
        ) : (
          <>
            <s-paragraph>
              {lowStock.outOfStockCount} out of stock, {lowStock.lowCount} low,
              from the forecast run{" "}
              {formatAge(lowStock.generatedAt, now) ?? "earlier"}.
            </s-paragraph>
            <s-table>
              <s-table-header-row>
                <s-table-header>Variant</s-table-header>
                <s-table-header>Status</s-table-header>
                <s-table-header format="numeric">Available</s-table-header>
                <s-table-header format="numeric">Days of stock</s-table-header>
              </s-table-header-row>
              <s-table-body>
                {lowStock.lines.map((line) => (
                  <s-table-row key={line.variantGid}>
                    <s-table-cell>
                      {line.name}
                      {line.sku ? ` (${line.sku})` : ""}
                    </s-table-cell>
                    <s-table-cell>
                      {line.outOfStock ? "Out of stock" : "Low"}
                    </s-table-cell>
                    <s-table-cell>{line.available ?? ""}</s-table-cell>
                    <s-table-cell>{line.daysOfStock ?? ""}</s-table-cell>
                  </s-table-row>
                ))}
              </s-table-body>
            </s-table>
          </>
        )}
        <s-link href="/app/reports/low-stock">
          See the full low stock report
        </s-link>
      </s-section>

      <s-section heading="Overdue orders">
        {overdueOrders === null ? (
          <s-paragraph>
            Overdue orders appear here once your store&apos;s time zone has been
            synced from Shopify.
          </s-paragraph>
        ) : overdueOrders.count === 0 ? (
          <s-paragraph>
            No purchase order is past its expected date.
          </s-paragraph>
        ) : (
          <>
            <s-paragraph>
              {overdueOrders.count} purchase{" "}
              {overdueOrders.count === 1 ? "order is" : "orders are"} past the
              expected date and not fully received.
            </s-paragraph>
            <s-table>
              <s-table-header-row>
                <s-table-header>Order</s-table-header>
                <s-table-header>Supplier</s-table-header>
                <s-table-header>Expected</s-table-header>
                <s-table-header format="numeric">Days late</s-table-header>
              </s-table-header-row>
              <s-table-body>
                {overdueOrders.lines.map((order) => (
                  <s-table-row key={order.id}>
                    <s-table-cell>
                      <s-link href={`/app/purchase-orders/${order.id}`}>
                        {order.poNumber}
                      </s-link>
                    </s-table-cell>
                    <s-table-cell>{order.supplierName}</s-table-cell>
                    <s-table-cell>{order.expectedOn}</s-table-cell>
                    <s-table-cell>{order.daysLate}</s-table-cell>
                  </s-table-row>
                ))}
              </s-table-body>
            </s-table>
          </>
        )}
        <s-link href="/app/purchase-orders?view=overdue">
          See every overdue order
        </s-link>
      </s-section>

      {smallWins &&
      (smallWins.receivedOrders.count > 0 ||
        (smallWins.backInStock?.count ?? 0) > 0) ? (
        <s-section heading="Good news this week">
          {smallWins.receivedOrders.lines.map((order) => (
            <s-paragraph key={order.id}>
              <s-link href={`/app/purchase-orders/${order.id}`}>
                {order.poNumber}
              </s-link>{" "}
              from {order.supplierName} arrived in full ({order.unitsReceived}{" "}
              {order.unitsReceived === 1 ? "unit" : "units"}).
            </s-paragraph>
          ))}
          {smallWins.receivedOrders.count >
          smallWins.receivedOrders.lines.length ? (
            <s-paragraph>
              {smallWins.receivedOrders.count -
                smallWins.receivedOrders.lines.length}{" "}
              more arrived in full.
            </s-paragraph>
          ) : null}
          {smallWins.backInStock && smallWins.backInStock.count > 0 ? (
            <s-paragraph>
              {smallWins.backInStock.count}{" "}
              {smallWins.backInStock.count === 1 ? "item is" : "items are"} back
              in stock since {smallWins.backInStock.from}.
            </s-paragraph>
          ) : null}
        </s-section>
      ) : null}

      {activity.ordersPlaced +
        activity.receiptsPosted +
        activity.countsCompleted >
      0 ? (
        <s-section heading="Your last 30 days">
          <s-paragraph>
            {activity.ordersPlaced}{" "}
            {activity.ordersPlaced === 1 ? "order" : "orders"} placed,{" "}
            {activity.receiptsPosted}{" "}
            {activity.receiptsPosted === 1 ? "delivery" : "deliveries"}{" "}
            received, {activity.countsCompleted} stock{" "}
            {activity.countsCompleted === 1 ? "count" : "counts"} completed.
          </s-paragraph>
        </s-section>
      ) : null}

      <SyncStatus
        status={syncStatus}
        orderHistory={orderHistory}
        now={now}
        submitting={syncing}
        locked={!planActive}
      />

      <s-section slot="aside" heading="Quick links">
        <s-unordered-list>
          <s-list-item>
            <s-link href="/app/replenishment/live">Replenishment</s-link>
          </s-list-item>
          <s-list-item>
            <s-link href="/app/purchase-orders">Purchase orders</s-link>
          </s-list-item>
          <s-list-item>
            <s-link href="/app/warehouse">Receiving</s-link>
          </s-list-item>
          <s-list-item>
            <s-link href="/app/inventory">Look up stock</s-link>
          </s-list-item>
        </s-unordered-list>
        {!appTour.open && (
          <s-button variant="tertiary" onClick={appTour.reopen}>
            Take the tour
          </s-button>
        )}
      </s-section>

      <s-section slot="aside" heading="On the shop floor">
        <s-paragraph>
          {posIncluded
            ? "Staff can check stock from Shopify POS. In the POS app, open the smart grid, tap Add tile, choose App, then ProPo inventory. Stock also appears on each product’s screen in POS."
            : `ProPo in Shopify POS comes with the ${planNamesWith("pos.receiving")} plans.`}
        </s-paragraph>
        <s-paragraph>
          On a phone, open Inventory in the Shopify app and scan with the
          camera.
        </s-paragraph>
      </s-section>

      <s-section slot="aside" heading="Plan">
        <s-paragraph>{plan}</s-paragraph>
        <s-link href="/app/billing">Manage billing</s-link>
      </s-section>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
