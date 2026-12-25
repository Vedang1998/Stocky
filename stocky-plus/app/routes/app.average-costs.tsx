/**
 * Average costs: each variant's average unit cost, worked out Stocky's way
 * from the purchase orders received, and for one variant every change to it.
 */
import type {
  ActionFunctionArgs,
  HeadersFunction,
  LoaderFunctionArgs,
} from "react-router";
import { Form, useActionData, useLoaderData, useNavigation } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { requireActivePlanSnapshot } from "../billing/entitlements.server";
import { ActionFeedback } from "../components/ActionFeedback";
import { formatMoney } from "../lib/decimal-format";
import { AVERAGE_COST_NOT_FOUND } from "../lib/merchant-messages";
import { AVERAGE_COST_RULE_LABELS } from "../lib/purchasing/average-cost";
import { formatInstant } from "../lib/replenishment/worksheet/describe";
import { isProductVariantGid } from "../lib/shopify-gid";
import { saveCostSyncSetting } from "../lib/replenishment/settings.server";
import { planRefusal } from "../services/purchasing/action-result.server";
import {
  getAverageCostHistory,
  listAverageCosts,
} from "../services/purchasing/average-cost.server";
import {
  costSyncBacklog,
  pushAverageCosts,
  readCostSyncState,
} from "../services/purchasing/average-cost-sync.server";
import { readShopReportingProfile } from "../tenant/bootstrap.server";
import { requireAdminTenant } from "../tenant/require-admin-tenant.server";

const KIND_LABELS = {
  OPENING: "Starting cost",
  RECEIPT: "Received",
  RECEIPT_REVERSAL: "Receipt reversed",
} as const;

/** Six decimal places are stored; show up to four, like PO unit costs. */
const money = (amount: string, currencyCode: string) =>
  formatMoney(amount, currencyCode, { maximumFractionDigits: 4 });

const units = (count: number) => count.toLocaleString("en-US");

function pageNumber(search: URLSearchParams): number {
  return Number.parseInt(search.get("page") ?? "1", 10);
}

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { tenant, db } = await requireAdminTenant({ request });
  const search = new URL(request.url).searchParams;
  const timeZone = (await readShopReportingProfile(tenant)).ianaTimezone ?? "UTC";

  const variantGid = search.get("variant");
  if (variantGid !== null) {
    if (!isProductVariantGid(variantGid)) {
      throw new Response(AVERAGE_COST_NOT_FOUND, { status: 404 });
    }
    const history = await getAverageCostHistory(db, variantGid, pageNumber(search));
    if (!history) throw new Response(AVERAGE_COST_NOT_FOUND, { status: 404 });
    return {
      kind: "history" as const,
      variantGid,
      name: history.name,
      sku: history.sku,
      page: history.page,
      pages: history.pages,
      rows: history.rows.map((row) => ({
        id: row.id,
        when: formatInstant(row.createdAt, timeZone),
        what: KIND_LABELS[row.kind],
        units: row.kind === "OPENING" ? "" : units(row.quantity),
        unitCost: money(row.unitCost, row.currencyCode),
        stockBefore: row.stockBefore === null ? "" : units(row.stockBefore),
        before: row.averageBefore === null ? "none" : money(row.averageBefore, row.currencyCode),
        after: row.averageAfter === null ? "none" : money(row.averageAfter, row.currencyCode),
        rule:
          row.source === "shopify_cost"
            ? "Cost per item in Shopify"
            : AVERAGE_COST_RULE_LABELS[row.rule],
        purchaseOrderId: row.purchaseOrderId,
      })),
    };
  }

  const [list, sync] = await Promise.all([
    listAverageCosts(db, pageNumber(search)),
    readCostSyncState(db),
  ]);
  return {
    kind: "list" as const,
    sync,
    backlog: sync.enabled ? await costSyncBacklog(db) : null,
    page: list.page,
    pages: list.pages,
    total: list.total,
    rows: list.rows.map((row) => ({
      variantGid: row.variantGid,
      name: row.name,
      sku: row.sku ?? "",
      average: money(row.averageCost, row.currencyCode),
      updated: formatInstant(row.updatedAt, timeZone),
    })),
  };
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { admin, db } = await requireAdminTenant({ request });
  const intent = String((await request.formData()).get("intent") ?? "");
  const sync = await readCostSyncState(db);
  if (!sync.available) {
    return { ok: false, message: "Sending costs to Shopify is not available." };
  }
  // Stopping is always allowed, also once the plan has ended.
  if (intent === "sync-off") {
    await saveCostSyncSetting(db, false);
    return { ok: true, message: "Average costs will no longer be sent to Shopify." };
  }
  const refusal = await planRefusal(intent, () =>
    requireActivePlanSnapshot(db, admin, { limits: false }),
  );
  if (refusal) return refusal;

  if (intent === "sync-on") {
    await saveCostSyncSetting(db, true);
    return {
      ok: true,
      message:
        "Average costs will be sent to Shopify's cost per item each time a purchase order is received.",
    };
  }
  if (intent === "send-now") {
    if (!sync.enabled) {
      return { ok: false, message: "Turn on sending to Shopify first." };
    }
    const outcome = await pushAverageCosts(db, admin);
    const parts = [`${units(outcome.sent)} sent to Shopify`];
    if (outcome.failed > 0) parts.push(`${units(outcome.failed)} could not be sent`);
    if (outcome.left > 0) parts.push(`${units(outcome.left)} still waiting`);
    return { ok: outcome.failed === 0, message: `${parts.join(", ")}.` };
  }
  return { ok: false, message: "Unknown action." };
};

