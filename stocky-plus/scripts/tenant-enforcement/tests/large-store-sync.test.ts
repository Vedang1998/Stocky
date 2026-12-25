import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type { PrismaClient } from "@prisma/client";
import type { CatalogAdminReadClient } from "../../../app/lib/catalog-facts/admin-read";
import {
  BULK_POLL_WALL_CLOCK_MAX_MS,
  runCatalogFactsSyncStep,
  runInventoryStateReconcileStep,
  WEBHOOK_PREFERENCE_MS,
  type CatalogSyncStepResult,
} from "../../../app/jobs/workers/catalog-facts/catalog-sync";
import {
  BULK_POLL_MAX_ATTEMPTS,
  BULK_POLL_MAX_INTERVAL_MS,
} from "../../../app/lib/catalog-facts/ingest/checkpoint";
import {
  catalogProductJsonl,
  eightQuantities,
  resetF3Rows,
  setupF3Database,
} from "./pr5-f3-test-helpers";

const AT = "2026-09-01T00:00:00Z";
const FILE_HOST = "https://bulk.example.test";

type Domain = "catalog" | "inventory_levels";
type Fault =
  | { kind: "drop"; afterLines: number }
  | { kind: "status"; status: number }
  | { kind: "ignoreRange" };

function variantLine(productId: number, id: number) {
  return JSON.stringify({
    id: `gid://shopify/ProductVariant/${id}`,
    legacyResourceId: String(id),
    __parentId: `gid://shopify/Product/${productId}`,
    title: `Variant ${id}`,
    displayName: `Variant ${id}`,
    sku: `SKU-${id}`,
    barcode: null,
    position: 1,
    price: "19.99",
    compareAtPrice: null,
    selectedOptions: [{ name: "Title", value: String(id) }],
    createdAt: AT,
    updatedAt: AT,
    inventoryItem: {
      id: `gid://shopify/InventoryItem/${id}`,
      sku: `SKU-${id}`,
      tracked: true,
      requiresShipping: true,
      measurement: { weight: null },
      createdAt: AT,
      updatedAt: AT,
    },
  });
}

function levelLine(itemId: number, locationId: number) {
  return JSON.stringify({
    id: `gid://shopify/InventoryLevel/${itemId}-${locationId}`,
    __parentId: `gid://shopify/InventoryItem/${itemId}`,
    item: { id: `gid://shopify/InventoryItem/${itemId}` },
    location: { id: `gid://shopify/Location/${locationId}` },
    isActive: true,
    createdAt: AT,
    updatedAt: AT,
    quantities: eightQuantities({ available: itemId % 97 }),
  });
}

/** A store, Shopify's bulk exports of it and the host its files come from. */
class FakeShopify implements CatalogAdminReadClient {
  /** One entry per read of a result file: the first byte it asked for. */
  readonly reads: Array<{ domain: Domain; from: number }> = [];
  readonly faults: Fault[] = [];
  exportStatus = "COMPLETED";
  exportError: string | null = null;
  writtenObjects: string | null = null;
  exports = 0;
  readonly files: Record<Domain, { text: string; lines: number; roots: number }>;
  private readonly domainOf = new Map<string, Domain>();

  constructor(
    private readonly store: {
      products: number;
      variantsPerProduct: number;
      locations: number;
    },
  ) {
    const catalog: string[] = [];
    const levels: string[] = [];
    let variantId = 1000;
    for (let product = 1; product <= store.products; product++) {
      catalog.push(catalogProductJsonl(product));
      for (let n = 0; n < store.variantsPerProduct; n++) {
        variantId += 1;
        catalog.push(variantLine(product, variantId));
        levels.push(
          JSON.stringify({ id: `gid://shopify/InventoryItem/${variantId}` }),
        );
        for (let location = 1; location <= store.locations; location++) {
          levels.push(levelLine(variantId, location));
        }
      }
    }
    const file = (lines: string[], roots: number) => ({
      text: `${lines.join("\n")}\n`,
      lines: lines.length,
      roots,
    });
    this.files = {
      catalog: file(catalog, store.products),
      inventory_levels: file(
        levels,
        store.products * store.variantsPerProduct,
      ),
    };
  }

