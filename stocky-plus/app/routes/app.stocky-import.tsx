import type {
  ActionFunctionArgs,
  HeadersFunction,
  LoaderFunctionArgs,
} from "react-router";
import { useFetcher, useLoaderData } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { requireActivePlanSnapshot } from "../billing/entitlements.server";
import { PlanRequiredBanner } from "../components/PlanRequiredBanner";
import { readBoundedBytes } from "../lib/http/bounded-request.server";
import { readPlanAccess } from "../services/inventory-writes/plan-access.server";
import { requirePurchasingContext } from "../services/purchasing/actor.server";
import { readShopProfile } from "../services/purchasing/shop-profile.server";
import {
  MAX_STOCKY_EXPORT_BYTES,
  readStockyExport,
  StockyExportError,
} from "../services/stocky-import/stocky-export.server";
import {
  applyStockyImport,
  previewStockyImport,
  type StockyImportCounts,
} from "../services/stocky-import/stocky-import.server";
import { requireAdminTenant } from "../tenant/require-admin-tenant.server";

const SHOWN_PROBLEMS = 20;
const MAX_FORM_BYTES = MAX_STOCKY_EXPORT_BYTES + 100_000;
const TOO_LARGE = `The file is larger than ${MAX_STOCKY_EXPORT_BYTES / 1_000_000} MB.`;

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin, db } = await requireAdminTenant({ request });
  return readPlanAccess(db, admin);
};

type ActionResult =
  | {
      ok: true;
      intent: "check" | "import";
      counts: Omit<StockyImportCounts, "problems">;
      problems: Array<{ where: string; message: string }>;
      problemCount: number;
    }
  | { ok: false; message: string };

export const action = async ({ request }: ActionFunctionArgs): Promise<ActionResult> => {
  const context = await requirePurchasingContext({ request });
  // Reading stops at the limit, whatever Content-Length says.
  const body = await readBoundedBytes(request, MAX_FORM_BYTES);
  if (!body) return { ok: false, message: TOO_LARGE };
  const form = await new Response(body, {
    headers: { "Content-Type": request.headers.get("Content-Type") ?? "" },
  }).formData();
  const intent = form.get("intent") === "import" ? "import" : "check";
  if (intent === "import") await requireActivePlanSnapshot(context.db, context.admin);
  const file = form.get("export");
  if (!(file instanceof Blob) || file.size === 0) {
    return { ok: false, message: "Choose the ZIP file Stocky sent you." };
  }
  if (file.size > MAX_STOCKY_EXPORT_BYTES) return { ok: false, message: TOO_LARGE };
  try {
    const data = readStockyExport(Buffer.from(await file.arrayBuffer()));
    const { currencyCode } = await readShopProfile(context.admin);
    const shopCurrency = currencyCode ?? "USD";
    const { problems, ...counts } =
      intent === "import"
        ? await applyStockyImport(context.db, context.actor, data, shopCurrency)
        : await previewStockyImport(context.db, data, shopCurrency);
    return {
      ok: true,
      intent,
      counts,
      problems: problems.slice(0, SHOWN_PROBLEMS).map((problem) => ({
        where: problem.line > 0 ? `${problem.file}, line ${problem.line}` : problem.file,
        message: problem.message,
      })),
      problemCount: problems.length,
    };
  } catch (error) {
    if (error instanceof StockyExportError) return { ok: false, message: error.message };
    throw error;
  }
};

/** Which button sent the form: set on click, before the form is read. */
function sendAs(intent: "check" | "import") {
  return (event: { currentTarget: EventTarget }) => {
    const field = (event.currentTarget as Element)
      .closest("form")
      ?.querySelector<HTMLInputElement>('input[name="intent"]');
    if (field) field.value = intent;
  };
}

function plural(count: number, one: string, many: string): string {
  return `${count.toLocaleString("en-US")} ${count === 1 ? one : many}`;
}

