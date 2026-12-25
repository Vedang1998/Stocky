/**
 * What the Stocky import page answers once a file is read: every note is
 * available, not only the first ones, and an import that stops partway says
 * what that means instead of claiming that nothing was imported.
 */
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import type { ActionFunctionArgs, ClientActionFunctionArgs } from "react-router";
import { beforeEach, expect, it, vi } from "vitest";
import {
  PURCHASE_ORDER_ITEM_COLUMNS,
  STOCKY_MANIFEST,
  stockyCsv,
  stockyZip,
  SUPPLIER_COLUMNS,
  SUPPLIER_PRODUCT_COLUMNS,
  VARIANT_COLUMNS,
} from "../../test-utils/stocky-export";
import type { StockyExport, StockyProblem } from "./stocky-export.server";

const mocks = vi.hoisted(() => ({ apply: vi.fn(), proceed: vi.fn(), preview: vi.fn(), profile: vi.fn(), routeError: vi.fn(), known: vi.fn(), firstSync: vi.fn(), shop: 0 }));

vi.mock("../../shopify.server", () => ({
  // A shop of its own for each upload, so that none waits for its next turn.
  authenticate: { admin: async () => ({ session: { shop: `shop-${mocks.shop++}` }, admin: {} }) },
}));
vi.mock("../purchasing/upload-context.server", () => ({
  requireUploadContext: async () => ({ db: { purchasingEvent: { create: async () => ({}) }, shopifyVariantFact: { findFirst: mocks.known } }, admin: {}, actor: { type: "STAFF", id: "1" } }),
}));
vi.mock("../purchasing/shop-profile.server", () => ({
  readShopProfile: mocks.profile,
}));
vi.mock("../../billing/entitlements.server", async (original) => ({
  ...(await original<object>()),
  requireActivePlanSnapshot: async () => ({}),
}));
vi.mock("../../sync/sync-status.server", () => ({ readFirstCatalogSync: mocks.firstSync }));
vi.mock("./stocky-import.server", () => ({
  applyStockyImport: mocks.apply,
  continueStockyImport: mocks.proceed,
  previewStockyImport: mocks.preview,
}));
vi.mock("react-router", async (original) => ({
  ...(await original<object>()),
  useRouteError: mocks.routeError,
}));

const { action, clientAction, ErrorBoundary } = await import("../../routes/app.stocky-import");

const counts = { suppliers: { created: 0 }, purchaseOrders: { added: 0, alreadyImported: 0, left: 0, next: null } };
const withNotes = (problems: StockyProblem[]) => async (_db: unknown, data: StockyExport) => ({
  ...counts,
  problems: [...data.problems, ...problems],
});

function send(
  intent: "check" | "import" | "continue",
  { averages = [], anyway = false }: { averages?: string[]; anyway?: boolean } = {},
) {
  const zip = stockyZip({
    "manifest.json": STOCKY_MANIFEST,
    "suppliers.csv": stockyCsv(SUPPLIER_COLUMNS, []),
    "supplier_variant_costs.csv": stockyCsv(SUPPLIER_PRODUCT_COLUMNS, []),
    "product_variants.csv": stockyCsv(
      VARIANT_COLUMNS,
      averages.map((id) => ({ "Variant Shopify ID": id, "Average cost": "2.50" })),
    ),
    "purchase_order_items.csv": stockyCsv(PURCHASE_ORDER_ITEM_COLUMNS, []),
  });
  const body = new FormData();
  body.set("intent", intent);
  if (anyway) body.set("anyway", "yes");
  body.set("export", new File([new Uint8Array(zip)], "stocky.zip"));
  const request = new Request("https://app.example.test/app/stocky-import", { method: "POST", body });
  return action({ request, params: {}, context: {} } as unknown as ActionFunctionArgs);
}

const notes = (count: number): StockyProblem[] =>
  Array.from({ length: count }, (_, i) => ({ file: "suppliers.csv", line: i, message: `Note, ${i}` }));

beforeEach(() => {
  mocks.apply.mockReset();
  mocks.proceed.mockReset();
  mocks.preview.mockReset();
  mocks.known.mockReset();
  mocks.profile.mockReset().mockResolvedValue({ currencyCode: "CAD" });
  mocks.firstSync.mockReset().mockResolvedValue("done");
});

it("hands over the whole list of notes when the page shows only some", async () => {
  mocks.preview.mockImplementation(withNotes(notes(21)));
  const result = await send("check");
  expect(result).toMatchObject({ ok: true, problemCount: 21 });
  if ("running" in result || !result.ok) throw new Error("refused");
  expect(result.problems).toHaveLength(20);
  const lines = result.problemList!.trim().split("\r\n");
  expect(lines).toHaveLength(22);
  expect([lines[0], lines[1], lines[21]]).toEqual([
    "File,Line,Note",
    'suppliers.csv,,"Note, 0"',
    'suppliers.csv,20,"Note, 20"',
  ]);
});