  async graphql(query: string, options?: { variables?: unknown }) {
    const data = this.answer(
      query,
      (options?.variables ?? {}) as Record<string, unknown>,
    );
    return { json: async () => ({ data }) };
  }

  private answer(query: string, variables: Record<string, unknown>): unknown {
    if (query.includes("query CatalogFactLocations")) {
      return {
        locations: {
          pageInfo: { hasNextPage: false, endCursor: null },
          edges: Array.from({ length: this.store.locations }, (_, index) => ({
            cursor: String(index),
            node: {
              id: `gid://shopify/Location/${index + 1}`,
              legacyResourceId: String(index + 1),
              name: `Location ${index + 1}`,
              isActive: true,
              deactivatedAt: null,
              fulfillsOnlineOrders: true,
              shipsInventory: true,
              hasActiveInventory: true,
              fulfillmentService: null,
              address: null,
              createdAt: AT,
              updatedAt: AT,
            },
          })),
        },
      };
    }
    if (
      query.includes("query CatalogFactExistence") ||
      query.includes("query CatalogFactStockedItems")
    ) {
      const has = (id: unknown) =>
        `${this.files.catalog.text}${this.files.inventory_levels.text}`.includes(
          `"id":"${String(id)}"`,
        );
      return {
        witness: has(variables.witnessId) ? { id: variables.witnessId } : null,
        currentAppInstallation: {
          accessScopes: [
            { handle: "read_products" },
            { handle: "read_inventory" },
            { handle: "read_locations" },
          ],
        },
        nodes: (variables.ids as string[]).map((id) =>
          has(id) ? { id, inventoryLevel: null } : null,
        ),
      };
    }
    if (query.includes("query CatalogFactUnitCostProbeIdentity")) {
      return { inventoryItems: { nodes: [] } };
    }
    if (query.includes("query CatalogFactShopCurrency")) {
      return { shop: { currencyCode: "USD" } };
    }
    if (query.includes("mutation CatalogFactBulkOperationRunQuery")) {
      this.exports += 1;
      const id = `gid://shopify/BulkOperation/${this.exports}`;
      const document = JSON.stringify(variables) + query;
      this.domainOf.set(
        id,
        document.includes("inventoryLevels") ? "inventory_levels" : "catalog",
      );
      return {
        bulkOperationRunQuery: {
          bulkOperation: { id, status: "CREATED" },
          userErrors: [],
        },
      };
    }
    if (query.includes("query CatalogFactBulkOperationRecovery(")) {
      return { bulkOperations: { nodes: [] } };
    }
    if (query.includes("query CatalogFactBulkOperation(")) {
      const id = String(variables.id);
      const domain = this.domainOf.get(id)!;
      const done = this.exportStatus === "COMPLETED";
      return {
        bulkOperation: {
          id,
          status: this.exportStatus,
          errorCode: this.exportError,
          objectCount: done
            ? String(this.files[domain].lines)
            : this.writtenObjects,
          rootObjectCount: done ? String(this.files[domain].roots) : "0",
          // Shopify writes no file for an export that found nothing.
          url:
            done && this.files[domain].lines > 0
              ? `${FILE_HOST}/${domain}`
              : null,
          partialDataUrl: null,
          createdAt: AT,
          completedAt: done ? AT : null,
        },
      };
    }
    throw new Error(`unexpected query ${query.slice(0, 80)}`);
  }

