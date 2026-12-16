import type {
  ActionFunctionArgs,
  HeadersFunction,
  LoaderFunctionArgs,
} from "react-router";
import { useLoaderData, useNavigation } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { requireAdminTenant } from "../tenant/require-admin-tenant.server";
import { loadLowStockPreview } from "../lib/analytics/low-stock.server";
import { formatAge } from "../lib/stock-format";
import { variantLabel } from "../lib/replenishment/worksheet/labels";
import { loadSetupGuide } from "../services/setup-guide.server";
import {
  enqueueCatalogSync,
  enqueueOrderFactsSync,
} from "../jobs/queue.server";
import { SetupGuide } from "../components/SetupGuide";
import { SyncAttentionBanner, SyncStatus } from "../components/SyncStatus";
import { buildSyncStatusView } from "../lib/sync-status";
import { useRevalidateWhile } from "../lib/use-revalidate-while";
import { readCatalogSyncStatus } from "../sync/sync-status.server";
import { planSummary } from "../billing/plan-display";
import {
  requireActivePlanSnapshot,
  snapshotAllowsChanges,
  snapshotHasEnded,
} from "../billing/entitlements.server";
import { PlanRequiredBanner } from "../components/PlanRequiredBanner";
import {
  isAppPageLoad,
  noPlanRedirectUrl,
} from "../billing/plan-selection.server";

/** How many low-stock variants Home lists; the report has the rest. */
const LOW_STOCK_ON_HOME = 5;

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin, tenant, db, redirect } = await requireAdminTenant({ request });
  const shop = tenant.myshopifyDomain;

  // Opening the app without a plan goes to Shopify's plan selection (1.2.2).
  // Home is where the app opens; other pages stay readable for export. Only
  // the page load decides, not the open page's own refreshes (R219-3).
  const planSelection =
    redirect && isAppPageLoad(request)
      ? await noPlanRedirectUrl({ admin, db })
      : null;
  if (planSelection && redirect) {
    throw redirect(planSelection, { target: "_top" });
  }

  const [settings, lowStock, openPOs, supplierCount, cachedVariants] =
    await Promise.all([
      // Read only: the afterAuth hook creates the row, and a page load must
      // not write (TEN-02).
      db.shopSettings.findUnique({
        where: { shop },
        select: {
          subscriptionActive: true,
          subscriptionPlan: true,
          subscriptionEndsAt: true,
        },
      }),
      loadLowStockPreview(db, LOW_STOCK_ON_HOME),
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
  const [setupGuide, syncDomains] = await Promise.all([
    loadSetupGuide(db),
    readCatalogSyncStatus(tenant),
  ]);

  // One clock for the plan card, the gate and the banner.
  const now = new Date();

  return {
    plan: planSummary(settings, now),
    planActive: snapshotAllowsChanges(settings, now),
    planEnded: snapshotHasEnded(settings, now),
    lowStock: {
      hasWorksheet: lowStock.worksheet !== null,
      generatedAt: lowStock.worksheet?.generatedAt.toISOString() ?? null,
      outOfStockCount: lowStock.outOfStockCount,
      lowCount: lowStock.lowCount,
      lines: lowStock.lines.map((line) => ({
        variantGid: line.variantGid,
        name: variantLabel(line),
        sku: line.sku,
        outOfStock: line.status === "OUT_OF_STOCK",
        available: line.available,
        daysOfStock: line.daysOfStock?.toFixed(1) ?? null,
      })),
    },
    openPOs,
    supplierCount,
    cachedVariants,
    setupGuide,
    syncStatus: buildSyncStatusView(
      syncDomains.map((domain) => ({
        ...domain,
        lastSucceededAt: domain.lastSucceededAt?.toISOString() ?? null,
      })),
    ),
    now: now.getTime(),
  };
};

const SYNC_REFRESH = { intervalMs: 5000, maxMs: 15 * 60 * 1000 };

export const action = async ({ request }: ActionFunctionArgs) => {
  const { tenant, db } = await requireAdminTenant({ request });
  // Every action here starts work or changes a record (SEC-18).
  await requireActivePlanSnapshot(db);
  const form = await request.formData();
  const intent = form.get("intent") as string;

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
    lowStock,
    openPOs,
    supplierCount,
    cachedVariants,
    setupGuide,
    syncStatus,
    now,
  } = useLoaderData<typeof loader>();
  const navigation = useNavigation();
  const syncing =
    navigation.state === "submitting" &&
    navigation.formData?.get("intent") === "syncCatalog";
  // A first sync takes from seconds to several minutes; follow it so the
  // status and the setup guide update on their own.
  useRevalidateWhile(syncStatus.inProgress, SYNC_REFRESH);

  return (
    <s-page heading="Home">
      {!planActive && (
        <PlanRequiredBanner records="Your ProPo records" ended={planEnded} />
      )}
      {syncStatus.attention && (
        <SyncAttentionBanner attention={syncStatus.attention} />
      )}
      {!setupGuide.complete && (
        <SetupGuide guide={setupGuide} syncing={syncing} locked={!planActive} />
      )}

      <s-section heading="Overview">
        <s-query-container>
          <s-grid
            gridTemplateColumns="@container (inline-size > 480px) 1fr 1fr 1fr 1fr, 1fr 1fr"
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
              <s-heading>{cachedVariants}</s-heading>
              <s-paragraph>Variants synced</s-paragraph>
            </s-box>
            <s-box padding="base" borderWidth="base" borderRadius="base">
              <s-heading>
                {lowStock.hasWorksheet
                  ? lowStock.outOfStockCount + lowStock.lowCount
                  : "-"}
              </s-heading>
              <s-paragraph>Low or out of stock</s-paragraph>
            </s-box>
          </s-grid>
        </s-query-container>
      </s-section>

      <s-section heading="Low stock">
        {!lowStock.hasWorksheet ? (
          <s-paragraph>
            Nothing to show yet. Low stock comes from the replenishment
            worksheet, so{" "}
            <s-link href="/app/replenishment">create a worksheet</s-link> to see
            which variants are low or out of stock.
          </s-paragraph>
        ) : lowStock.lines.length === 0 ? (
          <s-paragraph>
            Nothing is low or out of stock on the worksheet from{" "}
            {formatAge(lowStock.generatedAt, now) ?? "earlier"}.
          </s-paragraph>
        ) : (
          <>
            <s-paragraph>
              {lowStock.outOfStockCount} out of stock, {lowStock.lowCount} low,
              from the replenishment worksheet created{" "}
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

      <SyncStatus
        status={syncStatus}
        now={now}
        submitting={syncing}
        locked={!planActive}
      />

      <s-section slot="aside" heading="Quick links">
        <s-unordered-list>
          <s-list-item>
            <s-link href="/app/replenishment">Replenishment</s-link>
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
      </s-section>

      <s-section slot="aside" heading="On the shop floor">
        <s-paragraph>
          Staff can check stock from Shopify POS. In the POS app, open the smart
          grid, tap Add tile, choose App, then ProPo inventory. Stock also
          appears on each product’s screen in POS.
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
