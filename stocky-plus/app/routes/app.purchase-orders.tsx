import type {
  ActionFunctionArgs,
  HeadersFunction,
  LoaderFunctionArgs,
} from "react-router";
import { Form, useActionData, useLoaderData } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { requireActivePlanSnapshot } from "../billing/entitlements.server";
import { ActionFeedback } from "../components/ActionFeedback";
import { EXCEL_CSV_LABEL, excelCsvHref } from "../lib/csv-number";
import { formatMoney } from "../lib/decimal-format";
import { formatDay } from "../lib/purchasing/display";
import { STATUS_LABELS, STATUS_TONES } from "../lib/purchasing/status";
import { submitOnEnter } from "../lib/submit-on-enter";
import {
  actionFailure,
  purchasingAction,
} from "../services/purchasing/action-result.server";
import { requirePurchasingContext } from "../services/purchasing/actor.server";
import {
  MAX_CSV_IMPORT_BYTES,
  readUploadedCsv,
} from "../services/purchasing/csv-import.server";
import { listLocations } from "../services/purchasing/locations.server";
import {
  importPurchaseOrders,
  orderLabel,
  type PurchaseOrderImportResult,
} from "../services/purchasing/purchase-order-import.server";
import {
  isPurchaseOrderView,
  listPurchaseOrders,
  PURCHASE_ORDER_EXPORT_LIMIT,
  PURCHASE_ORDER_VIEW_LABELS,
  PURCHASE_ORDER_VIEWS,
} from "../services/purchasing/purchase-order-list.server";
import { readShopProfile } from "../services/purchasing/shop-profile.server";
import { requireAdminTenant } from "../tenant/require-admin-tenant.server";

const MAX_PAGE = 10_000;

function readPage(value: string | null): number {
  if (!value || !/^\d{1,5}$/.test(value)) return 1;
  const page = Number(value);
  return page >= 1 && page <= MAX_PAGE ? page : 1;
}

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin, db } = await requireAdminTenant({ request });
  const url = new URL(request.url);
  const requestedView = url.searchParams.get("view") ?? "";
  const view = isPurchaseOrderView(requestedView) ? requestedView : "open";
  const search = (url.searchParams.get("q") ?? "").trim().slice(0, 100);

  const [profile, locations] = await Promise.all([
    readShopProfile(admin),
    listLocations(db, admin),
  ]);
  const list = await listPurchaseOrders(db, {
    view,
    search,
    page: readPage(url.searchParams.get("page")),
    today: profile.today,
  });
  // A shop that has never made a purchase order gets ways to start instead
  // of an empty table.
  const firstSteps =
    list.counts.all === 0 && !search
      ? {
          hasSuppliers:
            (await db.supplier.count({ where: { status: "ACTIVE" } })) > 0,
        }
      : null;

  return {
    list,
    firstSteps,
    search,
    viewLabel: PURCHASE_ORDER_VIEW_LABELS[list.view].toLowerCase(),
    views: PURCHASE_ORDER_VIEWS.map((key) => ({
      key,
      label: PURCHASE_ORDER_VIEW_LABELS[key],
      count: list.counts[key],
    })),
    locationNames: Object.fromEntries(locations.map((l) => [l.gid, l.name])),
    exportLimit: PURCHASE_ORDER_EXPORT_LIMIT,
  };
};

// An orders file is at most MAX_CSV_IMPORT_BYTES; the rest of the form is small.
const MAX_FORM_BYTES = 2 * MAX_CSV_IMPORT_BYTES;
const INTENT = "importOrders";

export const action = async ({ request }: ActionFunctionArgs) => {
  const { admin, db, actor } = await requirePurchasingContext({ request });
  await requireActivePlanSnapshot(db, admin);
  if (Number(request.headers.get("Content-Length") ?? 0) > MAX_FORM_BYTES) {
    return actionFailure(INTENT, "The file is larger than 1 MB.");
  }
  const upload = await readUploadedCsv(await request.formData(), "ordersFile");
  if ("error" in upload) {
    return actionFailure(INTENT, upload.error, { ordersFile: upload.error });
  }
  const { csv } = upload;
  return purchasingAction(INTENT, async () => {
    const profile = await readShopProfile(admin);
    const result = await importPurchaseOrders(db, actor, csv, {
      admin,
      today: profile.today,
    });
    return importNotice(result);
  });
};

