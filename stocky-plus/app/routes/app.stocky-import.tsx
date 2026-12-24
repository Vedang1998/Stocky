import { useEffect, useRef, useState } from "react";
import type {
  ActionFunctionArgs,
  HeadersFunction,
  LoaderFunctionArgs,
} from "react-router";
import { isRouteErrorResponse, useFetcher, useLoaderData, useRouteError } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { describeFailure, requireActivePlanSnapshot } from "../billing/entitlements.server";
import { PlanRequiredBanner } from "../components/PlanRequiredBanner";
import { RouteErrorPage } from "../components/RouteErrorPage";
import { toCsv } from "../lib/csv.server";
import { describeRouteError, isShopifyAuthFlowResponse } from "../lib/route-error";
import { saveBlob } from "../lib/save-blob";
import { readPlanAccess } from "../services/inventory-writes/plan-access.server";
import { readShopProfile } from "../services/purchasing/shop-profile.server";
import { requireUploadContext } from "../services/purchasing/upload-context.server";
import {
  readUploadInTime,
  UPLOAD_DEADLINE_MS,
  waitAfterTimeout,
  withStockyImportSlot,
} from "../services/stocky-import/import-slot.server";
import { authenticate } from "../shopify.server";
import type { AdminAuthentication } from "../services/purchasing/actor.server";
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
/** Most notes in the list to download; one line of a file can have several. */
const MAX_LISTED_PROBLEMS = 10_000;
const MAX_FORM_BYTES = MAX_STOCKY_EXPORT_BYTES + 100_000;
const TOO_LARGE = `The file is larger than ${MAX_STOCKY_EXPORT_BYTES / 1_000_000} MB.`;
const SHOP_CURRENCY_UNKNOWN =
  "Your store's currency could not be read from Shopify, so supplier costs can't be matched to it. Try again in a moment.";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin, db } = await requireAdminTenant({ request });
  return readPlanAccess(db, admin);
};

/** What one turn produced. */
type ImportResult =
  | {
      ok: true;
      intent: "check" | "import";
      counts: Omit<StockyImportCounts, "problems">;
      problems: Array<{ where: string; message: string }>;
      problemCount: number;
      /** Every note as CSV, when the page does not show them all. */
      problemList: string | null;
    }
  | { ok: false; message: string; stopped?: boolean };

/** `waitMs`: how long before this shop can send a file again. */
type ActionResult = ImportResult & { waitMs: number };

const BUSY =
  "ProPo is reading another Stocky export right now. Try again in a minute; nothing was imported.";

const WAITING =
  "Each Stocky upload makes this store wait twice as long as ProPo spent on it, so other stores get a turn. Nothing was imported.";

const TIMED_OUT = `The upload took longer than ${UPLOAD_DEADLINE_MS / 1000} seconds, so nothing was imported. Use a faster connection if you can.`;

const STOPPED =
  "Something went wrong before the import was finished. What was already added stays in ProPo. Import the same file again: it adds what is missing, and nothing twice. If it stops again, contact support.";

export const action = async ({ request }: ActionFunctionArgs): Promise<ActionResult> => {
  // Signed in once, first, from the request's headers alone: no body is read
  // before the slot is taken, only a signed-in shop can take it, and the
  // session token is not checked again after a long upload (S251-7).
  const authenticated = await authenticate.admin(request);
  const result = await withStockyImportSlot(authenticated.session.shop, () =>
    readAndImport(request, authenticated),
  );
  if (result.ok) return { ...result.value, waitMs: result.waitMs };
  return result.reason === "busy"
    ? { ok: false, message: BUSY, waitMs: 0 }
    : { ok: false, message: WAITING, waitMs: result.waitMs };
};

