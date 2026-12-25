import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { LoaderFunctionArgs } from "react-router";

const { lookupInventory, readCatalogSyncStatus, page } = vi.hoisted(() => ({
  lookupInventory: vi.fn(),
  readCatalogSyncStatus: vi.fn(),
  page: { loaderData: undefined as unknown },
}));

vi.mock("react-router", async () => {
  const actual =
    await vi.importActual<typeof import("react-router")>("react-router");
  return {
    ...actual,
    useLoaderData: () => page.loaderData,
    useNavigation: () => ({ state: "idle" }),
    useSubmit: () => vi.fn(),
    Form: (props: { children?: unknown }) =>
      createElement("form", null, props.children as never),
  };
});
vi.mock("../tenant/require-admin-tenant.server", () => ({
  requireAdminTenant: vi.fn(async () => ({ tenant: { shopId: "s" }, db: {} })),
}));
vi.mock("./inventory-lookup.server", () => ({ lookupInventory }));
vi.mock("../sync/sync-status.server", () => ({ readCatalogSyncStatus }));
vi.mock("../lib/use-device-camera", () => ({ useDeviceCamera: () => false }));

const FINISHED = {
  domain: "catalog",
  state: "HEALTHY",
  detailCode: null,
  lastSucceededAt: new Date("2026-12-25T00:00:00Z"),
  syncing: false,
};

async function show(
  lookup: unknown,
  status: unknown[],
): Promise<{ html: string; noProducts: boolean }> {
  lookupInventory.mockResolvedValue(lookup);
  readCatalogSyncStatus.mockResolvedValue(status);
  const { loader, default: Inventory } =
    await import("../routes/app.inventory");
  page.loaderData = await loader({
    request: new Request("https://app.example/app/inventory"),
    params: {},
    context: {},
  } as unknown as LoaderFunctionArgs);
  return {
    html: renderToStaticMarkup(createElement(Inventory)),
    noProducts: (page.loaderData as { noProducts: boolean }).noProducts,
  };
}

describe("Inventory for a store with no products", () => {
  beforeEach(() => vi.clearAllMocks());

  it("says the store has no products after a finished sync, and not that the catalog is unsynced", async () => {
    const { html, noProducts } = await show(
      { kind: "idle", catalogSynced: false },
      [FINISHED],
    );
    expect(noProducts).toBe(true);
    expect(html).toContain("Your store has no products yet");
    expect(html).not.toContain("has not synced yet");
  });

  it("says the same after a search that finds nothing", async () => {
    const { html } = await show(
      { kind: "not_found", query: "wine", catalogSynced: false },
      [FINISHED],
    );
    expect(html).toContain("Your store has no products yet");
  });

  it("still says the catalog has not synced while the first sync runs", async () => {
    const { html, noProducts } = await show(
      { kind: "idle", catalogSynced: false },
      [{ ...FINISHED, lastSucceededAt: null, syncing: true }],
    );
    expect(noProducts).toBe(false);
    expect(html).toContain("Your catalog has not synced yet");
  });

  it("still says the catalog has not synced before any sync finished", async () => {
    const { html } = await show({ kind: "idle", catalogSynced: false }, [
      { ...FINISHED, state: "NEVER_STARTED", lastSucceededAt: null },
    ]);
    expect(html).toContain("Your catalog has not synced yet");
  });

  it("reads no sync status for a store that has products", async () => {
    const { html, noProducts } = await show(
      { kind: "idle", catalogSynced: true },
      [FINISHED],
    );
    expect(noProducts).toBe(false);
    expect(readCatalogSyncStatus).not.toHaveBeenCalled();
    expect(html).toContain("Scan a barcode");
  });
});