function importNotice(result: PurchaseOrderImportResult): string {
  const numbers = result.orders.map(orderLabel).join(", ");
  const parts = [
    `${result.created} draft ${result.created === 1 ? "purchase order" : "purchase orders"} created`,
  ];
  if (result.alreadyImported > 0) {
    parts.push(`${result.alreadyImported} already imported earlier`);
  }
  const missing =
    result.missingCostLines > 0
      ? ` ${result.missingCostLines} ${result.missingCostLines === 1 ? "line has" : "lines have"} no cost yet.`
      : "";
  return `${parts.join("; ")}: ${numbers}.${missing}`;
}

/** The three counts that lead the page; each opens that view. */
const SUMMARY_VIEWS = [
  { key: "incoming", label: "Incoming", hint: "Sent, open" },
  { key: "overdue", label: "Overdue", hint: "Late" },
  { key: "draft", label: "Drafts", hint: "Not sent" },
] as const;

function listHref(view: string, search: string, page = 1): string {
  const params = new URLSearchParams({ view });
  if (search) params.set("q", search);
  if (page > 1) params.set("page", String(page));
  return `/app/purchase-orders?${params.toString()}`;
}

export default function PurchaseOrders() {
  const {
    list,
    firstSteps,
    search,
    viewLabel,
    views,
    locationNames,
    exportLimit,
  } = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();
  const exportParams = new URLSearchParams({ view: list.view });
  if (search) exportParams.set("q", search);
  const exportHref = `/app/purchase-orders/export?${exportParams.toString()}`;

  return (
    <s-page heading="Purchase orders">
      <s-button
        slot="primary-action"
        variant="primary"
        href="/app/purchase-orders/new"
      >
        Create purchase order
      </s-button>
      <s-button slot="secondary-actions" href="/app/average-costs">
        Average costs
      </s-button>
      <s-button slot="secondary-actions" href="/app/purchase-orders/settings">
        Settings
      </s-button>

      {!firstSteps && (
        <s-box paddingBlockEnd="base">
          <s-grid gridTemplateColumns="1fr 1fr 1fr" gap="small-200">
            {SUMMARY_VIEWS.map(({ key, label, hint }) => {
              const count = list.counts[key];
              return (
                <s-clickable
                  key={key}
                  href={listHref(key, "")}
                  accessibilityLabel={`${label} purchase orders: ${count}`}
                  background="base"
                  border="base"
                  borderRadius="base"
                  padding="base"
                >
                  <s-stack direction="block" gap="small-300">
                    <s-text color="subdued">{label}</s-text>
                    <s-heading>{count}</s-heading>
                    {key === "overdue" && count > 0 ? (
                      <s-badge tone="warning">{hint}</s-badge>
                    ) : (
                      <s-text color="subdued">{hint}</s-text>
                    )}
                  </s-stack>
                </s-clickable>
              );
            })}
          </s-grid>
        </s-box>
      )}

      <s-section>
        <s-stack direction="block" gap="base">
          <s-stack direction="inline" gap="small-200">
            {views.map((view) => (
              <s-button
                key={view.key}
                href={listHref(view.key, search)}
                variant={view.key === list.view ? "primary" : "tertiary"}
              >
                {view.label} ({view.count})
              </s-button>
            ))}
          </s-stack>

          <Form method="get" onKeyDown={submitOnEnter}>
            <input type="hidden" name="view" value={list.view} />
            <s-stack direction="inline" gap="small-200" alignItems="end">
              <s-search-field
                label="Search purchase orders"
                labelAccessibilityVisibility="exclusive"
                name="q"
                value={search}
                placeholder="PO number, supplier, supplier order or invoice number"
              />
              <s-button type="submit">Search</s-button>
              {search && (
                <s-button href={listHref(list.view, "")} variant="tertiary">
                  Clear
                </s-button>
              )}
            </s-stack>
          </Form>

          {list.items.length > 0 && (
            <s-stack direction="inline" gap="small-200" alignItems="center">
              <s-link href={exportHref} target="_blank">
                Export {search ? "matching" : viewLabel} purchase orders (CSV)
              </s-link>
              <s-link href={excelCsvHref(exportHref)} target="_blank">
                {EXCEL_CSV_LABEL}
              </s-link>
              {list.counts[list.view] > exportLimit && (
                <s-text color="subdued">
                  The newest {exportLimit.toLocaleString("en-US")} are exported.
                </s-text>
              )}
            </s-stack>
          )}

          {firstSteps ? (
            <FirstPurchaseOrder hasSuppliers={firstSteps.hasSuppliers} />
          ) : list.items.length === 0 ? (
            <s-paragraph>
              {search
                ? `No ${viewLabel} purchase orders match “${search}”.`
                : list.view === "open"
                  ? "No open purchase orders. Create one to order stock from a supplier."
                  : `No ${viewLabel} purchase orders.`}
            </s-paragraph>
          ) : (
            <s-table>
              <s-table-header-row>
                <s-table-header listSlot="primary">
                  Purchase order
                </s-table-header>
                <s-table-header>Supplier</s-table-header>
                <s-table-header listSlot="secondary">Status</s-table-header>
                <s-table-header>Destination</s-table-header>
                <s-table-header>Expected</s-table-header>
                <s-table-header format="numeric">Received</s-table-header>
                <s-table-header format="currency">Total</s-table-header>
              </s-table-header-row>
              <s-table-body>
                {list.items.map((po) => (
                  <s-table-row key={po.id}>
                    <s-table-cell>
                      <s-link href={`/app/purchase-orders/${po.id}`}>
                        {po.poNumber}
                      </s-link>
                    </s-table-cell>
                    <s-table-cell>{po.supplierName}</s-table-cell>
                    <s-table-cell>
                      <s-stack direction="inline" gap="small-200">
                        <s-badge tone={STATUS_TONES[po.status]}>
                          {STATUS_LABELS[po.status]}
                        </s-badge>
                        {po.archived && <s-badge>Archived</s-badge>}
                      </s-stack>
                    </s-table-cell>
                    <s-table-cell>
                      {locationNames[po.locationGid] ?? "Unknown location"}
                    </s-table-cell>
                    <s-table-cell>
                      <s-stack direction="inline" gap="small-200">
                        <s-text>{formatDay(po.expectedOn)}</s-text>
                        {po.overdue && (
                          <s-badge tone="warning">Overdue</s-badge>
                        )}
                      </s-stack>
                    </s-table-cell>
                    <s-table-cell>
                      {po.receivedUnits} of {po.orderedUnits}
                    </s-table-cell>
                    <s-table-cell>
                      {formatMoney(po.total, po.currency)}
                    </s-table-cell>
                  </s-table-row>
                ))}
              </s-table-body>
            </s-table>
          )}

          {(list.page > 1 || list.hasNextPage) && (
            <s-stack direction="inline" gap="small-200" alignItems="center">
              {list.page > 1 && (
                <s-button href={listHref(list.view, search, list.page - 1)}>
                  Previous
                </s-button>
              )}
              <s-text color="subdued">Page {list.page}</s-text>
              {list.hasNextPage && (
                <s-button href={listHref(list.view, search, list.page + 1)}>
                  Next
                </s-button>
              )}
            </s-stack>
          )}
        </s-stack>
      </s-section>
      <s-section heading="Import purchase orders">
        <ActionFeedback
          data={actionData}
          errorHeading="Purchase orders not imported"
        />
        <Form method="post" encType="multipart/form-data">
          <s-stack direction="block" gap="small-200">
            <s-paragraph>
              One row per line, with PO number, Supplier, Quantity and a SKU,
              Barcode or Variant ID column. Rows with the same PO number become
              one draft, which keeps the PO number as its supplier order number.
              Suppliers must already be in ProPo. If any row has a problem,
              nothing is created.
            </s-paragraph>
            <s-text color="subdued">
              Optional columns: Destination (needed with more than one
              location), Unit cost, Expected date (YYYY-MM-DD) and Notes. A PO
              number already imported for the same supplier is not made again,
              even from an edited file; change that order in ProPo instead.
            </s-text>
            <s-stack direction="inline" gap="small-200" alignItems="center">
              <input
                type="file"
                name="ordersFile"
                accept=".csv,text/csv"
                aria-label="Purchase orders file"
                required
              />
              <s-button type="submit" variant="secondary">
                Import purchase orders
              </s-button>
            </s-stack>
          </s-stack>
        </Form>
      </s-section>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};

function FirstPurchaseOrder({ hasSuppliers }: { hasSuppliers: boolean }) {
  const [explanation, primary] = hasSuppliers
    ? [
        "Start from replenishment to order what is running low, with quantities already worked out, or create a purchase order and add products yourself.",
        { label: "Open replenishment", href: "/app/replenishment/live" },
      ]
    : [
        "A purchase order is sent to one supplier. Add your first supplier, then start from replenishment or create the order yourself.",
        { label: "Add a supplier", href: "/app/suppliers/new" },
      ];
  return (
    <s-stack direction="block" gap="small-200">
      <s-heading>Make your first purchase order</s-heading>
      <s-paragraph>{explanation}</s-paragraph>
      <s-stack direction="inline" gap="small-200">
        <s-button variant="primary" href={primary.href}>
          {primary.label}
        </s-button>
        <s-button href="/app/purchase-orders/new">
          Create purchase order
        </s-button>
      </s-stack>
    </s-stack>
  );
}