function IntentButton(props: { intent: string; busy: boolean; children: string }) {
  return (
    <Form method="post">
      <input type="hidden" name="intent" value={props.intent} />
      <s-button type="submit" disabled={props.busy}>
        {props.children}
      </s-button>
    </Form>
  );
}

function CostSync(props: {
  sync: { available: boolean; enabled: boolean };
  backlog: { pending: number; failing: number } | null;
}) {
  const { sync, backlog } = props;
  const result = useActionData<typeof action>();
  const busy = useNavigation().state !== "idle";
  if (!sync.available) return null;
  return (
    <s-section heading="Cost per item in Shopify">
      <s-stack direction="block" gap="base">
        {result && "message" in result ? (
          <s-banner tone={result.ok ? "success" : "warning"}>{result.message}</s-banner>
        ) : (
          <ActionFeedback data={result} errorHeading="Costs not sent to Shopify" />
        )}
        {sync.enabled ? (
          <>
            <s-paragraph>
              Each time a purchase order is received, the new average costs are
              sent to Shopify&apos;s cost per item, rounded to the cent.
            </s-paragraph>
            {backlog && backlog.pending > 0 ? (
              <s-paragraph>
                {units(backlog.pending)} average{" "}
                {backlog.pending === 1 ? "cost has" : "costs have"} not reached
                Shopify yet
                {backlog.failing > 0
                  ? `; ${units(backlog.failing)} failed the last time`
                  : ""}
                .
              </s-paragraph>
            ) : null}
            <s-stack direction="inline" gap="base">
              {backlog && backlog.pending > 0 ? (
                <IntentButton intent="send-now" busy={busy}>
                  Send waiting costs now
                </IntentButton>
              ) : null}
              <IntentButton intent="sync-off" busy={busy}>
                Stop sending to Shopify
              </IntentButton>
            </s-stack>
          </>
        ) : (
          <>
            <s-paragraph>
              Average costs stay in ProPo. You can have them sent to
              Shopify&apos;s cost per item each time a purchase order is
              received. Sending overwrites the cost per item in Shopify and
              cannot be undone.
            </s-paragraph>
            <IntentButton intent="sync-on" busy={busy}>
              Send average costs to Shopify
            </IntentButton>
          </>
        )}
      </s-stack>
    </s-section>
  );
}

function Pager(props: { page: number; pages: number; href: (page: number) => string }) {
  const { page, pages, href } = props;
  if (pages <= 1) return null;
  return (
    <s-stack direction="inline" gap="base" alignItems="center">
      {page > 1 ? <s-link href={href(page - 1)}>Previous</s-link> : null}
      <s-text color="subdued">
        Page {page} of {pages}
      </s-text>
      {page < pages ? <s-link href={href(page + 1)}>Next</s-link> : null}
    </s-stack>
  );
}

