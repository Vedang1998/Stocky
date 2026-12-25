import { useEffect, useRef, useState } from "react";
import type {
  ActionFunctionArgs,
  ClientActionFunctionArgs,
  ClientLoaderFunctionArgs,
  HeadersFunction,
  LoaderFunctionArgs,
} from "react-router";
import {
  isRouteErrorResponse,
  useFetcher,
  useLoaderData,
  useRouteError,
} from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { describeFailure, requireActivePlanSnapshot } from "../billing/entitlements.server";
import { PlanRequiredBanner } from "../components/PlanRequiredBanner";
import { RouteErrorPage } from "../components/RouteErrorPage";
import { toCsv } from "../lib/csv.server";
import { formatMoment } from "../lib/purchasing/display";
import { describeRouteError, isShopifyAuthFlowResponse } from "../lib/route-error";
import { saveBlob } from "../lib/save-blob";
import { SYNC_CATALOG_HINT } from "../lib/sync-copy";
import { readPlanAccess } from "../services/inventory-writes/plan-access.server";
import { readShopProfile } from "../services/purchasing/shop-profile.server";
import { requireUploadContext } from "../services/purchasing/upload-context.server";
import {
  beginRun,
  endRun,
  HOLD_ANSWER_MS,
  latestRun,
  readLastImport,
  recordImportStarted,
  recordPartAdded,
  type LastImport,
} from "../services/stocky-import/import-run.server";
import {
  readUploadInTime,
  UPLOAD_DEADLINE_MS,
  waitAfterTimeout,
  withStockyImportSlot,
} from "../services/stocky-import/import-slot.server";
import { countUnknownProducts } from "../services/stocky-import/other-store.server";
import { authenticate } from "../shopify.server";
import type { AdminAuthentication } from "../services/purchasing/actor.server";
import {
  MAX_STOCKY_EXPORT_BYTES,
  readStockyExport,
  StockyExportError,
} from "../services/stocky-import/stocky-export.server";
import {
  applyStockyImport,
  continueStockyImport,
  previewStockyImport,
  type StockyImportCounts,
} from "../services/stocky-import/stocky-import.server";
import { readFirstCatalogSync, type FirstCatalogSync } from "../sync/sync-status.server";
import { requireAdminTenant } from "../tenant/require-admin-tenant.server";

const SHOWN_PROBLEMS = 20;
/** Most notes in the list to download; one line of a file can have several. */
const MAX_LISTED_PROBLEMS = 10_000;
const MAX_FORM_BYTES = MAX_STOCKY_EXPORT_BYTES + 100_000;
const TOO_LARGE = `The file is larger than ${MAX_STOCKY_EXPORT_BYTES / 1_000_000} MB.`;
const SHOP_CURRENCY_UNKNOWN =
  "Your store's currency could not be read from Shopify, so supplier costs can't be matched to it. Try again in a moment.";

/**
 * An import leaves out every product and location ProPo does not know, and all
 * purchase orders without locations, so it waits for the store's first sync.
 */
const CATALOG_NOT_READ: Record<
  Exclude<FirstCatalogSync, "done">,
  { tone: "info" | "warning"; heading: string; text: string }
> = {
  under_way: {
    tone: "info",
    heading: "ProPo is still reading your products from Shopify",
    text: "You can import as soon as that is done, so that nothing in your file is left out. A large catalog can take a while. This page looks again by itself.",
  },
  stopped: {
    tone: "warning",
    heading: "Your products have not been read from Shopify yet",
    text: `The sync of your products and locations did not finish, and an import now would leave out products and purchase orders. ${SYNC_CATALOG_HINT}, then come back here when it is done.`,
  },
};

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin, db, session, tenant } = await requireAdminTenant({ request });
  const run = latestRun<ActionResult>(session.shop);
  // `stale`: kept from an earlier answer (see clientLoader).
  const access = { ...(await readPlanAccess(db, admin)), stale: false };
  // The page asks again and again while an import runs: only what it needs then.
  if (run && !run.outcome) {
    return { ...access, run, last: null, timeZone: null, firstSync: "done" as const };
  }
  const [last, firstSync] = await Promise.all([readLastImport(db), readFirstCatalogSync(tenant)]);
  // The time zone only words a date: without Shopify's answer, a running import
  // keeps its page.
  const profile = last ? await readShopProfile(admin).catch(() => null) : null;
  const timeZone = profile?.ianaTimezone ?? null;
  return { ...access, run, last, timeZone, firstSync };
};