  readonly fetch = async (url: string, init?: RequestInit) => {
    const domain = url.slice(FILE_HOST.length + 1) as Domain;
    const range = new Headers(init?.headers).get("range");
    const from = range ? Number(/^bytes=(\d+)-$/.exec(range)![1]) : 0;
    this.reads.push({ domain, from });
    const fault = this.faults.shift();
    if (fault?.kind === "status") {
      return new Response("busy", { status: fault.status });
    }
    const bytes = Buffer.from(this.files[domain].text);
    if (fault?.kind === "ignoreRange") return new Response(bytes);
    if (fault?.kind === "drop") {
      let end = from;
      for (let line = 0; line < fault.afterLines; line++) {
        end = bytes.indexOf(0x0a, end) + 1;
      }
      return new Response(droppedAfter(bytes.subarray(from, end)), {
        status: from > 0 ? 206 : 200,
      });
    }
    return new Response(bytes.subarray(from), { status: from > 0 ? 206 : 200 });
  };
}

/** Sends the bytes, then breaks the connection. */
function droppedAfter(bytes: Uint8Array): ReadableStream<Uint8Array> {
  let sent = false;
  return new ReadableStream(
    {
      pull(controller) {
        if (sent) return controller.error(new Error("socket hang up"));
        sent = true;
        controller.enqueue(new Uint8Array(bytes));
      },
    },
    { highWaterMark: 0 },
  );
}