export default function AverageCosts() {
  const data = useLoaderData<typeof loader>();

  if (data.kind === "history") {
    const base = `/app/average-costs?variant=${encodeURIComponent(data.variantGid)}`;
    return (
      <s-page heading={data.name}>
        <s-link slot="breadcrumb-actions" href="/app/average-costs">
          Average costs
        </s-link>
        <s-section>
          <s-stack direction="block" gap="base">
            {data.sku ? <s-text color="subdued">SKU {data.sku}</s-text> : null}
            <s-table>
              <s-table-header-row>
                <s-table-header listSlot="primary">When</s-table-header>
                <s-table-header>What</s-table-header>
                <s-table-header format="numeric">Units</s-table-header>
                <s-table-header format="numeric">Landed unit cost</s-table-header>
                <s-table-header format="numeric">Stock before</s-table-header>
                <s-table-header format="numeric">Average before</s-table-header>
                <s-table-header format="numeric">Average after</s-table-header>
                <s-table-header>Why</s-table-header>
              </s-table-header-row>
              <s-table-body>
                {data.rows.map((row) => (
                  <s-table-row key={row.id}>
                    <s-table-cell>{row.when}</s-table-cell>
                    <s-table-cell>
                      {row.purchaseOrderId ? (
                        <s-link href={`/app/purchase-orders/${row.purchaseOrderId}`}>
                          {row.what}
                        </s-link>
                      ) : (
                        row.what
                      )}
                    </s-table-cell>
                    <s-table-cell>{row.units}</s-table-cell>
                    <s-table-cell>{row.unitCost}</s-table-cell>
                    <s-table-cell>{row.stockBefore}</s-table-cell>
                    <s-table-cell>{row.before}</s-table-cell>
                    <s-table-cell>{row.after}</s-table-cell>
                    <s-table-cell>{row.rule}</s-table-cell>
                  </s-table-row>
                ))}
              </s-table-body>
            </s-table>
            <Pager page={data.page} pages={data.pages} href={(page) => `${base}&page=${page}`} />
          </s-stack>
        </s-section>
      </s-page>
    );
  }

  return (
    <s-page heading="Average costs">
      <s-link slot="breadcrumb-actions" href="/app/purchase-orders">
        Purchase orders
      </s-link>
      <s-section>
        <s-stack direction="block" gap="base">
          <s-paragraph>
            Each time a purchase order is received, a variant&apos;s average cost
            is weighed with the stock it already has: (average × stock + landed
            cost × units received) ÷ (stock + units received), with stock counted
            across all locations. When stock was below zero, the average becomes
            the delivery&apos;s landed cost. Stocktakes, adjustments and transfers
            do not change it.
          </s-paragraph>
          {data.rows.length === 0 ? (
            <s-paragraph>
              No average costs yet. They start with the first purchase order you
              receive.
            </s-paragraph>
          ) : (
            <>
              <s-table>
                <s-table-header-row>
                  <s-table-header listSlot="primary">Product</s-table-header>
                  <s-table-header>SKU</s-table-header>
                  <s-table-header format="numeric">Average cost</s-table-header>
                  <s-table-header>Last receipt</s-table-header>
                </s-table-header-row>
                <s-table-body>
                  {data.rows.map((row) => (
                    <s-table-row key={row.variantGid}>
                      <s-table-cell>
                        <s-link
                          href={`/app/average-costs?variant=${encodeURIComponent(row.variantGid)}`}
                        >
                          {row.name}
                        </s-link>
                      </s-table-cell>
                      <s-table-cell>{row.sku}</s-table-cell>
                      <s-table-cell>{row.average}</s-table-cell>
                      <s-table-cell>{row.updated}</s-table-cell>
                    </s-table-row>
                  ))}
                </s-table-body>
              </s-table>
              <s-text color="subdued">
                {units(data.total)} {data.total === 1 ? "variant" : "variants"}.
              </s-text>
              <Pager
                page={data.page}
                pages={data.pages}
                href={(page) => `/app/average-costs?page=${page}`}
              />
            </>
          )}
        </s-stack>
      </s-section>
      <CostSync sync={data.sync} backlog={data.backlog} />
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