/**
 * "import" starts from the top; "continue" adds the next purchase orders of an
 * import whose first part is done.
 */
type Intent = "check" | "import" | "continue";

/** What one turn produced. */
type ImportResult =
  | {
      ok: true;
      intent: Intent;
      counts: Omit<StockyImportCounts, "problems">;
      problems: Array<{ where: string; message: string }>;
      problemCount: number;
      /** Every note as CSV, when the page does not show them all. */
      problemList: string | null;
      /**
       * Products the file names when none is known in this store, else 0. An
       * import of such a file is answered with a check until it is confirmed.
       */
      unknownProducts: number;
    }
  | {
      ok: false;
      message: string;
      /** Part of the import may be in ProPo. */
      stopped?: boolean;
      /** Sending the same again later can work: a running import does so by itself. */
      retry?: boolean;
    };

/** `waitMs`: how long before this shop can send a file again. */
type ActionResult = ImportResult & { waitMs: number };

/** What the page is told: the outcome, or which import is still running. */
type Answer = ActionResult | { running: string };

const BUSY =
  "ProPo is reading another Stocky export right now. Try again in a few minutes; nothing was imported.";

const OWN_RUNNING =
  "ProPo is still working on the last Stocky file this store sent. This one was not read. Try again when that is done.";

const WAITING =
  "Each Stocky upload makes this store wait twice as long as ProPo spent on it, so other stores get a turn. Nothing was imported.";

const TIMED_OUT = `The upload took longer than ${UPLOAD_DEADLINE_MS / 1000} seconds, so nothing in it was imported. Use a faster connection if you can.`;

const STOPPED =
  "Something went wrong before the import was finished. What was already added stays in ProPo. Go on, or import the same file again later: only what is missing is added, and nothing twice. If it stops again, contact support.";

/** An import that is gone without an outcome, as after a restart of the server. */
const LOST: ActionResult = { ok: false, message: STOPPED, stopped: true, retry: true, waitMs: 0 };

const CONNECTION_LOST =
  "The connection to ProPo broke before the answer arrived. What was already added stays in ProPo. Check your connection, then go on, or import the same file again later: only what is missing is added, and nothing twice.";

export const action = async ({ request }: ActionFunctionArgs): Promise<Answer> => {
  // Signed in once, first, from the request's headers alone: no body is read
  // before the slot is taken, only a signed-in shop can take it, and the
  // session token is not checked again after a long upload (S251-7).
  const authenticated = await authenticate.admin(request);
  const { shop } = authenticated.session;
  let started!: (run: string) => void;
  const run = new Promise<string>((resolve) => (started = resolve));
  const outcome = takeTurn(request, authenticated, () => {
    const id = beginRun(shop);
    started(id);
    return id;
  });
  const stillRunning = run.then(
    (id) =>
      new Promise<Answer>((resolve) => {
        const timer = setTimeout(() => resolve({ running: id }), HOLD_ANSWER_MS);
        const stop = () => clearTimeout(timer);
        outcome.then(stop, stop);
      }),
  );
  return Promise.race([outcome, stillRunning]);
};

/** One turn from upload to outcome. `begin` is called once an import starts. */
async function takeTurn(
  request: Request,
  authenticated: AdminAuthentication,
  begin: () => string,
): Promise<ActionResult> {
  const { shop } = authenticated.session;
  let run: string | null = null;
  const result = await withStockyImportSlot(shop, () =>
    readAndImport(request, authenticated, () => (run = begin())),
  ).catch((error: unknown) => {
    // Whatever happens, an import that is over is never shown as running.
    if (run !== null) endRun(shop, run, LOST);
    throw error;
  });
  if (!result.ok) {
    if (result.reason === "wait") {
      return { ok: false, message: WAITING, retry: true, waitMs: result.waitMs };
    }
    const message = result.reason === "own" ? OWN_RUNNING : BUSY;
    return { ok: false, message, retry: true, waitMs: 0 };
  }
  const outcome = { ...result.value, waitMs: result.waitMs };
  if (run !== null) endRun(shop, run, outcome);
  return outcome;
}

