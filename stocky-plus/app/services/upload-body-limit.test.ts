/**
 * How large a request body the signed-in pages accept.
 *
 * The tenant guard reads every body before a page's own code runs and
 * refuses one over 1 MiB. The pages that take a file name their own form
 * limit instead; every other page, and every other kind of body, keeps
 * 1 MiB. These tests run the real guard in front of the real route actions.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ActionFunctionArgs } from "react-router";
import { attachTenantDbContextMocks } from "../test-utils/prisma-tenant-context-mock";

const SHOP_A = "shop-a.myshopify.com";
const SHOP_B = "shop-b.myshopify.com";
const TOO_LARGE = "The file is larger than 1 MB.";
const MIB = 1_048_576;

const {
  prismaMock,
  authenticateAdmin,
  resolveCanonicalShopByDomain,
  runPurchaseOrderIntent,
  runSupplierIntent,
  importPurchaseOrders,
} = vi.hoisted(() => ({
  prismaMock: {
    $executeRaw: vi.fn(),
    $executeRawUnsafe: vi.fn(),
    $queryRawUnsafe: vi.fn(),
    $transaction: vi.fn(),
  },
  authenticateAdmin: vi.fn(),
  resolveCanonicalShopByDomain: vi.fn(),
  runPurchaseOrderIntent: vi.fn(),
  runSupplierIntent: vi.fn(),
  importPurchaseOrders: vi.fn(),
}));

vi.mock("../db.server", () => ({ default: prismaMock }));

vi.mock("../shopify.server", () => ({
  authenticate: { admin: authenticateAdmin },
}));

vi.mock("../tenant/bootstrap.server", () => ({
  shopifySessionStorage: {
    storeSession: vi.fn(),
    loadSession: vi.fn(),
    deleteSession: vi.fn(),
    deleteSessions: vi.fn(),
    findSessionsByShop: vi.fn(),
  },
  normalizeVerifiedShopifyDomain: (raw: string) => raw,
  resolveCanonicalShopByDomain,
  deleteSessionsForShop: vi.fn(),
  updateOfflineSessionScope: vi.fn(),
}));

// The plan checks and what each page does with an accepted form have their
// own tests; here they only show whether the form reached the page.
vi.mock("../billing/entitlements.server", async (original) => ({
  ...(await original<typeof import("../billing/entitlements.server")>()),
  requirePlanFor: vi.fn(async () => undefined),
  requireActivePlanSnapshot: vi.fn(async () => undefined),
}));

vi.mock("./purchasing/purchase-order-actions.server", async (original) => ({
  ...(await original<
    typeof import("./purchasing/purchase-order-actions.server")
  >()),
  runPurchaseOrderIntent,
}));

vi.mock("./purchasing/supplier-actions.server", async (original) => ({
  ...(await original<typeof import("./purchasing/supplier-actions.server")>()),
  runSupplierIntent,
}));

vi.mock("./purchasing/purchase-order-import.server", async (original) => ({
  ...(await original<typeof import("./purchasing/purchase-order-import.server")>()),
  importPurchaseOrders,
}));

vi.mock("./purchasing/shop-profile.server", () => ({
  readShopProfile: vi.fn(async () => ({ today: "2026-12-22", currencyCode: "USD" })),
}));

const REACHED_THE_PAGE = { ok: true, reached: "page" };

function upload(
  path: string,
  field: string,
  fileBytes: number,
  extra: Record<string, string> = {},
): Request {
  const form = new FormData();
  for (const [name, value] of Object.entries(extra)) form.set(name, value);
  form.set(
    field,
    new File([new Uint8Array(fileBytes).fill(120)], "file.csv", {
      type: "text/csv",
    }),
  );
  return new Request(`https://app.example.test${path}`, {
    method: "POST",
    body: form,
  });
}

function actionArgs(request: Request, id = "record-1"): ActionFunctionArgs {
  return {
    request,
    params: { id },
    context: {},
  } as unknown as ActionFunctionArgs;
}

const purchaseOrderAction = async (request: Request) =>
  (await import("../routes/app.purchase-orders_.$id")).action(
    actionArgs(request),
  );

const purchaseOrderListAction = async (request: Request) =>
  (await import("../routes/app.purchase-orders")).action(actionArgs(request));

const supplierAction = async (request: Request) =>
  (await import("../routes/app.suppliers_.$id")).action(actionArgs(request));

beforeEach(() => {
  vi.clearAllMocks();
  attachTenantDbContextMocks(prismaMock);
  authenticateAdmin.mockResolvedValue({
    session: { shop: SHOP_A },
    sessionToken: { sub: "9001" },
    admin: { graphql: vi.fn() },
    redirect: vi.fn(),
  });
  resolveCanonicalShopByDomain.mockResolvedValue({
    id: "shop-a-id",
    myshopifyDomain: SHOP_A,
  });
  runPurchaseOrderIntent.mockResolvedValue(REACHED_THE_PAGE);
  runSupplierIntent.mockResolvedValue(REACHED_THE_PAGE);
  importPurchaseOrders.mockResolvedValue({
    created: 0,
    alreadyImported: 0,
    missingCostLines: 0,
    orders: [],
    problems: [],
  });
});

describe("a sign-in handed to the guard (S251-7)", () => {
  const signIn = () => ({
    session: { shop: SHOP_A },
    sessionToken: { sub: "9001" },
    admin: { graphql: vi.fn() },
    redirect: vi.fn(),
  });
  const withSignIn = async (request: Request) => {
    const { requireUploadContext } = await import("./purchasing/upload-context.server");
    return requireUploadContext({
      request,
      maxFormBytes: 2_000_000,
      authenticated: signIn() as never,
    });
  };

  it("is used instead of signing in again, and the shop still comes from its session", async () => {
    const context = await withSignIn(
      upload("/app/stocky-import", "export", 1_500_000, { intent: "check" }),
    );

    expect(authenticateAdmin).not.toHaveBeenCalled();
    expect(resolveCanonicalShopByDomain).toHaveBeenCalledWith(SHOP_A, expect.anything());
    expect(context?.shop.myshopifyDomain).toBe(SHOP_A);
    expect(context?.actor).toEqual({ type: "STAFF", id: "9001" });
  });

  it("still refuses a form that names another shop", async () => {
    await expect(
      withSignIn(
        upload("/app/stocky-import", "export", 1_000, { intent: "check", shop: SHOP_B }),
      ),
    ).rejects.toMatchObject({ code: "client_shop_conflict" });
  });
});

describe("the purchase order list's orders file", () => {
  const path = "/app/purchase-orders";

  it("lets a form larger than 1 MiB through to the page, up to the page's own limit", async () => {
    const request = upload(path, "ordersFile", 900_000, {
      intent: "importOrders",
      pad: "x".repeat(MIB),
    });

    expect(await purchaseOrderListAction(request)).toMatchObject({ ok: true });
    expect(importPurchaseOrders).toHaveBeenCalledTimes(1);
  });

  it("says the file is too large when the form is over the page's limit, without reading it", async () => {
    const request = upload(path, "ordersFile", 3_000_000, {
      intent: "importOrders",
    });
    const formData = vi.spyOn(request, "formData");

    expect(await purchaseOrderListAction(request)).toEqual({
      ok: false,
      intent: "importOrders",
      error: TOO_LARGE,
      fieldErrors: {},
    });
    expect(formData).not.toHaveBeenCalled();
    expect(importPurchaseOrders).not.toHaveBeenCalled();
  });
});

describe("the purchase order page's lines file", () => {
  const path = "/app/purchase-orders/record-1";

  it("lets a form larger than 1 MiB through to the page, up to the page's own limit", async () => {
    const request = upload(path, "linesFile", 1_500_000, {
      intent: "importLines",
    });

    expect(await purchaseOrderAction(request)).toBe(REACHED_THE_PAGE);

    const form = runPurchaseOrderIntent.mock.calls[0][2] as FormData;
    expect((form.get("linesFile") as File).size).toBe(1_500_000);
  });

  it("says the file is too large when the form is over the page's limit, without reading it", async () => {
    const request = upload(path, "linesFile", 3_000_000, {
      intent: "importLines",
    });
    const formData = vi.spyOn(request, "formData");

    expect(await purchaseOrderAction(request)).toEqual({
      ok: false,
      intent: "importLines",
      error: TOO_LARGE,
      fieldErrors: {},
    });
    expect(formData).not.toHaveBeenCalled();
    expect(runPurchaseOrderIntent).not.toHaveBeenCalled();
  });

  it("stops at the page's limit when the body arrives without a declared length", async () => {
    const chunk = new Uint8Array(64 * 1024).fill(120);
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        sent += chunk.byteLength;
        controller.enqueue(chunk);
      },
    });
    const request = new Request(`https://app.example.test${path}`, {
      method: "POST",
      headers: { "Content-Type": "multipart/form-data; boundary=x" },
      body,
      duplex: "half",
    } as RequestInit);

    expect(await purchaseOrderAction(request)).toMatchObject({
      ok: false,
      error: TOO_LARGE,
    });
    // The stream never ends; the guard stopped pulling just past 2,000,000.
    expect(sent).toBeLessThan(2_000_000 + 4 * chunk.byteLength);
    expect(runPurchaseOrderIntent).not.toHaveBeenCalled();
  });

  it("still refuses a large upload whose form names another shop", async () => {
    const request = upload(path, "linesFile", 1_500_000, {
      intent: "importLines",
      shop: SHOP_B,
    });

    await expect(purchaseOrderAction(request)).rejects.toMatchObject({
      code: "client_shop_conflict",
    });
    expect(runPurchaseOrderIntent).not.toHaveBeenCalled();
  });

  it("keeps 1 MiB for a body that is not a file form", async () => {
    const json = new Request(`https://app.example.test${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pad: "x".repeat(MIB) }),
    });
    const urlEncoded = new Request(`https://app.example.test${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: `intent=importLines&pad=${"x".repeat(MIB)}`,
    });
    const plain = new Request(`https://app.example.test${path}`, {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: "x".repeat(MIB + 1),
    });

    for (const request of [json, urlEncoded, plain]) {
      expect(await purchaseOrderAction(request)).toMatchObject({
        ok: false,
        error: TOO_LARGE,
      });
    }
    expect(runPurchaseOrderIntent).not.toHaveBeenCalled();
  });
});

describe("the supplier page's price list file", () => {
  const path = "/app/suppliers/record-1";

  it("lets a form larger than 1 MiB through to the page, up to the page's own limit", async () => {
    const request = upload(path, "catalogFile", 1_500_000, {
      intent: "importCatalog",
    });

    expect(await supplierAction(request)).toBe(REACHED_THE_PAGE);

    const form = runSupplierIntent.mock.calls[0][2] as FormData;
    expect((form.get("catalogFile") as File).size).toBe(1_500_000);
  });

  it("says the file is too large when the form is over the page's limit", async () => {
    const request = upload(path, "catalogFile", 3_000_000, {
      intent: "importCatalog",
    });

    expect(await supplierAction(request)).toEqual({
      ok: false,
      intent: "importCatalog",
      error: TOO_LARGE,
      fieldErrors: {},
    });
    expect(runSupplierIntent).not.toHaveBeenCalled();
  });
});

describe("every other page", () => {
  it("still refuses a file form over 1 MiB before the page's code runs", async () => {
    const { action } = await import("../routes/app.stocktakes_.$id");
    const request = upload("/app/stocktakes/record-1", "anyFile", 1_500_000, {
      intent: "complete",
    });

    await expect(action(actionArgs(request))).rejects.toMatchObject({
      code: "client_shop_hint_limit",
    });
  });

  it("is not given a larger limit: only the upload pages ask for one", () => {
    const appDir = join(__dirname, "..");
    const sources: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (
          /\.tsx?$/.test(entry.name) &&
          !/\.test\.tsx?$/.test(entry.name)
        ) {
          sources.push(full);
        }
      }
    };
    walk(appDir);

    const asking = sources
      .filter((file) =>
        /maxMultipartBytes|requireUploadContext/.test(
          readFileSync(file, "utf8"),
        ),
      )
      .map((file) => relative(appDir, file).replaceAll("\\", "/"))
      .sort();

    expect(asking).toEqual([
      // The pages that take a file (the action of the page of one purchase
      // order is under services below).
      "routes/app.purchase-orders.tsx",
      "routes/app.stocky-import.tsx",
      "routes/app.suppliers_.$id.tsx",
      // What carries their limit to the guard.
      "services/purchasing/actor.server.ts",
      "services/purchasing/purchase-order-page.server.ts",
      "services/purchasing/upload-context.server.ts",
      "tenant/client-shop.server.ts",
      "tenant/require-admin-tenant.server.ts",
    ]);
  });
});