function Summary({ result }: { result: Extract<ActionResult, { ok: true }> }) {
  const { counts, intent } = result;
  const will = intent === "check";
  const items = [
    `${plural(counts.suppliers.created, "supplier", "suppliers")} ${will ? "will be added" : "added"}${
      counts.suppliers.archived > 0
        ? ` (${counts.suppliers.archived.toLocaleString("en-US")} hidden in Stocky, so archived)`
        : ""
    }.`,
    `${plural(counts.suppliers.reused, "supplier", "suppliers")} already in ProPo by name ${
      will ? "will be kept as they are" : "kept as they are"
    }.`,
    `${plural(counts.supplierProducts.added, "supplier product", "supplier products")} ${
      will ? "will be added" : "added"
    }; ${counts.supplierProducts.alreadyLinked.toLocaleString("en-US")} already linked.`,
    `${plural(counts.purchaseOrders.added, "purchase order", "purchase orders")} ${
      will ? "will be added" : "added"
    }${
      counts.purchaseOrders.open > 0
        ? ` (${counts.purchaseOrders.open.toLocaleString("en-US")} still open, counted as incoming stock)`
        : ""
    }; ${counts.purchaseOrders.alreadyImported.toLocaleString("en-US")} already imported.`,
  ];
  const { levels } = counts;
  if (levels.variants > 0) {
    const where = [
      levels.storeWide > 0 ? "store-wide" : null,
      levels.atLocations > 0 ? `at ${plural(levels.atLocations, "location setting", "location settings")}` : null,
    ]
      .filter(Boolean)
      .join(" and ");
    const verb = will ? "will be set for" : levels.alreadySet ? "were already set for" : "set for";
    items.push(
      `Stocky's planning levels ${verb} ${plural(levels.variants, "variant", "variants")} (${where})${
        !will && levels.alreadySet ? "; nothing changed" : ""
      }.`,
    );
  }
  if (counts.suppliers.fromVendors > 0) {
    items.push(
      `${plural(counts.suppliers.fromVendors, "supplier", "suppliers")} ${
        will ? "will be added" : "added"
      } for purchase orders Stocky made out to a vendor.`,
    );
  }
  if (counts.purchaseOrders.deleted > 0) {
    items.push(
      `${plural(counts.purchaseOrders.deleted, "purchase order", "purchase orders")} deleted in Stocky ${
        will ? "will be" : "were"
      } left out.`,
    );
  }
  const notInCatalog = counts.supplierProducts.notInCatalog + counts.levels.notInCatalog;
  return (
    <s-banner tone={will ? "info" : "success"} heading={will ? "What the import will do" : "Import finished"}>
      <s-stack direction="block" gap="small-200">
        <s-unordered-list>
          {items.map((item) => (
            <s-list-item key={item}>{item}</s-list-item>
          ))}
          {notInCatalog > 0 && (
            <s-list-item>
              {plural(notInCatalog, "row names", "rows name")} a product that is not in your
              synced Shopify catalog, so {notInCatalog === 1 ? "it is" : "they are"} left out.
            </s-list-item>
          )}
        </s-unordered-list>
      </s-stack>
    </s-banner>
  );
}

export default function StockyImport() {
  const { planActive, planEnded, overLimit } = useLoaderData<typeof loader>();
  const fetcher = useFetcher<typeof action>();
  const busy = fetcher.state !== "idle";
  const result = fetcher.data;

  return (
    <s-page heading="Import from Stocky">
      <s-link slot="breadcrumb-actions" href="/app/suppliers">
        Suppliers
      </s-link>
      {!planActive && (
        <PlanRequiredBanner records="Suppliers" ended={planEnded} overLimit={overLimit} />
      )}
      <s-section>
        <s-stack direction="block" gap="base">
          <s-paragraph>
            Upload the data export Stocky emails you (a ZIP file). ProPo takes over your suppliers,
            the products each supplier sells with its supplier code, cost, minimum order and pack
            size, your planning levels (minimum stock, shelf limit, reorder point and lead
            time), and your purchase orders. Nothing is changed in Shopify.
          </s-paragraph>
          <s-paragraph>
            Purchase orders keep their Stocky number with &ldquo;STOCKY-&rdquo; in front. Importing
            them does not change stock or average costs, since Stocky already counted what was
            received. An order with units still to come stays open: it counts as incoming stock and
            you can receive or close it in ProPo.
          </s-paragraph>
          <s-paragraph>
            Check the file first to see what will happen. Importing again later is safe: suppliers
            already in ProPo keep their details, products they already sell keep their terms, and
            purchase orders already imported are not added twice.
          </s-paragraph>
          <fetcher.Form method="post" encType="multipart/form-data">
            <input type="hidden" name="intent" defaultValue="check" />
            <s-stack direction="block" gap="base">
              <input
                type="file"
                name="export"
                accept=".zip,application/zip"
                aria-label="Stocky export ZIP file"
                required
              />
              <s-stack direction="inline" gap="small-200">
                <s-button type="submit" onClick={sendAs("check")} disabled={busy}>
                  Check file
                </s-button>
                <s-button
                  type="submit"
                  onClick={sendAs("import")}
                  variant="primary"
                  disabled={busy || !planActive}
                >
                  Import
                </s-button>
              </s-stack>
            </s-stack>
          </fetcher.Form>
        </s-stack>
      </s-section>
      {result && !result.ok && (
        <s-banner tone="critical" heading="The file was not imported">
          {result.message}
        </s-banner>
      )}
      {result && result.ok && (
        <s-section>
          <s-stack direction="block" gap="base">
            <Summary result={result} />
            {result.problemCount > 0 && (
              <s-stack direction="block" gap="small-200">
                <s-heading>
                  {plural(result.problemCount, "value", "values")} could not be read and{" "}
                  {result.intent === "check" ? "will be" : "were"} left out
                </s-heading>
                <s-unordered-list>
                  {result.problems.map((problem, index) => (
                    <s-list-item key={index}>
                      {problem.where}: {problem.message}
                    </s-list-item>
                  ))}
                </s-unordered-list>
                {result.problemCount > result.problems.length && (
                  <s-text color="subdued">
                    And {(result.problemCount - result.problems.length).toLocaleString("en-US")} more.
                  </s-text>
                )}
              </s-stack>
            )}
          </s-stack>
        </s-section>
      )}
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