async function readAndImport(
  request: Request,
  authenticated: AdminAuthentication,
): Promise<ImportResult> {
  // Reading stops at the limit, whatever Content-Length says, and at the
  // deadline, so a stalled upload cannot keep the slot (S251-5).
  const body = await readUploadInTime(request, MAX_FORM_BYTES);
  if (body === "timed_out") {
    waitAfterTimeout(authenticated.session.shop);
    return { ok: false, message: TIMED_OUT };
  }
  if (!body) return { ok: false, message: TOO_LARGE };
  const received = new Request(request.url, {
    method: request.method,
    headers: request.headers,
    body,
  });
  // The export is far larger than the tenant guard's default body ceiling
  // (R251-1); the guard reads up to this route's own limit instead.
  const context = await requireUploadContext({
    request: received,
    maxFormBytes: MAX_FORM_BYTES,
    authenticated,
  });
  if (!context) return { ok: false, message: TOO_LARGE };
  const form = await received.formData();
  const intent = form.get("intent") === "import" ? "import" : "check";
  if (intent === "import") await requireActivePlanSnapshot(context.db, context.admin);
  const file = form.get("export");
  if (!(file instanceof Blob) || file.size === 0) {
    return { ok: false, message: "Choose the ZIP file Stocky sent you." };
  }
  if (file.size > MAX_STOCKY_EXPORT_BYTES) return { ok: false, message: TOO_LARGE };
  try {
    const data = readStockyExport(Buffer.from(await file.arrayBuffer()));
    const { currencyCode: shopCurrency } = await readShopProfile(context.admin);
    // Costs of suppliers in the store's currency need to know which it is.
    if (!shopCurrency) return { ok: false, message: SHOP_CURRENCY_UNKNOWN };
    let outcome: StockyImportCounts;
    if (intent === "check") {
      outcome = await previewStockyImport(context.db, data, shopCurrency);
    } else {
      try {
        outcome = await applyStockyImport(context.db, context.actor, data, shopCurrency);
      } catch (error) {
        console.error("[stocky-import] stopped before it was finished:", describeFailure(error));
        return { ok: false, message: STOPPED, stopped: true };
      }
    }
    const { problems, ...counts } = outcome;
    return {
      ok: true,
      intent,
      counts,
      problems: problems.slice(0, SHOWN_PROBLEMS).map((problem) => ({
        where: problem.line > 0 ? `${problem.file}, line ${problem.line}` : problem.file,
        message: problem.message,
      })),
      problemCount: problems.length,
      problemList: problems.length > SHOWN_PROBLEMS ? problemsCsv(problems) : null,
    };
  } catch (error) {
    if (error instanceof StockyExportError) return { ok: false, message: error.message };
    throw error;
  }
}

