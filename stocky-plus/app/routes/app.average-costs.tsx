/**
 * Average costs: each variant's average unit cost, worked out Stocky's way
 * from the purchase orders received, and for one variant every change to it.
 */
import type { HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useLoaderData } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { formatMoney } from "../lib/decimal-format";
import { AVERAGE_COST_RULE_LABELS } from "../lib/purchasing/average-cost";
import { formatInstant } from "../lib/replenishment/worksheet/describe";
import { isProductVariantGid } from "../lib/shopify-gid";
import {
  getAverageCostHistory,
  listAverageCosts,
} from "../services/purchasing/average-cost.server";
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
      throw new Response("Not found", { status: 404 });
    }
    const history = await getAverageCostHistory(db, variantGid, pageNumber(search));
    if (!history) throw new Response("Not found", { status: 404 });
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
        after: money(row.averageAfter, row.currencyCode),
        rule:
          row.source === "shopify_cost"
            ? "Cost per item in Shopify"
            : AVERAGE_COST_RULE_LABELS[row.rule],
        purchaseOrderId: row.purchaseOrderId,
      })),
    };
  }

  const list = await listAverageCosts(db, pageNumber(search));
  return {
    kind: "list" as const,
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
            do not change it. Average costs are kept in ProPo; they do not
            change the cost per item in Shopify.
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
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
