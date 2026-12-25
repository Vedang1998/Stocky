/**
 * An import that takes longer than a proxy in front of the app waits: the
 * request is answered in time, the work goes on, and the page is told what
 * became of it, also when it was opened later or the server was restarted.
 */
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { STOCKY_MANIFEST, stockyCsv, stockyZip, SUPPLIER_COLUMNS, VARIANT_COLUMNS, SUPPLIER_PRODUCT_COLUMNS } from "../../test-utils/stocky-export";
import { HOLD_ANSWER_MS } from "./import-run.server";
import { UPLOAD_DEADLINE_MS } from "./import-slot.server";

type Event = { shop: string; action: string; details: unknown; createdAt: Date };

const mocks = vi.hoisted(() => ({
  shop: "",
  events: [] as Event[],
  apply: vi.fn(),
  proceed: vi.fn(),
}));

/** The purchasing history of one shop, newest first. */
const dbOf = (shop: string) => ({
  purchasingEvent: {
    create: async ({ data }: { data: Omit<Event, "shop" | "createdAt"> }) => {
      mocks.events.unshift({ ...data, shop, createdAt: new Date() });
    },
    findMany: async () => mocks.events.filter((event) => event.shop === shop).slice(0, 1),
  },
});

vi.mock("../../shopify.server", () => ({
  authenticate: { admin: async () => ({ session: { shop: mocks.shop }, admin: {} }) },
}));
vi.mock("../../tenant/require-admin-tenant.server", () => ({
  requireAdminTenant: async () => ({ session: { shop: mocks.shop }, admin: {}, db: dbOf(mocks.shop) }),
}));
vi.mock("../purchasing/upload-context.server", () => ({
  requireUploadContext: async () => ({
    db: dbOf(mocks.shop),
    admin: {},
    actor: { type: "STAFF", id: "1" },
  }),
}));
vi.mock("../purchasing/shop-profile.server", () => ({
  readShopProfile: async () => ({ currencyCode: "CAD", ianaTimezone: "America/Toronto" }),
}));
vi.mock("../inventory-writes/plan-access.server", () => ({ readPlanAccess: async () => ({}) }));
vi.mock("../../billing/entitlements.server", async (original) => ({
  ...(await original<object>()),
  requireActivePlanSnapshot: async () => ({}),
}));
vi.mock("../../sync/sync-status.server", () => ({ readFirstCatalogSync: async () => "done" }));
vi.mock("./stocky-import.server", () => ({
  applyStockyImport: mocks.apply,
  continueStockyImport: mocks.proceed,
  previewStockyImport: vi.fn(),
}));

let route: typeof import("../../routes/app.stocky-import");

/** A server process of its own: nothing an earlier one held in memory is left. */
async function restartServer() {
  vi.resetModules();
  route = await import("../../routes/app.stocky-import");
}

const outcome = (added: number, alreadyImported = 0, left = 0, next: string | null = null) => ({
  purchaseOrders: { added, alreadyImported, left, next },
  problems: [],
});

async function send(shop: string, intent: "import" | "continue" = "import") {
  mocks.shop = shop;
  const zip = stockyZip({
    "manifest.json": STOCKY_MANIFEST,
    "suppliers.csv": stockyCsv(SUPPLIER_COLUMNS, []),
    "supplier_variant_costs.csv": stockyCsv(SUPPLIER_PRODUCT_COLUMNS, []),
    "product_variants.csv": stockyCsv(VARIANT_COLUMNS, []),
  });
  const body = new FormData();
  body.set("intent", intent);
  body.set("export", new File([new Uint8Array(zip)], "stocky.zip"));
  const request = new Request("https://app.example.test/app/stocky-import", { method: "POST", body });
  return route.action({ request, params: {}, context: {} } as unknown as ActionFunctionArgs);
}

function open(shop: string) {
  mocks.shop = shop;
  const request = new Request("https://app.example.test/app/stocky-import");
  return route.loader({ request, params: {}, context: {} } as unknown as LoaderFunctionArgs);
}

/** An import that ends when the test says so. */
function longImport(work = mocks.apply) {
  let finish!: (counts: ReturnType<typeof outcome>) => void;
  let fail!: (error: Error) => void;
  work.mockImplementationOnce(
    () => new Promise((resolve, reject) => ([finish, fail] = [resolve, reject])),
  );
  return { finish: (counts = outcome(3)) => finish(counts), fail: () => fail(new Error("gone")) };
}

/** Sends a file whose import outlasts the request, and returns its id. */
async function sendLong(shop: string, intent: "import" | "continue" = "import"): Promise<string> {
  const work = intent === "import" ? mocks.apply : mocks.proceed;
  const before = work.mock.calls.length;
  const sent = send(shop, intent);
  await vi.waitFor(() => expect(work.mock.calls.length).toBe(before + 1));
  await vi.advanceTimersByTimeAsync(HOLD_ANSWER_MS);
  const answer = await sent;
  if (!("running" in answer)) throw new Error("answered with an outcome");
  return answer.running;
}