describe("catalog sync of a store of any size", () => {
  let prisma: PrismaClient;
  let shopAId: string;
  let authority: Awaited<ReturnType<typeof setupF3Database>>["authority"];

  beforeAll(async () => {
    ({ prisma, shopAId, authority } = await setupF3Database());
  }, 120_000);

  beforeEach(async () => {
    await resetF3Rows(prisma);
  });

  afterEach(() => {
    delete process.env.FEATURE_PR5_ABSENCE_TOMBSTONE;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await prisma?.$disconnect();
  });

  function connect(store: ConstructorParameters<typeof FakeShopify>[0]) {
    const shopify = new FakeShopify(store);
    vi.stubGlobal("fetch", shopify.fetch);
    return shopify;
  }

  /** One attempt, which stops at the first place it may. */
  function attempt(
    admin: FakeShopify,
    step: typeof runCatalogFactsSyncStep = runCatalogFactsSyncStep,
    workMs = 0,
    signal?: AbortSignal,
  ): Promise<CatalogSyncStepResult> {
    return step({
      authority,
      admin,
      durableJobId: "sync-job",
      correlationId: "sync-job",
      canonicalBatchSize: 32,
      canonicalConcurrency: 50,
      workMs,
      signal,
    });
  }

  async function attemptsUntilDone(
    admin: FakeShopify,
    step?: typeof runCatalogFactsSyncStep,
  ): Promise<string[]> {
    const reasons: string[] = [];
    for (;;) {
      const result = await attempt(admin, step);
      if (result.status === "SUCCEEDED") return reasons;
      reasons.push(`${result.status}:${result.reason}`);
      if (reasons.length > 100) throw new Error(`no end: ${reasons.at(-1)}`);
    }
  }

  /** Stock levels the sync has finished with. */
  function healthyLevels(): Promise<number> {
    return prisma.shopifyInventoryLevelFact.count({
      where: { compatibilityProjectionState: "HEALTHY" },
    });
  }

  function latestRun(syncDomain: string) {
    return prisma.syncRun.findFirstOrThrow({
      where: { shopId: shopAId, syncDomain },
      orderBy: { createdAt: "desc" },
    });
  }

  async function finishedRun(syncDomain: string) {
    await prisma.syncRun.create({
      data: {
        shopId: shopAId,
        syncDomain,
        source: "catalog-facts-v1",
        status: "SUCCEEDED",
        correlationId: "sync-job",
        completedAt: new Date(),
      },
    });
  }

  it("finishes for a store without products, and reads the first ones later", async () => {
    const empty = connect({
      products: 0,
      variantsPerProduct: 0,
      locations: 1,
    });

    const reasons = await attemptsUntilDone(empty);

    expect(reasons.every((reason) => reason.startsWith("CONTINUE:"))).toBe(true);
    expect(empty.exports).toBe(2);
    expect(empty.reads).toEqual([]);
    expect(await latestRun("catalog")).toMatchObject({
      status: "SUCCEEDED",
      examinedCount: 0,
    });
    expect((await latestRun("inventory_levels")).status).toBe("SUCCEEDED");

    await prisma.syncRun.deleteMany({ where: { shopId: shopAId } });
    await attemptsUntilDone(
      connect({ products: 2, variantsPerProduct: 1, locations: 1 }),
    );
    expect(await healthyLevels()).toBe(2);
  });

  it("finishes in as many attempts as it takes, applying every line once", async () => {
    const shopify = connect({
      products: 4,
      variantsPerProduct: 130,
      locations: 1,
    });

    const reasons = await attemptsUntilDone(shopify);

    // None of them is a failure, so none counts toward giving up.
    expect(reasons.every((reason) => reason.startsWith("CONTINUE:"))).toBe(true);
    expect(reasons).toContain("CONTINUE:export_partly_read");
    expect(reasons).toContain("CONTINUE:projection_continues");
    expect(shopify.exports).toBe(2);

    // Every read after the first starts where the one before it stopped.
    const starts = (domain: Domain) =>
      shopify.reads
        .filter((read) => read.domain === domain)
        .map((read) => read.from);
    for (const domain of ["catalog", "inventory_levels"] as const) {
      expect(starts(domain).length).toBeGreaterThan(1);
      expect(starts(domain)).toEqual(
        [...new Set(starts(domain))].sort((a, b) => a - b),
      );
    }
    expect((await latestRun("catalog")).appliedCount).toBe(4 + 520 * 2);
    expect((await latestRun("inventory_levels")).appliedCount).toBe(520);

    expect(await prisma.shopifyVariantCache.count()).toBe(520);
    expect(await healthyLevels()).toBe(520);
    expect(await prisma.inventorySnapshot.count()).toBe(0);
    const pending = { compatibilityProjectionState: "PROJECTION_PENDING" } as const;
    expect(await prisma.shopifyVariantFact.count({ where: pending })).toBe(0);
    expect(await prisma.shopifyInventoryLevelFact.count({ where: pending })).toBe(0);
    expect(await prisma.shopifyLocationFact.count({ where: pending })).toBe(0);
  }, 120_000);

  it("removes what Shopify no longer has, in as many attempts as it takes", async () => {
    process.env.FEATURE_PR5_ABSENCE_TOMBSTONE = "true";
    await attemptsUntilDone(
      connect({ products: 5, variantsPerProduct: 30, locations: 2 }),
    );
    await prisma.syncRun.updateMany({
      data: { correlationId: "earlier-sync" },
    });

    const smaller = connect({
      products: 1,
      variantsPerProduct: 30,
      locations: 2,
    });
    const reasons = await attemptsUntilDone(smaller);

    expect(reasons).toContain("CONTINUE:deletions_continue");
    const live = { where: { existenceState: "LIVE" as const } };
    expect(await prisma.shopifyProductFact.count(live)).toBe(1);
    expect(await prisma.shopifyVariantFact.count(live)).toBe(30);
    expect(await prisma.shopifyInventoryItemFact.count(live)).toBe(30);
    expect(await prisma.shopifyInventoryLevelFact.count(live)).toBe(60);
    expect(await prisma.shopifyVariantCache.count()).toBe(30);
    expect(
      await prisma.syncHealth.findMany({
        select: { syncDomain: true, state: true },
        orderBy: { syncDomain: "asc" },
      }),
    ).toEqual([
      { syncDomain: "catalog", state: "HEALTHY" },
      { syncDomain: "inventory_levels", state: "HEALTHY" },
      { syncDomain: "locations", state: "HEALTHY" },
    ]);
  });

  it("shows the products before the longer stock export is asked for", async () => {
    const shopify = connect({
      products: 2,
      variantsPerProduct: 3,
      locations: 1,
    });

    for (let tries = 0; shopify.exports < 2 && tries < 20; tries++) {
      expect((await attempt(shopify)).status).toBe("CONTINUE");
    }
    expect(shopify.exports).toBe(2);

    expect(await prisma.shopifyVariantCache.count()).toBe(6);
    expect(await prisma.shopifyInventoryLevelFact.count()).toBe(0);
  });

  describe("an interrupted read", () => {
    const LINES = 700;
    const store = { products: LINES, variantsPerProduct: 0, locations: 1 };

    async function startReading() {
      const shopify = connect(store);
      expect(await attempt(shopify)).toMatchObject({ reason: "bulk_submitted" });
      return shopify;
    }

    it("goes on from the last applied line, and is progress when it got further", async () => {
      const shopify = await startReading();
      shopify.faults.push(
        { kind: "drop", afterLines: 600 },
        { kind: "drop", afterLines: 20 },
        { kind: "status", status: 503 },
        { kind: "ignoreRange" },
      );

      expect(
        await attempt(shopify, runCatalogFactsSyncStep, 30_000),
      ).toMatchObject({ status: "CONTINUE", reason: "stream_aborted" });
      expect((await latestRun("catalog")).jsonlCommittedLineOrdinal).toBe(500);

      // Nothing new came through these two times: that is a failure.
      expect(await attempt(shopify)).toMatchObject({
        status: "PARTIAL_FAILURE",
        reason: expect.stringContaining("stream_aborted"),
      });
      expect(await attempt(shopify)).toMatchObject({
        status: "PARTIAL_FAILURE",
        reason: "bulk_result_unavailable",
      });
      expect(await latestRun("catalog")).toMatchObject({
        status: "RUNNING",
        jsonlCommittedLineOrdinal: 500,
      });

      await attemptsUntilDoneWithCatalog(shopify);

      expect(shopify.exports).toBe(1);
      const [first, ...later] = shopify.reads;
      expect(first!.from).toBe(0);
      expect(later.every((read) => read.from > 0)).toBe(true);
      expect(await latestRun("catalog")).toMatchObject({
        status: "SUCCEEDED",
        examinedCount: LINES,
        appliedCount: LINES,
        skippedCount: 0,
      });
      expect(await prisma.shopifyProductFact.count()).toBe(LINES);
    }, 60_000);

    it("goes on with a sync the app started before it saved where it was in the file", async () => {
      const shopify = await startReading();
      await attempt(shopify);
      await prisma.syncRun.updateMany({
        where: { syncDomain: "catalog" },
        data: { cursorAfter: null },
      });

      await attemptsUntilDoneWithCatalog(shopify);

      expect(shopify.reads.map((read) => read.from)).toEqual([0, 0]);
      expect(await latestRun("catalog")).toMatchObject({
        appliedCount: LINES,
        skippedCount: 0,
      });
    }, 60_000);

    it("counts nothing twice when the worker stopped before it could note its last batch", async () => {
      const shopify = await startReading();
      await attempt(shopify);
      await prisma.syncRun.updateMany({
        where: { syncDomain: "catalog" },
        data: {
          jsonlCommittedLineOrdinal: null,
          cursorAfter: null,
          appliedCount: 0,
          skippedCount: 0,
        },
      });
      expect(await prisma.shopifyProductFact.count()).toBe(500);

      await attemptsUntilDoneWithCatalog(shopify);

      const run = await latestRun("catalog");
      expect(run.appliedCount + run.skippedCount).toBe(LINES);
      expect(await prisma.shopifyProductFact.count()).toBe(LINES);
    }, 60_000);

    it("has its whole time for new lines after a long way back to them", async () => {
      const shopify = await startReading();
      await attempt(shopify);
      expect((await latestRun("catalog")).jsonlCommittedLineOrdinal).toBe(500);
      // The host sends the file from its first line, and that takes longer
      // than an attempt may work.
      shopify.faults.push({ kind: "ignoreRange" });
      let later = 0;
      const host = shopify.fetch;
      vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
        const file = await host(url, init);
        later = 60_000;
        return file;
      });
      const now = Date.now;
      vi.spyOn(Date, "now").mockImplementation(() => now() + later);

      expect(
        await attempt(shopify, runCatalogFactsSyncStep, 30_000),
      ).toMatchObject({ reason: "projection_continues" });
      expect((await latestRun("catalog")).status).toBe("SUCCEEDED");
    }, 60_000);

    it.each([
      ["the file was refused", 404],
      ["it read the file", 200],
    ])("is left to the worker that took the job over while %s", async (_when, status) => {
      const shopify = await startReading();
      const lost = new AbortController();
      const host = shopify.fetch;
      vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
        const file = await host(url, init);
        if (status !== 200) {
          lost.abort(new Error("lost"));
          return new Response("gone", { status });
        }
        return new Response(
          file.body!.pipeThrough(
            new TransformStream({
              transform(chunk, body) {
                lost.abort(new Error("lost"));
                body.enqueue(chunk);
              },
            }),
          ),
        );
      });

      await expect(
        attempt(shopify, runCatalogFactsSyncStep, 30_000, lost.signal),
      ).rejects.toThrow("lost");

      expect(await prisma.shopifyProductFact.count()).toBe(0);
      expect(await latestRun("catalog")).toMatchObject({
        status: "RUNNING",
        errorCode: null,
        jsonlCommittedLineOrdinal: null,
      });
    }, 60_000);

    async function attemptsUntilDoneWithCatalog(shopify: FakeShopify) {
      while ((await latestRun("catalog")).status !== "SUCCEEDED") {
        expect((await attempt(shopify)).status).toBe("CONTINUE");
      }
    }
  });

  it("tells an export Shopify refuses from one that failed on the way", async () => {
    const shopify = connect({
      products: 1,
      variantsPerProduct: 1,
      locations: 1,
    });
    shopify.exportStatus = "FAILED";
    shopify.exportError = "INTERNAL_SERVER_ERROR";
    await attempt(shopify);
    expect(await attempt(shopify)).toEqual({
      status: "PARTIAL_FAILURE",
      reason: "bulk_not_complete: FAILED INTERNAL_SERVER_ERROR",
    });

    shopify.exportError = "ACCESS_DENIED";
    await attempt(shopify);
    await expect(attempt(shopify)).rejects.toMatchObject({
      code: "export_access_denied",
    });
  });

  describe("an export Shopify is still writing", () => {
    async function waiting() {
      const shopify = connect({
        products: 1,
        variantsPerProduct: 1,
        locations: 1,
      });
      await attempt(shopify);
      shopify.exportStatus = "RUNNING";
      return shopify;
    }

    it("is waited for as long as it keeps growing", async () => {
      const shopify = await waiting();
      await prisma.syncRun.updateMany({
        where: { syncDomain: "catalog" },
        data: {
          examinedCount: BULK_POLL_MAX_ATTEMPTS,
          bulkSubmitIntentAt: new Date(
            Date.now() - 10 * BULK_POLL_WALL_CLOCK_MAX_MS,
          ),
        },
      });

      for (const written of ["1000", "2000", "3000"]) {
        shopify.writtenObjects = written;
        expect(await attempt(shopify)).toEqual({
          status: "CONTINUE",
          backoffMs: 5_000,
          reason: "bulk_running",
        });
      }

      shopify.exportStatus = "COMPLETED";
      await attemptsUntilDone(shopify);
      expect(await healthyLevels()).toBe(1);
    });

    it("is looked at less often while nothing changes, then given up and asked for again", async () => {
      const shopify = await waiting();
      shopify.writtenObjects = "1000";

      const waits: number[] = [];
      for (let look = 0; look <= BULK_POLL_MAX_ATTEMPTS; look++) {
        const result = await attempt(shopify);
        if (result.status !== "CONTINUE") {
          expect(result).toEqual({
            status: "PARTIAL_FAILURE",
            reason: "bulk_not_complete: RUNNING",
          });
          break;
        }
        waits.push(result.backoffMs);
      }

      expect(waits).toHaveLength(BULK_POLL_MAX_ATTEMPTS);
      expect(waits[0]).toBe(5_000);
      expect(waits.at(-1)).toBe(BULK_POLL_MAX_INTERVAL_MS);
      expect((await latestRun("catalog")).status).toBe("PARTIAL_FAILURE");

      shopify.exportStatus = "COMPLETED";
      await attemptsUntilDone(shopify);
      // The products again, then the stock.
      expect(shopify.exports).toBe(3);
    }, 60_000);
  });

  it("stores no location once another worker has the job", async () => {
    const shopify = connect({
      products: 1,
      variantsPerProduct: 1,
      locations: 2,
    });
    const lost = new AbortController();
    const answer = shopify.graphql.bind(shopify);
    vi.spyOn(shopify, "graphql").mockImplementation(async (query, options) => {
      if (query.includes("query CatalogFactLocations")) {
        lost.abort(new Error("lost"));
      }
      return answer(query, options);
    });

    await expect(
      attempt(shopify, runCatalogFactsSyncStep, 30_000, lost.signal),
    ).rejects.toThrow("lost");

    expect(await prisma.shopifyLocationFact.count()).toBe(0);
    expect(await latestRun("locations")).toMatchObject({
      status: "RUNNING",
      errorCode: null,
    });
  });

  it.each([
    ["which columns it may read", "CatalogFactUnitCostProbeIdentity", "no export"],
    ["how far the export is", "CatalogFactBulkOperation(", "an export"],
    ["for the shop's currency", "CatalogFactShopCurrency", "an export"],
    [
      "for an export whose id it never got",
      "CatalogFactBulkOperationRecovery(",
      "an export without id",
    ],
  ])(
    "writes nothing to the run once it lost the job while it asked %s",
    async (_what, operation, runHas) => {
      const shopify = connect({
        products: 1,
        variantsPerProduct: 1,
        locations: 1,
      });
      await finishedRun("locations");
      if (runHas !== "no export") await attempt(shopify);
      if (runHas === "an export without id") {
        await prisma.syncRun.updateMany({
          where: { syncDomain: "catalog" },
          data: { bulkOperationGid: null },
        });
      }
      const lost = new AbortController();
      const answer = shopify.graphql.bind(shopify);
      let before: unknown;
      vi.spyOn(shopify, "graphql").mockImplementation(async (query, options) => {
        if (query.includes(operation)) {
          before = await latestRun("catalog");
          lost.abort(new Error("lost"));
        }
        // An answer that would be written down as a failure.
        if (query.includes("CatalogFactShopCurrency")) {
          return { json: async () => ({ data: { shop: null } }) };
        }
        return answer(query, options);
      });

      await expect(
        attempt(shopify, runCatalogFactsSyncStep, 30_000, lost.signal),
      ).rejects.toThrow("lost");

      expect(before).toBeDefined();
      expect(await latestRun("catalog")).toEqual(before);
    },
  );

  it("starts no sync once another worker has the job", async () => {
    const shopify = connect({
      products: 1,
      variantsPerProduct: 1,
      locations: 1,
    });
    await expect(
      attempt(
        shopify,
        runCatalogFactsSyncStep,
        30_000,
        AbortSignal.abort(new Error("lost")),
      ),
    ).rejects.toThrow("lost");
    expect(await prisma.syncRun.count()).toBe(0);
  });

  it("copies nothing between the two exports once another worker has the job", async () => {
    const shopify = connect({
      products: 1,
      variantsPerProduct: 1,
      locations: 1,
    });
    let result: CatalogSyncStepResult;
    do result = await attempt(shopify);
    while (!("reason" in result) || result.reason !== "projection_continues");

    // The step looks once for each of its three parts before it copies.
    const { signal } = new AbortController();
    let looks = 0;
    vi.spyOn(signal, "throwIfAborted").mockImplementation(() => {
      looks += 1;
      if (looks > 3) throw new Error("lost");
    });
    await expect(
      attempt(shopify, runCatalogFactsSyncStep, 30_000, signal),
    ).rejects.toThrow("lost");

    expect(await prisma.shopifyVariantCache.count()).toBe(0);
  });

  it("lets webhooks go first, but not for ever", async () => {
    const shopify = connect({
      products: 1,
      variantsPerProduct: 1,
      locations: 1,
    });
    const webhook = await prisma.durableJob.create({
      data: {
        shopId: shopAId,
        jobType: "webhook:products/update",
        source: "webhook:products/update",
        queueName: "stocky-webhooks",
        payloadSchemaVersion: "test",
        sanitizedPayload: {},
        payloadDigest: "c".repeat(64),
        idempotencyKey: "webhook-backlog",
        correlationId: "webhook-backlog",
        authorityVersion: "tenant-job-envelope-v3",
      },
    });
    await finishedRun("locations");
    expect(await attempt(shopify)).toMatchObject({
      reason: "webhook_backlog_preferred",
    });

    await prisma.$executeRaw`
      UPDATE "SyncRun"
      SET "updatedAt" = NOW() - make_interval(secs => ${WEBHOOK_PREFERENCE_MS / 1000 + 1})
    `;
    expect(await attempt(shopify)).toMatchObject({ reason: "bulk_submitted" });
    // Its own work just now: the webhooks go first again.
    expect(await attempt(shopify)).toMatchObject({
      reason: "webhook_backlog_preferred",
    });

    // A webhook that is not due yet, such as one that failed, holds nobody up.
    await prisma.durableJob.update({
      where: { id: webhook.id },
      data: { nextEligibleAt: new Date(Date.now() + 60_000) },
    });
    expect(await attempt(shopify)).not.toMatchObject({
      reason: "webhook_backlog_preferred",
    });
  });

  it("brings new names and stock that Shopify gave no newer date", async () => {
    const shopify = connect({
      products: 2,
      variantsPerProduct: 3,
      locations: 1,
    });
    await attemptsUntilDone(shopify);
    await prisma.syncRun.deleteMany({});
    shopify.files.catalog.text = shopify.files.catalog.text.replaceAll(
      '"displayName":"Variant',
      '"displayName":"Renamed',
    );
    shopify.files.inventory_levels.text =
      shopify.files.inventory_levels.text.replaceAll(
        '"name":"on_hand","quantity":1',
        '"name":"on_hand","quantity":42',
      );

    await attemptsUntilDone(shopify);

    const variants = await prisma.shopifyVariantFact.findMany({
      orderBy: { shopifyGid: "asc" },
    });
    expect(variants.map((variant) => variant.displayName)).toEqual(
      [1001, 1002, 1003, 1004, 1005, 1006].map((id) => `Renamed ${id}`),
    );
    const levels = await prisma.shopifyInventoryLevelFact.findMany();
    expect(levels.map((level) => level.onHandQuantity)).toEqual(
      variants.map(() => 42),
    );
    for (const fact of [...variants, ...levels]) {
      expect(fact).toMatchObject({
        attributeFreshnessState: "ORDERED",
        existenceDiagnosticState: null,
      });
    }
  });

  it("finishes the stock a reconcile brought in before it ends", async () => {
    const shopify = connect({
      products: 1,
      variantsPerProduct: 120,
      locations: 1,
    });
    await attemptsUntilDone(shopify);
    await prisma.syncRun.deleteMany({});
    await prisma.shopifyInventoryLevelFact.updateMany({
      data: { compatibilityProjectionState: "PROJECTION_PENDING" },
    });

    await attemptsUntilDone(shopify, runInventoryStateReconcileStep);

    expect(await healthyLevels()).toBe(120);
  }, 60_000);
});