const PROXY_GAVE_UP: ReadonlySet<number> = new Set([502, 503, 504, 520, 521, 522, 523, 524]);

/**
 * What fetch() throws when no answer arrives, in every browser, or the error
 * page of a proxy that got none from ProPo.
 */
function isUnanswered(error: unknown): boolean {
  return (
    error instanceof TypeError || (isRouteErrorResponse(error) && PROXY_GAVE_UP.has(error.status))
  );
}

/** What the open page shows; null when it is not open. */
let shown: Awaited<ReturnType<typeof loader>> | null = null;

/** The open page keeps its file while it cannot reach ProPo, and asks again. */
export const clientLoader = async ({ serverLoader }: ClientLoaderFunctionArgs) => {
  try {
    return await serverLoader<typeof loader>();
  } catch (error) {
    if (shown === null || !isUnanswered(error)) throw error;
    return { ...shown, stale: true };
  }
};

/**
 * The page is asked for again after a file was sent; the app around it, which
 * has no answer of its own for a lost connection, is not.
 */
export const shouldRevalidate = () => true;

/** A connection that drops for a moment does not end an import of many parts. */
export const clientAction = async ({
  serverAction,
}: ClientActionFunctionArgs): Promise<Answer> => {
  try {
    return (await serverAction()) as Answer;
  } catch (error) {
    if (!isUnanswered(error)) throw error;
    return { ok: false, message: CONNECTION_LOST, stopped: true, retry: true, waitMs: 0 };
  }
};