beforeEach(async () => {
  mocks.events.length = 0;
  mocks.apply.mockReset();
  mocks.proceed.mockReset();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  await restartServer();
});
afterEach(() => {
  vi.useRealTimers();
});

it("answers in time while the import goes on, and hands over the outcome afterwards", async () => {
  // Cloudflare gives up after 125 seconds.
  expect(UPLOAD_DEADLINE_MS + HOLD_ANSWER_MS).toBeLessThan(120_000);
  const long = longImport();
  const id = await sendLong("a.myshopify.com");

  expect(await open("a.myshopify.com")).toMatchObject({ run: { id, outcome: null }, last: null });
  long.finish();
  await vi.waitFor(async () =>
    expect(await open("a.myshopify.com")).toMatchObject({
      run: { id, outcome: { ok: true, intent: "import", waitMs: expect.any(Number) } },
      last: { finished: true },
      timeZone: "America/Toronto",
    }),
  );
  const { run } = await open("a.myshopify.com");
  expect(run!.outcome!.waitMs).toBeGreaterThanOrEqual(2 * HOLD_ANSWER_MS);
  await vi.advanceTimersByTimeAsync(10_000);
  expect((await open("a.myshopify.com")).run!.outcome!.waitMs).toBe(run!.outcome!.waitMs - 10_000);
});

it("answers a short import with its outcome, as before", async () => {
  mocks.apply.mockResolvedValue(outcome(2));
  expect(await send("a.myshopify.com")).toMatchObject({ ok: true, counts: { purchaseOrders: { added: 2 } } });
});

it("turns into stopped partway when the server is restarted, and the same file can go in again", async () => {
  longImport();
  await sendLong("a.myshopify.com");
  await restartServer();
  expect(await open("a.myshopify.com")).toMatchObject({
    run: null,
    last: { finished: false, orders: null },
  });

  mocks.apply.mockResolvedValue(outcome(1, 2));
  expect(await send("a.myshopify.com")).toMatchObject({ ok: true });
  expect(await open("a.myshopify.com")).toMatchObject({ last: { finished: true, orders: null } });
});

it("turns into stopped partway when a long import fails", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const long = longImport();
  const id = await sendLong("a.myshopify.com");
  long.fail();
  await vi.waitFor(async () =>
    expect(await open("a.myshopify.com")).toMatchObject({
      run: { id, outcome: { ok: false, stopped: true } },
      last: { finished: false },
    }),
  );
  log.mockRestore();
});

it("says how many orders are missing, and from which on, until the last part is in", async () => {
  const long = longImport();
  await sendLong("a.myshopify.com");
  long.finish(outcome(1_000, 0, 1_500, "2001"));
  await vi.waitFor(async () =>
    expect(await open("a.myshopify.com")).toMatchObject({
      run: { outcome: { ok: true, counts: { purchaseOrders: { left: 1_500 } } } },
      last: { finished: false, orders: { done: 1_000, left: 1_500, next: "2001" } },
    }),
  );
  await restartServer();
  const second = longImport(mocks.proceed);
  await sendLong("a.myshopify.com", "continue");
  second.finish(outcome(1_000, 1_000, 500, "3001"));
  await vi.waitFor(async () =>
    expect(await open("a.myshopify.com")).toMatchObject({
      last: { finished: false, orders: { done: 2_000, left: 500, next: "3001" } },
    }),
  );
  await restartServer();
  mocks.proceed.mockResolvedValue(outcome(500, 2_000));
  await send("a.myshopify.com", "continue");
  expect(await open("a.myshopify.com")).toMatchObject({ last: { finished: true } });
});

it("tells a store of its own import only, and another store to try again later", async () => {
  const long = longImport();
  await sendLong("a.myshopify.com");

  expect(await send("a.myshopify.com")).toMatchObject({
    ok: false,
    message: expect.stringContaining("still working on the last Stocky file this store sent"),
  });
  const other = await send("b.myshopify.com");
  expect(other).toMatchObject({
    ok: false,
    message:
      "ProPo is reading another Stocky export right now. Try again in a few minutes; nothing was imported.",
  });
  expect(await open("b.myshopify.com")).toMatchObject({ run: null, last: null });
  long.finish();
  await vi.waitFor(async () =>
    expect(await open("a.myshopify.com")).toMatchObject({ last: { finished: true } }),
  );
  expect(await open("b.myshopify.com")).toMatchObject({ run: null, last: null });
  expect(mocks.apply).toHaveBeenCalledOnce();
});