function problemsCsv(problems: StockyImportCounts["problems"]): string {
  return toCsv(
    ["File", "Line", "Note"],
    problems
      .slice(0, MAX_LISTED_PROBLEMS)
      .map((problem) => [problem.file, problem.line > 0 ? problem.line : null, problem.message]),
  );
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
    `${plural(counts.suppliers.reused, "supplier", "suppliers")} already in ProPo ${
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
    }; ${counts.purchaseOrders.alreadyImported.toLocaleString("en-US")} already imported and kept as they are.`,
    `${plural(counts.averageCosts.set, "variant", "variants")} ${
      will ? "will start" : "started"
    } from Stocky's average cost; ${counts.averageCosts.alreadySet.toLocaleString("en-US")} already had an average in ProPo, kept as it is.`,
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
      }.${will ? " A level changed in ProPo since is set back to Stocky's value." : ""}`,
    );
  }
  if (levels.notInLocations > 0) {
    items.push(
      `${plural(levels.notInLocations, "level row names", "level rows name")} a location that is not in your synced Shopify locations, so ${
        levels.notInLocations === 1 ? "it is" : "they are"
      } left out.`,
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
  const notInCatalog =
    counts.supplierProducts.notInCatalog +
    counts.levels.notInCatalog +
    counts.averageCosts.notInCatalog;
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

/** The notes the page does not show, as a file to go through. */
function MoreNotes({ result, list }: { result: Extract<ActionResult, { ok: true }>; list: string }) {
  const more = result.problemCount - result.problems.length;
  return (
    <s-stack direction="block" gap="small-200" alignItems="start">
      <s-text color="subdued">
        And {more.toLocaleString("en-US")} more.
        {result.problemCount > MAX_LISTED_PROBLEMS &&
          ` The list holds the first ${MAX_LISTED_PROBLEMS.toLocaleString("en-US")}.`}
      </s-text>
      <s-button
        onClick={() =>
          saveBlob(new Blob([list], { type: "text/csv;charset=utf-8" }), "stocky-import-notes.csv")
        }
      >
        Download the list
      </s-button>
    </s-stack>
  );
}

/** A wait in words, rounded up: "40 seconds", "3 minutes". */
function waitInWords(ms: number): string {
  if (ms <= 90_000) return plural(Math.ceil(ms / 1_000), "second", "seconds");
  return plural(Math.ceil(ms / 60_000), "minute", "minutes");
}

/** What is left of the wait an answer gave, counted down from its arrival. */
function useWaitLeft(result: ActionResult | undefined): number {
  const [wait, setWait] = useState({ result, left: result?.waitMs ?? 0 });
  if (wait.result !== result) setWait({ result, left: result?.waitMs ?? 0 });
  useEffect(() => {
    if (!result || result.waitMs <= 0) return;
    const ends = Date.now() + result.waitMs;
    const timer = setInterval(() => {
      const left = Math.max(0, ends - Date.now());
      setWait({ result, left });
      if (left === 0) clearInterval(timer);
    }, 250);
    return () => clearInterval(timer);
  }, [result]);
  return wait.left;
}

export default function StockyImport() {
  const { planActive, planEnded, overLimit } = useLoaderData<typeof loader>();
  const fetcher = useFetcher<typeof action>();
  const result = fetcher.data;
  const waitLeft = useWaitLeft(result);
  const locked = fetcher.state !== "idle" || waitLeft > 0;
  const formRef = useRef<HTMLFormElement>(null);
  // An s-button of type "submit" submits the form before its onClick runs, so
  // the pressed button sends the form itself (issue 418).
  const send = (intent: "check" | "import") => {
    const form = formRef.current;
    if (!form?.reportValidity()) return;
    const data = new FormData(form);
    data.set("intent", intent);
    // At once, so the buttons are off before the second half of a double click.
    void fetcher.submit(data, {
      method: "post",
      encType: "multipart/form-data",
      flushSync: true,
    });
  };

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
            time), your purchase orders, and each product&rsquo;s average cost as the starting point
            for <s-link href="/app/average-costs">Average costs</s-link>. Nothing is changed in
            Shopify.
          </s-paragraph>
          <s-paragraph>
            Purchase orders keep their Stocky number with &ldquo;STOCKY-&rdquo; in front. Importing
            them does not change stock or average costs, since Stocky already counted what was
            received. An order with units still to come stays open: it counts as incoming stock and
            you can receive or close it in ProPo.
          </s-paragraph>
          <s-paragraph>
            Check the file first to see what will happen. Importing again later is safe for
            suppliers, purchase orders and average costs: suppliers already in ProPo keep their
            details, products they already sell keep their terms, purchase orders already imported
            are not added twice, and an average ProPo already has is kept. Planning levels are set
            to Stocky&apos;s values each time, so a level changed in ProPo since then goes back to
            Stocky&apos;s; the level history keeps the earlier value.
          </s-paragraph>
          <form ref={formRef}>
            <s-stack direction="block" gap="base">
              <input
                type="file"
                name="export"
                accept=".zip,application/zip"
                aria-label="Stocky export ZIP file"
                required
              />
              <s-stack direction="inline" gap="small-200">
                {/* React writes disabled={false} into the page as "false", and a
                    Polaris element takes that for disabled. */}
                <s-button
                  onClick={() => send("check")}
                  {...(locked ? { disabled: true } : {})}
                >
                  Check file
                </s-button>
                <s-button
                  onClick={() => send("import")}
                  variant="primary"
                  {...(locked || !planActive ? { disabled: true } : {})}
                >
                  Import
                </s-button>
              </s-stack>
              {waitLeft > 0 && (
                <s-text color="subdued">
                  You can send a file again in {waitInWords(waitLeft)}.
                </s-text>
              )}
            </s-stack>
          </form>
        </s-stack>
      </s-section>
      {result && !result.ok && (
        <s-banner
          tone="critical"
          heading={result.stopped ? "The import stopped partway" : "The file was not imported"}
        >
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
                  {plural(result.problemCount, "note", "notes")} on what{" "}
                  {result.intent === "check" ? "will be" : "was"} left out or changed
                </s-heading>
                <s-unordered-list>
                  {result.problems.map((problem, index) => (
                    <s-list-item key={index}>
                      {problem.where}: {problem.message}
                    </s-list-item>
                  ))}
                </s-unordered-list>
                {result.problemList !== null && <MoreNotes result={result} list={result.problemList} />}
              </s-stack>
            )}
          </s-stack>
        </s-section>
      )}
    </s-page>
  );
}

/** As the app's own, but says what a broken connection means for an import. */
export function ErrorBoundary() {
  const error = useRouteError();
  if (isShopifyAuthFlowResponse(error)) return boundary.error(error);
  return (
    <RouteErrorPage
      view={
        isRouteErrorResponse(error)
          ? describeRouteError(error)
          : {
              status: 500,
              title: "Something went wrong",
              message:
                "If an import was running, part of it may already be in ProPo. Open this page again and import the same file: it adds what is missing, and nothing twice.",
            }
      }
    />
  );
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