async function readAndImport(
  request: Request,
  authenticated: AdminAuthentication,
  begin: () => void,
): Promise<ImportResult> {
  // Reading stops at the limit, whatever Content-Length says, and at the
  // deadline, so a stalled upload cannot keep the slot (S251-5).
  const body = await readUploadInTime(request, MAX_FORM_BYTES);
  if (body === "timed_out") {
    waitAfterTimeout(authenticated.session.shop);
    return { ok: false, message: TIMED_OUT, retry: true };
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
  const asked = form.get("intent");
  let intent: Intent = asked === "import" || asked === "continue" ? asked : "check";
  if (intent !== "check") await requireActivePlanSnapshot(context.db, context.admin);
  const file = form.get("export");
  if (!(file instanceof Blob) || file.size === 0) {
    return { ok: false, message: "Choose the ZIP file Stocky sent you." };
  }
  if (file.size > MAX_STOCKY_EXPORT_BYTES) return { ok: false, message: TOO_LARGE };
  if (intent === "import") {
    const firstSync = await readFirstCatalogSync(context.tenant);
    if (firstSync !== "done") return { ok: false, message: CATALOG_NOT_READ[firstSync].text };
  }
  try {
    const data = readStockyExport(Buffer.from(await file.arrayBuffer()));
    const profile = await readShopProfile(context.admin).catch(() => null);
    const shopCurrency = profile?.currencyCode;
    // Costs of suppliers in the store's currency need to know which it is.
    if (!shopCurrency) return { ok: false, message: SHOP_CURRENCY_UNKNOWN, retry: true };
    const unknownProducts =
      intent === "continue" ? 0 : await countUnknownProducts(context.db, data);
    if (unknownProducts > 0 && form.get("anyway") !== "yes") intent = "check";
    let outcome: StockyImportCounts;
    if (intent === "check") {
      outcome = await previewStockyImport(context.db, data, shopCurrency);
    } else {
      try {
        begin();
        if (intent === "import") await recordImportStarted(context.db, context.actor);
        const run = intent === "import" ? applyStockyImport : continueStockyImport;
        outcome = await run(context.db, context.actor, data, shopCurrency);
        await recordPartAdded(context.db, context.actor, outcome.purchaseOrders);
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
      unknownProducts,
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

function Summary({ result }: { result: Success }) {
  const { counts, intent } = result;
  const will = intent === "check";
  const partial = counts.purchaseOrders.left > 0;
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
  if (counts.purchaseOrders.withoutRate > 0) {
    items.push(
      `${plural(counts.purchaseOrders.withoutRate, "open purchase order is", "open purchase orders are")} in another currency and came in without an exchange rate. The notes on each order say what to do.`,
    );
  }
  if (counts.purchaseOrders.relocated > 0) {
    items.push(
      `${plural(counts.purchaseOrders.relocated, "purchase order", "purchase orders")} had no receive location in this store and were set to ${counts.purchaseOrders.relocatedTo}.`,
    );
  }
  const notInCatalog =
    counts.supplierProducts.notInCatalog +
    counts.levels.notInCatalog +
    counts.averageCosts.notInCatalog;
  return (
    <s-banner
      tone={will || partial ? "info" : "success"}
      heading={will ? "What the import will do" : partial ? "What was added" : "Import finished"}
    >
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

function Notes({ result, on }: { result: Success; on: string }) {
  if (result.problemCount === 0) return null;
  return (
    <s-stack direction="block" gap="small-200">
      <s-heading>
        {plural(result.problemCount, "note", "notes")} {on}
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
  );
}

/** The notes the page does not show, as a file to go through. */
function MoreNotes({ result, list }: { result: Success; list: string }) {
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

/** What is left of `waitMs`, counted down from the arrival of `result`. */
function useWaitLeft(result: ActionResult | undefined, waitMs: number): number {
  const [wait, setWait] = useState({ result, left: waitMs });
  if (wait.result !== result) setWait({ result, left: waitMs });
  useEffect(() => {
    if (!result || waitMs <= 0) return;
    const ends = Date.now() + waitMs;
    const timer = setInterval(() => {
      const left = Math.max(0, ends - Date.now());
      setWait({ result, left });
      if (left === 0) clearInterval(timer);
    }, 250);
    return () => clearInterval(timer);
  }, [result, waitMs]);
  return wait.left;
}

/** The least a running import waits after a refusal. */
const RETRY_AFTER_MS = 15_000;
/** Refusals in a row after which it stops and says why. */
const MAX_RETRIES = 20;

type Success = Extract<ActionResult, { ok: true }>;
type Failure = Extract<ActionResult, { ok: false }>;

/** What the merchant started with one press, over all its turns. */
type Run = {
  /** Null when the import was started from another page. */
  file: File | null;
  /** What the last turn sent, or the next one will. */
  intent: Intent;
  /** The merchant wants a file in that names no product of this store. */
  anyway: boolean;
  /**
   * "following": the import goes on in ProPo and the page asks for its outcome.
   * "waiting": the next turn starts by itself after the wait.
   */
  phase: "sending" | "following" | "waiting" | "ended";
  /** The import followed last. */
  id: string | null;
  /** The answer to a file already taken in. */
  answered: Answer | undefined;
  /** What the last turn came to. */
  last: ActionResult | undefined;
  /** All turns together. */
  total: Success | null;
  /** The last part after the first one. Its notes hold those of the parts before it. */
  later: Success | null;
  /** Why the last turn did nothing. */
  failure: Failure | null;
  /** Refusals in a row. */
  retries: number;
};

/** The first part's answer with what a later part added. */
function withPart(total: Success, part: Success): Success {
  const [before, added] = [total.counts, part.counts];
  return {
    ...total,
    counts: {
      ...before,
      suppliers: {
        ...before.suppliers,
        fromVendors: before.suppliers.fromVendors + added.suppliers.fromVendors,
      },
      purchaseOrders: {
        ...before.purchaseOrders,
        // Counts the orders of a turn whose answer was lost on the way as well.
        added:
          added.purchaseOrders.alreadyImported +
          added.purchaseOrders.added -
          before.purchaseOrders.alreadyImported,
        open: before.purchaseOrders.open + added.purchaseOrders.open,
        withoutRate: before.purchaseOrders.withoutRate + added.purchaseOrders.withoutRate,
        relocated: before.purchaseOrders.relocated + added.purchaseOrders.relocated,
        relocatedTo: before.purchaseOrders.relocatedTo ?? added.purchaseOrders.relocatedTo,
        left: added.purchaseOrders.left,
        next: added.purchaseOrders.next,
      },
    },
  };
}

const FROM_ANOTHER_PAGE: Run = {
  file: null,
  intent: "import",
  anyway: false,
  phase: "following",
  id: null,
  answered: undefined,
  last: undefined,
  total: null,
  later: null,
  failure: null,
  retries: 0,
};

function afterAnswer(run: Run, answer: ActionResult): Run {
  const next = { ...run, last: answer };
  if (!answer.ok) {
    // Only an import that is under way goes on by itself.
    const again = answer.retry && run.total !== null && run.retries < MAX_RETRIES;
    return {
      ...next,
      phase: again ? "waiting" : "ended",
      // Refused after a turn that stopped partway: what that turn added is in.
      failure: run.failure?.stopped ? { ...answer, stopped: true } : answer,
      retries: run.retries + 1,
    };
  }
  // Also the answer to an import of a file that looks like another store's.
  if (answer.intent === "check") {
    return { ...next, total: answer, failure: null, retries: 0, intent: "check", phase: "ended" };
  }
  const total = run.total ? withPart(run.total, answer) : answer;
  const more = total.counts.purchaseOrders.left > 0;
  return {
    ...next,
    total,
    later: run.total ? answer : null,
    failure: null,
    retries: 0,
    intent: more ? "continue" : run.intent,
    phase: more && run.file ? "waiting" : "ended",
  };
}

/** "3,000 of 7,375 purchase orders are in ProPo." */
function ordersSoFar({ counts: { purchaseOrders } }: Success): string {
  return ordersIn(purchaseOrders.alreadyImported + purchaseOrders.added, purchaseOrders.left);
}

function ordersIn(done: number, left: number): string {
  const all = done + left;
  return `${done.toLocaleString("en-US")} of ${plural(all, "purchase order is", "purchase orders are")} in ProPo.`;
}

function Progress({ run, waitLeft }: { run: Run; waitLeft: number }) {
  return (
    <s-banner tone="info" heading="The import is running">
      <s-stack direction="block" gap="small-200">
        {run.total && (
          <s-text>
            {ordersSoFar(run.total)}{" "}
            {run.phase === "waiting"
              ? `The next ones follow in ${waitInWords(waitLeft)}.`
              : "ProPo is adding the next ones."}
          </s-text>
        )}
        {run.phase === "following" && (
          <s-text>This is a large file, so it can take several minutes.</s-text>
        )}
        <s-text>
          Keep this page open until the import is finished. If you leave, what was added stays in
          ProPo, and this page says how far the import came when you open it again.
        </s-text>
      </s-stack>
    </s-banner>
  );
}

/** How the store's last import ended, for a page that did not follow it. */
function LastImportNote({ last, timeZone }: { last: LastImport; timeZone: string | null }) {
  const at = formatMoment(last.at, timeZone);
  if (last.finished) {
    return <s-text color="subdued">The last import from Stocky finished on {at}.</s-text>;
  }
  const { orders } = last;
  return (
    <s-banner tone="warning" heading="The last import did not finish">
      <s-stack direction="block" gap="small-200">
        <s-text>
          {orders
            ? // A part that was cut off, or that is still waited for, is not counted.
              `On ${at}, at least ${ordersIn(orders.done, orders.left)}`
            : `It started on ${at} and stopped partway. What it added is in ProPo.`}
        </s-text>
        <s-text>{IMPORT_THE_REST}</s-text>
      </s-stack>
    </s-banner>
  );
}

const IMPORT_THE_REST =
  "Choose the same file and press Import. ProPo adds only what is missing, and nothing twice.";

/** "4,375 are missing, from purchase order 3001 in the file on." */
function missingOrders({ left, next }: { left: number; next: string | null }): string {
  return `${left.toLocaleString("en-US")} ${left === 1 ? "is" : "are"} missing${
    next === null ? "" : `, from purchase order ${next} in the file on`
  }.`;
}

/** How often the page asks for what it waits for: an import's outcome, or the first sync. */
const ASK_EVERY_MS = 10_000;

export default function StockyImport() {
  const loaded = useLoaderData<typeof loader>();
  // Asks for this page's data alone. Once it has, both are read again after
  // every file sent, so its answer is never the older one.
  const asking = useFetcher<typeof loader>();
  const data = asking.data ?? loaded;
  const { planActive, planEnded, overLimit, run: latest, last, timeZone, firstSync } = data;
  useEffect(() => {
    shown = data;
    return () => {
      shown = null;
    };
  }, [data]);
  const fetcher = useFetcher<typeof action>();
  const answer = fetcher.data;
  const [run, setRun] = useState<Run | null>(null);
  // Otherwise what the page knows about the latest import is from before.
  const settled = fetcher.state === "idle" && !data.stale;
  if (run?.phase === "sending" && answer && run.answered !== answer) {
    const answered = { ...run, answered: answer };
    setRun(
      "running" in answer
        ? { ...answered, phase: "following", id: answer.running }
        : afterAnswer(answered, answer),
    );
  } else if (run?.phase === "following" && settled) {
    if (latest?.id === run.id) {
      if (latest.outcome) setRun(afterAnswer(run, latest.outcome));
    } else {
      setRun(last?.finished ? null : afterAnswer(run, { ...LOST }));
    }
  } else if (run?.phase !== "sending" && settled && latest && !latest.outcome && latest.id !== run?.id) {
    // This page's own, whose answer was lost on the way, or one from another page.
    const own = run && run.intent !== "check" && (run.phase === "waiting" || run.failure?.stopped);
    setRun({ ...(own ? run : FROM_ANOTHER_PAGE), phase: "following", id: latest.id });
  }
  const asksAgain = run?.phase === "following" || firstSync === "under_way";
  const { load } = asking;
  useEffect(() => {
    if (!asksAgain) return;
    const timer = setInterval(() => void load("."), ASK_EVERY_MS);
    return () => clearInterval(timer);
  }, [asksAgain, load]);
  const result = run?.last;
  // A running import is not sent again at once after a refusal without a wait.
  const pause = run?.total && result && !result.ok ? RETRY_AFTER_MS : 0;
  const waitLeft = useWaitLeft(result, Math.max(result?.waitMs ?? 0, pause));
  const running = run !== null && run.phase !== "ended";
  const locked = running || fetcher.state !== "idle" || waitLeft > 0;
  const formRef = useRef<HTMLFormElement>(null);
  // An s-button of type "submit" submits the form before its onClick runs, so
  // the pressed button sends the form itself (issue 418).
  const start = (intent: "check" | "import") => {
    const form = formRef.current;
    if (!form?.reportValidity()) return;
    const file = new FormData(form).get("export") as File;
    send({ ...FROM_ANOTHER_PAGE, file, intent, id: run?.id ?? null, answered: answer });
  };
  const send = (next: Run, flushSync = true) => {
    const data = new FormData();
    data.set("intent", next.intent);
    data.set("export", next.file!);
    if (next.anyway) data.set("anyway", "yes");
    setRun({ ...next, phase: "sending" });
    void fetcher.submit(data, {
      method: "post",
      encType: "multipart/form-data",
      // At once, so the buttons are off before the second half of a double click.
      flushSync,
      // Only this page's data, by its own shouldRevalidate: a reload of the app
      // around it that finds no connection would replace the page, and its
      // file, with an error.
      defaultShouldRevalidate: false,
    });
  };
  const due = run?.phase === "waiting" && fetcher.state === "idle" && waitLeft === 0;
  useEffect(() => {
    // An effect cannot flush, and nothing can be pressed meanwhile.
    if (due && run) send(run, false);
  });

  const total = run?.total ?? null;
  const failure = run?.phase === "ended" ? run.failure : null;
  const partway = run !== null && run.intent !== "check" && (failure?.stopped || total !== null);

  return (
    <s-page heading="Import from Stocky">
      <s-link slot="breadcrumb-actions" href="/app/suppliers">
        Suppliers
      </s-link>
      {!planActive && (
        <PlanRequiredBanner records="Suppliers" ended={planEnded} overLimit={overLimit} />
      )}
      {firstSync !== "done" && (
        <s-banner
          tone={CATALOG_NOT_READ[firstSync].tone}
          heading={CATALOG_NOT_READ[firstSync].heading}
        >
          <s-stack direction="block" gap="small-200" alignItems="start">
            <s-text>{CATALOG_NOT_READ[firstSync].text}</s-text>
            <s-text>Check file already works, but it counts only the products read so far.</s-text>
            <s-link href="/app">See the sync on Home</s-link>
          </s-stack>
        </s-banner>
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
          <s-paragraph>
            Press Import once. A long purchase order history is added in parts of up to 1,000
            orders with a short wait in between; ProPo goes on by itself and shows how far it is, as
            long as this page stays open.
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
                  onClick={() => start("check")}
                  {...(locked ? { disabled: true } : {})}
                >
                  Check file
                </s-button>
                <s-button
                  onClick={() => start("import")}
                  variant="primary"
                  {...(locked || !planActive || firstSync !== "done" ? { disabled: true } : {})}
                >
                  Import
                </s-button>
              </s-stack>
              {waitLeft > 0 && !running && (
                <s-text color="subdued">
                  You can send a file again in {waitInWords(waitLeft)}.
                </s-text>
              )}
            </s-stack>
          </form>
        </s-stack>
      </s-section>
      {running && run.intent !== "check" && <Progress run={run} waitLeft={waitLeft} />}
      {failure && (
        <s-banner
          tone="critical"
          heading={partway ? "The import stopped partway" : "The file was not imported"}
        >
          <s-stack direction="block" gap="small-200" alignItems="start">
            {total && <s-text>{ordersSoFar(total)}</s-text>}
            {partway && !run.file ? (
              <s-text>What it added is in ProPo. {IMPORT_THE_REST}</s-text>
            ) : (
              <s-text>{failure.message}</s-text>
            )}
            {partway && run.file && (
              <s-button
                onClick={() => send({ ...run, retries: 0 })}
                {...(locked ? { disabled: true } : {})}
              >
                Go on
              </s-button>
            )}
          </s-stack>
        </s-banner>
      )}
      {run === null && last && <LastImportNote last={last} timeZone={timeZone} />}
      {run?.phase === "ended" && !failure && total && total.counts.purchaseOrders.left > 0 && (
        <s-banner tone="warning" heading="Some purchase orders are not in ProPo yet">
          <s-stack direction="block" gap="small-200">
            <s-text>
              {ordersSoFar(total)} {missingOrders(total.counts.purchaseOrders)}
            </s-text>
            <s-text>{IMPORT_THE_REST}</s-text>
          </s-stack>
        </s-banner>
      )}
      {run?.phase === "ended" && !failure && total && (
        <s-section>
          <s-stack direction="block" gap="base">
            {total.intent === "check" && total.unknownProducts > 0 && (
              <s-banner tone="warning" heading="This export may be from another store">
                <s-stack direction="block" gap="small-200" alignItems="start">
                  <s-text>
                    {total.unknownProducts === 1
                      ? "It names 1 product, and ProPo does not know it in this store."
                      : `It names ${total.unknownProducts.toLocaleString("en-US")} products, and ProPo knows none of them in this store.`}{" "}
                    Nothing was imported. If the export is from another Shopify store, choose
                    this store&rsquo;s file. If ProPo is still reading your products from
                    Shopify, wait until that is done.
                  </s-text>
                  <s-text>
                    Imported anyway, its placed purchase orders and their suppliers cannot be
                    deleted again, only cancelled or archived.
                  </s-text>
                  {run.file && planActive && (
                    <s-button
                      onClick={() =>
                        send({ ...run, intent: "import", anyway: true, total: null, retries: 0 })
                      }
                      {...(locked ? { disabled: true } : {})}
                    >
                      Import anyway
                    </s-button>
                  )}
                </s-stack>
              </s-banner>
            )}
            <Summary result={total} />
            <Notes
              result={total}
              on={`on what ${total.intent === "check" ? "will be" : "was"} left out or changed`}
            />
            {run.later && <Notes result={run.later} on="from the later parts of the import" />}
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
        isRouteErrorResponse(error) && !isUnanswered(error)
          ? describeRouteError(error)
          : {
              status: 500,
              title: "Something went wrong",
              message:
                "If an import was running, it may still go on, or part of it may be in ProPo. Open this page again: it says how far the import came. Importing the same file again adds what is missing, and nothing twice.",
            }
      }
    />
  );
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