it("sends no list when the page shows every note", async () => {
  mocks.preview.mockImplementation(withNotes(notes(20)));
  expect(await send("check")).toMatchObject({ ok: true, problemCount: 20, problemList: null });
});

it("says that an import stopped partway keeps what it added, and logs why", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  mocks.apply.mockRejectedValue(new Error("connection lost"));
  expect(await send("import")).toMatchObject({
    ok: false,
    stopped: true,
    message: expect.stringContaining("What was already added stays in ProPo. Go on, or import the same file again later"),
  });
  expect(log).toHaveBeenCalledWith(
    "[stocky-import] stopped before it was finished:",
    "Error: connection lost",
  );
  log.mockRestore();
});

it("goes on with the next part without starting the import again", async () => {
  mocks.proceed.mockResolvedValue({ ...counts, problems: [] });
  expect(await send("continue")).toMatchObject({ ok: true, intent: "continue" });
  expect(mocks.apply).not.toHaveBeenCalled();
  expect(mocks.proceed).toHaveBeenCalledOnce();
});

it("imports nothing before the store's products are read, but still checks the file", async () => {
  mocks.preview.mockResolvedValue({ ...counts, problems: [] });
  for (const firstSync of ["under_way", "stopped"]) {
    mocks.firstSync.mockResolvedValue(firstSync);
    expect(await send("import")).toMatchObject({
      ok: false,
      message: expect.stringContaining(firstSync === "stopped" ? "Choose Sync catalog" : "as soon as that is done"),
    });
    expect(await send("check")).toMatchObject({ ok: true, intent: "check" });
  }
  expect(mocks.apply).not.toHaveBeenCalled();
});

it("lets an import go on when Shopify does not answer for a moment", async () => {
  mocks.profile.mockRejectedValue(new Error("Throttled"));
  expect(await send("continue")).toMatchObject({ ok: false, retry: true });
  expect(mocks.proceed).not.toHaveBeenCalled();
});

it("lets an import go on after a dropped connection, and leaves other failures to the page", async () => {
  const failing = (error: unknown) =>
    clientAction({ serverAction: () => Promise.reject(error) } as unknown as ClientActionFunctionArgs);
  expect(await failing(new TypeError("Failed to fetch"))).toMatchObject({
    ok: false,
    stopped: true,
    retry: true,
  });
  const proxyPage = (status: number) => ({ status, statusText: "", internal: false, data: "<html>" });
  for (const status of [503, 524]) {
    expect(await failing(proxyPage(status))).toMatchObject({ stopped: true, retry: true });
  }
  await expect(failing(proxyPage(500))).rejects.toMatchObject({ status: 500 });
  const refusal = new Response("Your plan has ended.", { status: 403 });
  await expect(failing(refusal)).rejects.toBe(refusal);
});

it("says the same when the connection breaks before the answer arrives", () => {
  mocks.routeError.mockReturnValue(new TypeError("Failed to fetch"));
  expect(renderToStaticMarkup(createElement(ErrorBoundary))).toContain(
    "Open this page again: it says how far the import came. Importing the same file again adds what is missing, and nothing twice.",
  );
  mocks.routeError.mockReturnValue({ status: 403, statusText: "", internal: false, data: "Your plan has ended." });
  expect(renderToStaticMarkup(createElement(ErrorBoundary))).toContain("Your plan has ended.");
});

it("answers an import with a check when the store knows none of the products it names", async () => {
  mocks.preview.mockImplementation(withNotes([]));
  mocks.apply.mockResolvedValue({ ...counts, problems: [] });
  mocks.known.mockResolvedValue(null);
  const averages = ["45000000000001", "45000000000002"];

  expect(await send("import", { averages })).toMatchObject({ intent: "check", unknownProducts: 2 });
  expect(mocks.apply).not.toHaveBeenCalled();
  expect(await send("import", { averages, anyway: true })).toMatchObject({ intent: "import" });
  expect(mocks.apply).toHaveBeenCalledOnce();

  // One known product is enough, and a file without products says nothing.
  mocks.known.mockResolvedValue({ shopifyGid: "gid://shopify/ProductVariant/45000000000002" });
  expect(await send("import", { averages })).toMatchObject({ intent: "import", unknownProducts: 0 });
  expect(await send("import")).toMatchObject({ intent: "import", unknownProducts: 0 });
  expect(mocks.known).toHaveBeenCalledTimes(3);
});
