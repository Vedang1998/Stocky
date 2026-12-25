/**
 * The Stocktakes list, the count page and the count sheet (CSV): what the
 * route actions pass to the stocktake service, what they tell the merchant
 * afterwards, and what the pages and the export show. The service itself is
 * covered against PostgreSQL in
 * scripts/tenant-enforcement/tests/stocktake-workflow.test.ts.
 */
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { submitOnEnter } from "../lib/submit-on-enter";
import type {
  StocktakeHeader,
  StocktakeLineView,
  StocktakeListEntry,
  StocktakeProgress,
  StocktakeRecountEventView,
} from "./stocktakes/stocktake-read.server";
import { recountEventText } from "./stocktakes/stocktake-display";
import type { DifferenceValue } from "./stocktakes/stocktake-value";
import { Prisma } from "@prisma/client";

const SHOP = "shop-a.myshopify.com";
const CELLAR = "gid://shopify/Location/11";
const STAFF = { shopifyUserId: "42", displayName: null, channel: "ADMIN" };
const ID = "st-1";

const {
  service,
  reads,
  context,
  listSyncedLocations,
  isInventoryWriteEnabled,
  page,
} = vi.hoisted(() => ({
  service: {
    createStocktake: vi.fn(),
    saveStocktakeCount: vi.fn(),
    recordStocktakeScan: vi.fn(),
    addStocktakeItems: vi.fn(),
    zeroFillUncounted: vi.fn(),
    clearZeroFill: vi.fn(),
    resolveStocktakeMovement: vi.fn(),
    completeStocktake: vi.fn(),
    cancelStocktake: vi.fn(),
    requestStocktakeRecount: vi.fn(),
    withdrawStocktakeRecount: vi.fn(),
  },
  reads: {
    listStocktakes: vi.fn(),
    getStocktake: vi.fn(),
    getStocktakeProgress: vi.fn(),
    getStocktakeLines: vi.fn(),
    getStocktakeLedgerSummary: vi.fn(),
    getStocktakeRecountHistory: vi.fn(),
    listStocktakeLinesForExport: vi.fn(),
  },
  context: {
    actor: null as unknown,
    db: {
      tenant: "shop-a",
      authority: { myshopifyDomain: "shop-a.myshopify.com" },
      shopSettings: { findUnique: vi.fn() },
    },
    admin: { graphql: () => undefined },
  },
  listSyncedLocations: vi.fn(),
  isInventoryWriteEnabled: vi.fn(),
  page: {
    loaderData: {} as unknown,
    actionData: undefined as unknown,
    /** `onKeyDown` of every form rendered, keyed by its intent field (or "get"). */
    formKeyHandlers: new Map<string, unknown>(),
  },
}));

vi.mock("./stocktakes/stocktake.server", async () => {
  const actual = await vi.importActual<
    typeof import("./stocktakes/stocktake.server")
  >("./stocktakes/stocktake.server");
  return { ...actual, ...service };
});

vi.mock("./stocktakes/stocktake-read.server", async () => {
  const actual = await vi.importActual<
    typeof import("./stocktakes/stocktake-read.server")
  >("./stocktakes/stocktake-read.server");
  return { ...actual, ...reads };
});

vi.mock("./inventory-writes/locations.server", () => ({ listSyncedLocations }));

vi.mock("./inventory-writes/actor.server", async () => {
  const actual = await vi.importActual<
    typeof import("./inventory-writes/actor.server")
  >("./inventory-writes/actor.server");
  return {
    ...actual,
    requireAdminTenantWithActor: vi.fn(async () => ({
      admin: context.admin,
      db: context.db,
      actor: context.actor,
      tenant: { myshopifyDomain: SHOP },
    })),
  };
});

vi.mock("../tenant/require-admin-tenant.server", () => ({
  requireAdminTenant: vi.fn(async () => ({
    admin: context.admin,
    db: context.db,
    tenant: context.db.authority,
  })),
}));

/** What the count's differences are worth; a count with no differences unless a test says otherwise. */
const values = vi.hoisted(() => ({
  getStocktakeDifferenceValue: vi.fn(),
  listStocktakeLineValues: vi.fn(),
}));
vi.mock("./stocktakes/stocktake-value.server", async () => {
  const actual = await vi.importActual<
    typeof import("./stocktakes/stocktake-value.server")
  >("./stocktakes/stocktake-value.server");
  return { ...actual, ...values };
});

/** The vendors, product types and collections the new count form offers; none unless a test says otherwise. */
const selection = vi.hoisted(() => ({ listCountSelectionChoices: vi.fn() }));
vi.mock("./stocktakes/stocktake-selection.server", () => selection);
const NO_CHOICES = {
  vendors: [],
  productTypes: [],
  collections: [],
  truncated: false,
};

const usage = vi.hoisted(() => ({
  countActiveLocations: vi.fn(),
  countActiveVariants: vi.fn(),
}));
vi.mock("../billing/usage.server", () => usage);

/** The shop's stored time zone; null, as before its first sync, unless a test sets one. */
const shopClock = vi.hoisted(() => ({ readShopTimeZone: vi.fn() }));
vi.mock("./inventory-writes/shop-clock.server", () => shopClock);

vi.mock("../lib/feature-flags.server", () => ({ isInventoryWriteEnabled }));

vi.mock("react-router", async () => {
  const actual =
    await vi.importActual<typeof import("react-router")>("react-router");
  const { Children, isValidElement } = await import("react");
  const Form = (props: {
    children?: ReactNode;
    method?: string;
    onKeyDown?: unknown;
  }) => {
    let intent = props.method === "get" ? "get" : "";
    for (const child of Children.toArray(props.children)) {
      if (
        isValidElement<{ name?: string; value?: string }>(child) &&
        child.props.name === "intent" &&
        child.props.value
      ) {
        intent = child.props.value;
      }
    }
    if (intent) page.formKeyHandlers.set(intent, props.onKeyDown);
    return createElement("form", { method: props.method }, props.children);
  };
  return {
    ...actual,
    useLoaderData: () => page.loaderData,
    useActionData: () => page.actionData,
    useNavigation: () => ({ state: "idle" }),
    // The page sends the next request of a large count itself; rendering to
    // markup runs no effects, so nothing is sent here.
    useSubmit: () => () => undefined,
    useFetcher: () => ({ state: "idle", data: undefined, submit: vi.fn() }),
    useLocation: () => ({ pathname: "/app/page", search: "" }),
    useBlocker: () => ({ state: "unblocked", reset: vi.fn(), proceed: vi.fn() }),
    useNavigate: () => vi.fn(),
    Form,
  };
});

import * as listRoute from "../routes/app.stocktakes";
import * as countRoute from "../routes/app.stocktakes_.$id";
import { loader as exportLoader } from "../routes/app.stocktakes_.$id_.export";
import { STAFF_REQUIRED_MESSAGE } from "./inventory-writes/actor.server";
import { STOCKTAKE_FINISH_STEPS } from "./inventory-writes/plan-steps";
import { PLAN_REFUSAL_HEADER } from "../billing/entitlements.server";
import { forgetPlanLimitCountsForTests } from "../billing/plan-limits.server";

function post(
  path: string,
  fields: Record<string, string>,
  params: Record<string, string> = {},
): ActionFunctionArgs {
  return {
    request: new Request(`https://app.example${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(fields),
    }),
    params,
    context: {},
  } as ActionFunctionArgs;
}

function get(
  path: string,
  params: Record<string, string> = {},
): LoaderFunctionArgs {
  return {
    request: new Request(`https://app.example${path}`),
    params,
    context: {},
  } as LoaderFunctionArgs;
}

const act = (fields: Record<string, string>) =>
  countRoute.action(post(`/app/stocktakes/${ID}`, fields, { id: ID }));

/** Every change the count page can make, with the fields its form sends. */
const CHANGES: Array<Record<string, string>> = [
  { intent: "scan", code: "1111" },
  { intent: "count", lineId: "line-1", countedQty: "7" },
  { intent: "addItems", codes: "RED-750" },
  { intent: "zeroFill" },
  { intent: "clearZeroFill" },
  { intent: "recount", lineId: "line-1" },
  { intent: "keepCount", lineId: "line-1" },
  { intent: "resolveMovement", lineId: "line-1", resolution: "COUNTED_AFTER" },
  { intent: "complete" },
  { intent: "complete", acceptUncounted: "1" },
  { intent: "cancel" },
];

function expectNothingSaved() {
  for (const [name, write] of Object.entries(service)) {
    expect(write, name).not.toHaveBeenCalled();
  }
}

const header = (extra: Partial<StocktakeHeader> = {}): StocktakeHeader => ({
  id: ID,
  name: "Cellar count",
  locationId: CELLAR,
  status: "IN_PROGRESS",
  scope: "FULL",
  quantityBasis: "ON_HAND",
  expectedSource: "LIVE",
  blind: false,
  createdAt: new Date("2026-11-12T09:00:00.000Z"),
  startedAt: new Date("2026-11-12T09:00:00.000Z"),
  startedByUserId: "42",
  completedAt: null,
  completedByUserId: null,
  cancelledAt: null,
  cancelledByUserId: null,
  ...extra,
});

const line = (extra: Partial<StocktakeLineView> = {}): StocktakeLineView => ({
  id: "line-1",
  shopifyVariantId: "gid://shopify/ProductVariant/1",
  title: "Red wine",
  sku: "RED-750",
  barcode: "1111",
  expectedQty: 10,
  countedQty: 12,
  delta: 2,
  countSource: "MANUAL",
  countedAt: new Date("2026-11-12T09:30:00.000Z"),
  countedByUserId: "77",
  movementDetectedQty: null,
  movementBaselineQty: null,
  movementReviewedAt: null,
  recountRequestedAt: null,
  recountRequestedByUserId: null,
  recountFromQty: null,
  ...extra,
});

const PROGRESS: StocktakeProgress = {
  lineCount: 3,
  countedCount: 2,
  countedAboveZeroCount: 2,
  uncountedCount: 1,
  zeroFilledCount: 0,
  differenceCount: 1,
  unitsOver: 2,
  unitsShort: 0,
  movementReviewCount: 0,
  recountCount: 0,
};

const linesPage = (lines: StocktakeLineView[], extra = {}) => ({
  lines,
  total: lines.length,
  page: 1,
  pageCount: 1,
  searchTooBroad: false,
  ...extra,
});

const LOCATIONS = [
  { id: CELLAR, name: "Cellar", isActive: true },
  { id: "gid://shopify/Location/13", name: "Old shop", isActive: false },
];

type CountLoaderData = Awaited<ReturnType<typeof countRoute.loader>>;

async function loadCount(path = `/app/stocktakes/${ID}`) {
  return (await countRoute.loader(get(path, { id: ID }))) as CountLoaderData;
}

/** Loads the count page and renders it the way it reaches the merchant. */
const NO_DIFFERENCES: DifferenceValue = {
  basis: "CURRENT",
  totals: [],
  costedCount: 0,
  uncostedCount: 0,
};

async function renderCount(
  path = `/app/stocktakes/${ID}`,
  actionData: unknown = undefined,
) {
  page.loaderData = await loadCount(path);
  page.actionData = actionData;
  page.formKeyHandlers.clear();
  return renderToStaticMarkup(createElement(countRoute.default));
}

function renderList(loaderData: Record<string, unknown>, actionData?: unknown) {
  page.loaderData = {
    stocktakes: [],
    hasMore: false,
    view: "open",
    page: 1,
    locations: LOCATIONS,
    planActive: true,
    writesEnabled: true,
    choices: NO_CHOICES,
    ...loaderData,
  };
  page.actionData = actionData;
  page.formKeyHandlers.clear();
  return renderToStaticMarkup(createElement(listRoute.default));
}

/** Runs a step and hands back what it answered or threw. */
const attempt = async (run: () => Promise<unknown>): Promise<unknown> => {
  try {
    return await run();
  } catch (thrown) {
    return thrown;
  }
};

beforeEach(() => {
  vi.clearAllMocks();
  context.actor = STAFF;
  shopClock.readShopTimeZone.mockResolvedValue(null);
  values.getStocktakeDifferenceValue.mockResolvedValue(NO_DIFFERENCES);
  values.listStocktakeLineValues.mockResolvedValue(new Map());
  selection.listCountSelectionChoices.mockResolvedValue(NO_CHOICES);
  context.db.shopSettings.findUnique.mockResolvedValue({
    subscriptionActive: true,
  });
  isInventoryWriteEnabled.mockReturnValue(true);
  listSyncedLocations.mockResolvedValue(LOCATIONS);
  reads.listStocktakes.mockResolvedValue({ stocktakes: [], hasMore: false });
  reads.getStocktake.mockResolvedValue(header());
  reads.getStocktakeProgress.mockResolvedValue(PROGRESS);
  reads.getStocktakeLines.mockResolvedValue(linesPage([line()]));
  reads.getStocktakeLedgerSummary.mockResolvedValue({
    attemptCount: 0,
    unfinished: false,
    appliedChangeCount: 0,
    refusedChangeCount: 0,
  });
  reads.getStocktakeRecountHistory.mockResolvedValue({ events: [], total: 0 });
  reads.listStocktakeLinesForExport.mockResolvedValue([line()]);
});

describe("Stocktakes list", () => {
  it("loads the requested view and page, and whether completing is switched on", async () => {
    isInventoryWriteEnabled.mockReturnValue(false);

    const data = await listRoute.loader(
      get("/app/stocktakes?view=closed&page=3"),
    );

    expect(reads.listStocktakes).toHaveBeenCalledWith(context.db, {
      view: "closed",
      page: 3,
    });
    expect(isInventoryWriteEnabled).toHaveBeenCalledWith(
      "stocktakeInventoryWrites",
    );
    expect(data).toMatchObject({
      view: "closed",
      page: 3,
      locations: LOCATIONS,
      writesEnabled: false,
    });
  });

  it("falls back to the first page of open counts for anything else in the address", async () => {
    await listRoute.loader(get("/app/stocktakes?view=everything&page=-2"));

    expect(reads.listStocktakes).toHaveBeenCalledWith(context.db, {
      view: "open",
      page: 1,
    });
  });

  it("starts a count for the signed-in shop and opens it", async () => {
    service.createStocktake.mockResolvedValue({
      ok: true,
      stocktakeId: "st-new",
      lineCount: 40,
      skippedUnsynced: 0,
      skippedUnlinked: 0,
    });

    const response = (await listRoute.action(
      post("/app/stocktakes", {
        intent: "create",
        name: "Friday count",
        locationId: CELLAR,
        scope: "PARTIAL",
        blind: "hide",
        shop: "someone-else.myshopify.com",
      }),
    )) as Response;

    expect(service.createStocktake).toHaveBeenCalledWith(
      context.db,
      context.admin,
      {
        shop: SHOP,
        locationId: CELLAR,
        name: "Friday count",
        scope: "PARTIAL",
        selection: null,
        blind: true,
        actor: STAFF,
      },
    );
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe("/app/stocktakes/st-new");
  });

  it("starts a full count with expected quantities shown unless asked otherwise", async () => {
    service.createStocktake.mockResolvedValue({ ok: false, error: "x" });

    await listRoute.action(
      post("/app/stocktakes", { intent: "create", locationId: CELLAR }),
    );

    expect(service.createStocktake).toHaveBeenCalledWith(
      context.db,
      context.admin,
      expect.objectContaining({ scope: "FULL", blind: false, name: "" }),
    );
  });

  it("starts no count without a signed-in staff member, and keeps what was entered", async () => {
    context.actor = null;

    const actionData = await listRoute.action(
      post("/app/stocktakes", {
        intent: "create",
        name: "Friday count",
        locationId: CELLAR,
        scope: "PARTIAL",
        blind: "hide",
      }),
    );

    expect(actionData).toEqual({
      error: STAFF_REQUIRED_MESSAGE,
      values: {
        name: "Friday count",
        locationId: CELLAR,
        scope: "PARTIAL",
        tag: "",
        blind: "hide",
      },
    });
    expect(service.createStocktake).not.toHaveBeenCalled();
    expect(renderList({}, actionData)).toMatch(
      /<s-text-field[^>]*name="name"[^>]*value="Friday count"/,
    );
  });

  it("shows why a count could not be started and keeps what was entered", async () => {
    service.createStocktake.mockResolvedValue({
      ok: false,
      error: "No tracked items are stocked at this location in Shopify.",
    });

    const actionData = await listRoute.action(
      post("/app/stocktakes", {
        intent: "create",
        name: "Friday count",
        locationId: CELLAR,
        scope: "PARTIAL",
        blind: "hide",
      }),
    );
    const html = renderList({}, actionData);

    expect(html).toMatch(
      /<s-banner[^>]*tone="critical"[^>]*heading="Stocktake issue"/,
    );
    expect(html).toContain(
      "No tracked items are stocked at this location in Shopify.",
    );
    expect(html).toMatch(
      /<s-text-field[^>]*name="name"[^>]*value="Friday count"/,
    );
    expect(html).toMatch(/<s-option value="PARTIAL" selected="true">/);
    expect(html).toMatch(/<s-option value="hide" selected="true">/);
    expect(html).not.toMatch(/<s-option value="FULL" selected/);
  });

  it("refuses an intent it does not know", async () => {
    expect(
      await listRoute.action(post("/app/stocktakes", { intent: "delete" })),
    ).toEqual({ error: "That action is not available." });
    expect(service.createStocktake).not.toHaveBeenCalled();
  });

  describe("a count of one vendor, product type, collection or tag", () => {
    const SUMMER = "gid://shopify/Collection/501";
    const CHOICES = {
      vendors: ["Orchard", "Vineyard & Sons"],
      productTypes: ["Wine"],
      collections: [{ id: SUMMER, title: "Summer wines" }],
      truncated: false,
    };
    const startWith = (fields: Record<string, string>) =>
      listRoute.action(
        post("/app/stocktakes", {
          intent: "create",
          locationId: CELLAR,
          ...fields,
        }),
      );

    beforeEach(() => {
      service.createStocktake.mockResolvedValue({ ok: false, error: "x" });
    });

    it("reads the lists only for the first page of open counts, and points there from the other pages", async () => {
      for (const address of [
        "/app/stocktakes?view=closed",
        "/app/stocktakes?page=2",
      ]) {
        expect(await listRoute.loader(get(address))).toMatchObject({
          choices: null,
        });
      }
      expect(selection.listCountSelectionChoices).not.toHaveBeenCalled();

      const html = renderList({ view: "closed", choices: null });
      expect(html).not.toContain("<s-option-group");
      expect(html).toContain("Items with the tag typed below");
      expect(html).toContain(
        'Vendors, product types and collections are listed on <s-link href="/app/stocktakes">the first page of open counts</s-link>.',
      );
      expect(renderList({ choices: NO_CHOICES })).not.toContain(
        "are listed on",
      );
    });

    it('offers the shop\'s vendors, product types and collections under "What to count"', async () => {
      selection.listCountSelectionChoices.mockResolvedValue(CHOICES);

      const data = await listRoute.loader(get("/app/stocktakes"));
      const html = renderList({ choices: CHOICES });

      expect(selection.listCountSelectionChoices).toHaveBeenCalledWith(
        context.db,
      );
      expect(data).toMatchObject({ choices: CHOICES });
      expect(html).toContain(
        '<s-option-group label="One vendor"><s-option value="VENDOR:Orchard">Orchard</s-option><s-option value="VENDOR:Vineyard &amp; Sons">Vineyard &amp; Sons</s-option></s-option-group>',
      );
      expect(html).toContain(
        '<s-option-group label="One product type"><s-option value="PRODUCT_TYPE:Wine">Wine</s-option></s-option-group>',
      );
      expect(html).toContain(
        `<s-option-group label="One collection"><s-option value="COLLECTION:${SUMMER}">Summer wines</s-option></s-option-group>`,
      );
      expect(html).toContain(
        '<s-option value="TAG">Items with the tag typed below</s-option>',
      );
      expect(html).toMatch(/<s-text-field[^>]*name="tag"/);
      expect(html).not.toContain("The list shows the first");
    });

    it("shows no empty group, and says when a list is cut short", () => {
      const html = renderList({
        choices: { ...NO_CHOICES, vendors: ["Orchard"], truncated: true },
      });

      expect(html).toContain('<s-option-group label="One vendor">');
      expect(html).not.toContain("One product type");
      expect(html).not.toContain("One collection");
      expect(html).toContain(
        "The list shows the first 500 of each kind by name.",
      );
    });

    it.each([
      ["VENDOR:Vineyard & Sons", { kind: "VENDOR", value: "Vineyard & Sons" }],
      ["PRODUCT_TYPE:Wine", { kind: "PRODUCT_TYPE", value: "Wine" }],
      // What follows the first colon is the name, colons included.
      ["VENDOR:Cellar: North", { kind: "VENDOR", value: "Cellar: North" }],
      [`COLLECTION:${SUMMER}`, { kind: "COLLECTION", value: SUMMER }],
    ])("starts a partial count for %s", async (scope, expected) => {
      await startWith({
        scope,
        tag: "ignored unless the tag option is chosen",
      });

      expect(service.createStocktake).toHaveBeenCalledWith(
        context.db,
        context.admin,
        expect.objectContaining({ scope: "PARTIAL", selection: expected }),
      );
    });

    it("starts a count for the tag typed next to the tag option", async () => {
      await startWith({ scope: "TAG", tag: "  clearance " });

      expect(service.createStocktake).toHaveBeenCalledWith(
        context.db,
        context.admin,
        expect.objectContaining({
          scope: "PARTIAL",
          selection: { kind: "TAG", value: "clearance" },
        }),
      );
    });

    it("asks for the tag when the tag option is chosen with none typed, and keeps what was entered", async () => {
      const actionData = await startWith({ scope: "TAG", tag: "  " });

      expect(actionData).toMatchObject({
        error:
          "Type the tag to count, as it is written in Shopify, in at most 255 characters.",
        values: { scope: "TAG", tag: "  " },
      });
      expect(service.createStocktake).not.toHaveBeenCalled();
      expect(renderList({}, actionData)).toMatch(
        /<s-option value="TAG" selected="true">/,
      );
    });

    it.each(["EVERYTHING", "VENDOR:", "TAG:clearance", "SUPPLIER:Acme"])(
      "starts nothing for a choice the form does not offer (%s)",
      async (scope) => {
        const actionData = await startWith({ scope, tag: "clearance" });

        expect(actionData).toMatchObject({
          error: "Choose what to count from the list.",
        });
        expect(service.createStocktake).not.toHaveBeenCalled();
      },
    );

    it("keeps the chosen vendor and the typed tag when the count could not be started", async () => {
      service.createStocktake.mockResolvedValue({
        ok: false,
        error:
          "No tracked item of the vendor Orchard is stocked at this location in Shopify, so there is nothing to count.",
      });

      const actionData = await startWith({
        scope: "VENDOR:Orchard",
        tag: "clearance",
      });
      const html = renderList({ choices: CHOICES }, actionData);

      expect(html).toContain("No tracked item of the vendor Orchard");
      expect(html).toContain(
        '<s-option value="VENDOR:Orchard" selected="true">Orchard</s-option>',
      );
      expect(html).toMatch(
        /<s-text-field[^>]*name="tag"[^>]*value="clearance"/,
      );
      expect(html).not.toMatch(/<s-option value="FULL" selected/);
    });
  });

  it("offers only active locations and submits the form on Enter", () => {
    const html = renderList({});

    expect(html).toContain(`<s-option value="${CELLAR}">Cellar</s-option>`);
    expect(html).not.toContain("Old shop");
    expect(page.formKeyHandlers.get("create")).toBe(submitOnEnter);
    expect(html).not.toContain("<s-banner");
  });

  it("explains what to do when no location is synced", () => {
    const html = renderList({ locations: [] });

    expect(html).toContain("No active locations are synced yet.");
    expect(html).not.toContain('name="locationId"');
  });

  it("says that completing counts is switched off", () => {
    const html = renderList({ writesEnabled: false });

    expect(html).toMatch(
      /<s-banner[^>]*tone="warning"[^>]*heading="Stock changes from counts are switched off"/,
    );
    expect(html).not.toMatch(/FEATURE_/);
  });

  it("lists counts with their location, status, type, progress and a link to open them", () => {
    const entry = (extra: Partial<StocktakeListEntry>): StocktakeListEntry => ({
      ...header(),
      lineCount: 1200,
      countedCount: 37,
      ...extra,
    });
    const html = renderList({
      stocktakes: [
        entry({}),
        entry({
          id: "st-2",
          name: "Spot check",
          scope: "PARTIAL",
          blind: true,
          locationId: "gid://shopify/Location/13",
        }),
        entry({
          id: "st-3",
          name: "Gone",
          locationId: "gid://shopify/Location/99",
        }),
      ],
    });

    expect(html).toContain(
      '<s-link href="/app/stocktakes/st-1">Cellar count</s-link>',
    );
    expect(html).toContain("37 of 1,200");
    expect(html).toContain("In progress");
    expect(html).toContain("2026-11-12 09:00 UTC");
    expect(html).toContain("Partial count, blind");
    // A count keeps the name of a location that was deactivated afterwards.
    expect(html).toContain("Old shop");
    expect(html).toContain("Location no longer in Shopify");
    expect(html).not.toContain("Older counts");
    expect(html).not.toContain("Newer counts");
  });

  it("links to the other view and to the neighbouring pages", () => {
    const open = renderList({ hasMore: true });
    const closed = renderList({ view: "closed", page: 2 });

    expect(open).toContain('href="/app/stocktakes?view=closed"');
    expect(open).toContain('href="/app/stocktakes?page=2"');
    expect(open).toContain("No count in progress");
    expect(closed).toContain('href="/app/stocktakes"');
    expect(closed).toContain('href="/app/stocktakes?view=closed"');
    expect(closed).toContain("Newer counts");
    expect(closed).toContain("No more counts.");
  });
});

describe("Count page loader", () => {
  it("answers 404 for a count this shop does not have", async () => {
    reads.getStocktake.mockResolvedValue(null);

    await expect(loadCount()).rejects.toMatchObject({ status: 404 });
    await expect(
      countRoute.loader(get("/app/stocktakes/", {})),
    ).rejects.toMatchObject({ status: 404 });
    expect(reads.getStocktakeLines).not.toHaveBeenCalled();
  });

  it("reads the filter, search and page from the address", async () => {
    const data = await loadCount(
      `/app/stocktakes/${ID}?filter=uncounted&q=%20red%20&page=4`,
    );

    expect(reads.getStocktake).toHaveBeenCalledWith(context.db, ID);
    expect(reads.getStocktakeLines).toHaveBeenCalledWith(context.db, {
      stocktakeId: ID,
      filter: "uncounted",
      search: "red",
      page: 4,
    });
    expect(data).toMatchObject({
      filter: "uncounted",
      search: "red",
      locationName: "Cellar",
      expectedHidden: false,
      writesEnabled: true,
    });
    expect(data.lines.lines[0]).toMatchObject({ expectedQty: 10, delta: 2 });
    expect(data.progress.differenceCount).toBe(1);
  });

  it("treats an unknown filter as all lines", async () => {
    const data = await loadCount(`/app/stocktakes/${ID}?filter=secret`);

    expect(data.filter).toBe("all");
  });

  it.each(["all", "uncounted", "counted"])(
    "withholds expected quantities from the %s view of a blind count in progress",
    async (filter) => {
      reads.getStocktake.mockResolvedValue(header({ blind: true }));
      reads.getStocktakeLines.mockResolvedValue(
        linesPage([line({ movementDetectedQty: 6, movementBaselineQty: 6 })]),
      );

      const data = await loadCount(`/app/stocktakes/${ID}?filter=${filter}`);

      expect(data.expectedHidden).toBe(true);
      expect(data.lines.lines[0]).toMatchObject({
        countedQty: 12,
        expectedQty: null,
        delta: null,
        movementDetectedQty: null,
        movementBaselineQty: null,
      });
      expect(data.progress).toMatchObject({
        countedCount: 2,
        differenceCount: null,
        unitsOver: null,
        unitsShort: null,
      });
      expect(JSON.stringify(data)).not.toContain('"expectedQty":10');
    },
  );

  it.each(["differences", "movement"])(
    "shows expected quantities in the %s view of a blind count, for review",
    async (filter) => {
      reads.getStocktake.mockResolvedValue(header({ blind: true }));

      const data = await loadCount(`/app/stocktakes/${ID}?filter=${filter}`);

      expect(data.expectedHidden).toBe(false);
      expect(data.lines.lines[0]).toMatchObject({ expectedQty: 10, delta: 2 });
      expect(data.progress.differenceCount).toBe(1);
    },
  );

  it("shows expected quantities of a blind count once it is closed", async () => {
    reads.getStocktake.mockResolvedValue(
      header({ blind: true, status: "COMPLETED" }),
    );

    const data = await loadCount();

    expect(data.expectedHidden).toBe(false);
    expect(data.lines.lines[0].expectedQty).toBe(10);
  });
});

describe("Count page action", () => {
  it("always acts on the count in the address, whatever the form says", async () => {
    service.zeroFillUncounted.mockResolvedValue({ ok: true, lines: 2 });

    await act({ intent: "zeroFill", stocktakeId: "st-other", id: "st-other" });

    expect(service.zeroFillUncounted).toHaveBeenCalledWith(context.db, {
      stocktakeId: ID,
      actor: STAFF,
    });
  });

  it("does nothing without a count in the address", async () => {
    expect(
      await countRoute.action(
        post("/app/stocktakes/", { intent: "zeroFill" }, {}),
      ),
    ).toEqual({ error: "Stocktake not found" });
    expect(service.zeroFillUncounted).not.toHaveBeenCalled();
  });

  it("refuses an intent it does not know", async () => {
    expect(await act({ intent: "delete" })).toEqual({
      error: "That action is not available.",
    });
    expect(await act({})).toEqual({ error: "That action is not available." });
  });

  it.each(CHANGES)(
    "saves nothing for $intent without a signed-in staff member",
    async (fields) => {
      context.actor = null;

      expect(await act(fields)).toMatchObject({
        error: STAFF_REQUIRED_MESSAGE,
      });
      expectNothingSaved();
    },
  );

  it("hands a pasted list back, and keeps the scan field ready, when no staff member is signed in", async () => {
    context.actor = null;
    const codes = "RED-750\nWHITE-750\nROSE-750";

    expect(await act({ intent: "addItems", codes })).toEqual({
      error: STAFF_REQUIRED_MESSAGE,
      codes,
    });
    expect(await act({ intent: "scan", code: "1111" })).toEqual({
      error: STAFF_REQUIRED_MESSAGE,
      scannedAt: expect.any(Number),
    });
    // The other steps have nothing to hand back.
    expect(await act({ intent: "zeroFill" })).toEqual({
      error: STAFF_REQUIRED_MESSAGE,
    });
    expectNothingSaved();
  });

  describe("scan", () => {
    it("counts one unit unless a quantity is given, and says what the count is now", async () => {
      service.recordStocktakeScan.mockResolvedValue({
        ok: true,
        lineId: "line-1",
        title: "Red wine",
        countedQty: 1234,
        added: false,
      });

      const single = await act({ intent: "scan", code: "1111" });
      await act({ intent: "scan", code: "1111", quantity: "6" });

      expect(service.recordStocktakeScan).toHaveBeenNthCalledWith(
        1,
        context.db,
        context.admin,
        {
          stocktakeId: ID,
          code: "1111",
          quantity: 1,
          actor: STAFF,
        },
      );
      expect(service.recordStocktakeScan).toHaveBeenNthCalledWith(
        2,
        context.db,
        context.admin,
        expect.objectContaining({ quantity: 6 }),
      );
      expect(single).toEqual({
        ok: true,
        scannedAt: expect.any(Number),
        notice: "Red wine: 1,234 counted",
      });
    });

    it("says when the scan put the item on the count", async () => {
      service.recordStocktakeScan.mockResolvedValue({
        ok: true,
        lineId: "line-9",
        title: "Port",
        countedQty: 1,
        added: true,
      });

      expect(await act({ intent: "scan", code: "6666" })).toMatchObject({
        notice: "Port: 1 counted (added to this count)",
      });
    });

    it("says when the scan began a recount", async () => {
      service.recordStocktakeScan.mockResolvedValue({
        ok: true,
        lineId: "line-1",
        title: "Red wine",
        countedQty: 1,
        added: false,
        recounted: true,
      });

      expect(await act({ intent: "scan", code: "1111" })).toMatchObject({
        notice: "Red wine: 1 counted (recount started from zero)",
      });
    });

    it.each(["0", "-1", "1.5", "abc", "1000001"])(
      "does not count a quantity of %s",
      async (quantity) => {
        expect(await act({ intent: "scan", code: "1111", quantity })).toEqual({
          error:
            "Enter the scanned quantity as a whole number from 1 to 1,000,000.",
          scannedAt: expect.any(Number),
        });
        expect(service.recordStocktakeScan).not.toHaveBeenCalled();
      },
    );

    it("reports a code that could not be counted and still readies the field for the next scan", async () => {
      service.recordStocktakeScan.mockResolvedValue({
        ok: false,
        error: "No item in this shop's catalog has the barcode or SKU 0000.",
      });

      expect(await act({ intent: "scan", code: "0000" })).toEqual({
        error: "No item in this shop's catalog has the barcode or SKU 0000.",
        scannedAt: expect.any(Number),
      });
    });
  });

  describe("count", () => {
    it("saves a typed count for a line of this count", async () => {
      service.saveStocktakeCount.mockResolvedValue({ ok: true });

      expect(
        await act({ intent: "count", lineId: "line-1", countedQty: " 7 " }),
      ).toEqual({ ok: true, notice: "Count saved." });
      expect(service.saveStocktakeCount).toHaveBeenCalledWith(
        context.db,
        context.admin,
        {
          stocktakeId: ID,
          lineId: "line-1",
          countedQty: 7,
          actor: STAFF,
        },
      );
    });

    it("clears the count when the field is emptied", async () => {
      service.saveStocktakeCount.mockResolvedValue({ ok: true });

      expect(
        await act({ intent: "count", lineId: "line-1", countedQty: "  " }),
      ).toEqual({ ok: true, notice: "Count cleared." });
      expect(service.saveStocktakeCount).toHaveBeenCalledWith(
        context.db,
        context.admin,
        expect.objectContaining({ countedQty: null }),
      );
    });

    it.each(["-4", "2.5", "seven", "1000001"])(
      "does not save %s as a count",
      async (countedQty) => {
        expect(
          await act({ intent: "count", lineId: "line-1", countedQty }),
        ).toEqual({
          error:
            "Enter the counted quantity as a whole number from 0 to 1,000,000.",
        });
        expect(service.saveStocktakeCount).not.toHaveBeenCalled();
      },
    );

    it("needs a line, and passes on why a count was not saved", async () => {
      expect(await act({ intent: "count", countedQty: "3" })).toEqual({
        error: "Stocktake line not found",
      });
      expect(await act({ intent: "count", lineId: "line-1" })).toEqual({
        error:
          "Enter the counted quantity as a whole number from 0 to 1,000,000.",
      });
      expect(service.saveStocktakeCount).not.toHaveBeenCalled();

      service.saveStocktakeCount.mockResolvedValue({
        ok: false,
        error: "This count is closed. Its lines can no longer be changed.",
      });
      expect(
        await act({ intent: "count", lineId: "line-1", countedQty: "3" }),
      ).toEqual({
        error: "This count is closed. Its lines can no longer be changed.",
      });
    });
  });

  describe("recount", () => {
    it("asks for a line of this count to be counted again, in the name of whoever asked", async () => {
      service.requestStocktakeRecount.mockResolvedValue({ ok: true });

      expect(
        await act({ intent: "recount", lineId: "line-1", stocktakeId: "x" }),
      ).toEqual({
        ok: true,
        notice:
          "Recount asked for. The count cannot be completed until the item is counted again.",
      });
      expect(service.requestStocktakeRecount).toHaveBeenCalledWith(context.db, {
        stocktakeId: ID,
        lineId: "line-1",
        actor: STAFF,
      });
      expect(service.withdrawStocktakeRecount).not.toHaveBeenCalled();
    });

    it("keeps the count a line has when the recount is called off", async () => {
      service.withdrawStocktakeRecount.mockResolvedValue({ ok: true });

      expect(await act({ intent: "keepCount", lineId: "line-1" })).toEqual({
        ok: true,
        notice: "Count kept. The item no longer waits for a recount.",
      });
      // Who took the request back goes into the count's history.
      expect(service.withdrawStocktakeRecount).toHaveBeenCalledWith(
        context.db,
        { stocktakeId: ID, lineId: "line-1", actor: STAFF },
      );
      expect(service.requestStocktakeRecount).not.toHaveBeenCalled();
    });

    it.each(["recount", "keepCount"])(
      "needs a line for %s, and passes on why it was refused",
      async (intent) => {
        expect(await act({ intent })).toEqual({
          error: "Stocktake line not found",
        });
        expect(service.requestStocktakeRecount).not.toHaveBeenCalled();
        expect(service.withdrawStocktakeRecount).not.toHaveBeenCalled();

        const refusal = {
          ok: false,
          error: "This count is closed. Its lines can no longer be changed.",
        };
        service.requestStocktakeRecount.mockResolvedValue(refusal);
        service.withdrawStocktakeRecount.mockResolvedValue(refusal);
        expect(await act({ intent, lineId: "line-1" })).toEqual({
          error: "This count is closed. Its lines can no longer be changed.",
        });
      },
    );
  });

  describe("adding items", () => {
    it("adds a pasted list and says how many were new", async () => {
      service.addStocktakeItems.mockResolvedValue({
        ok: true,
        added: 1,
        alreadyOnCount: 2,
      });

      expect(await act({ intent: "addItems", codes: "RED-750\n2222" })).toEqual(
        {
          ok: true,
          notice: "1 item added to the count. 2 items already on the count.",
        },
      );
      expect(service.addStocktakeItems).toHaveBeenCalledWith(
        context.db,
        context.admin,
        {
          stocktakeId: ID,
          codesText: "RED-750\n2222",
        },
      );

      service.addStocktakeItems.mockResolvedValue({
        ok: true,
        added: 3,
        alreadyOnCount: 0,
      });
      expect(await act({ intent: "addItems", codes: "a\nb\nc" })).toEqual({
        ok: true,
        notice: "3 items added to the count.",
      });
    });

    it("names the lines that could not be added and hands the list back", async () => {
      service.addStocktakeItems.mockResolvedValue({
        ok: false,
        error: "Some lines could not be added. Nothing was added to the count.",
        details: ["Line 2: no item has the barcode or SKU 0000."],
      });

      const actionData = await act({
        intent: "addItems",
        codes: "RED-750\n0000",
      });
      const html = await renderCount(undefined, actionData);

      expect(actionData).toEqual({
        error: "Some lines could not be added. Nothing was added to the count.",
        details: ["Line 2: no item has the barcode or SKU 0000."],
        codes: "RED-750\n0000",
      });
      expect(html).toContain("Line 2: no item has the barcode or SKU 0000.");
      expect(html).toMatch(
        /<s-text-area[^>]*name="codes"[^>]*value="RED-750\n0000"/,
      );
    });

    it("does not hand back a list that is too long to be one", async () => {
      service.addStocktakeItems.mockResolvedValue({
        ok: false,
        error: "The list is too long.",
        details: [],
      });

      const actionData = await act({
        intent: "addItems",
        codes: "x".repeat(50_001),
      });

      expect(actionData).toMatchObject({ error: "The list is too long." });
      expect((actionData as { codes?: string }).codes).toBeUndefined();
    });
  });

  describe("missed items", () => {
    it("marks uncounted items as zero", async () => {
      service.zeroFillUncounted.mockResolvedValue({ ok: true, lines: 14 });
      expect(await act({ intent: "zeroFill" })).toEqual({
        ok: true,
        notice: "14 items marked as zero.",
      });

      service.zeroFillUncounted.mockResolvedValue({ ok: true, lines: 0 });
      expect(await act({ intent: "zeroFill" })).toEqual({
        ok: true,
        notice: "Every item already has a count.",
      });

      service.zeroFillUncounted.mockResolvedValue({
        ok: false,
        error: "closed",
      });
      expect(await act({ intent: "zeroFill" })).toEqual({ error: "closed" });
    });

    it("takes the zeros back", async () => {
      service.clearZeroFill.mockResolvedValue({ ok: true, lines: 1 });

      expect(await act({ intent: "clearZeroFill" })).toEqual({
        ok: true,
        notice: "1 item set back to not counted.",
      });
      expect(service.clearZeroFill).toHaveBeenCalledWith(context.db, {
        stocktakeId: ID,
      });
    });
  });

  describe("movement review", () => {
    it("settles one line, or every waiting line when none is named", async () => {
      service.resolveStocktakeMovement.mockResolvedValue({
        ok: true,
        resolved: 1,
        remaining: 2,
      });

      expect(
        await act({
          intent: "resolveMovement",
          lineId: "line-1",
          resolution: "COUNTED_AFTER",
        }),
      ).toEqual({
        ok: true,
        notice: "1 item reviewed. 2 items still to review.",
      });
      expect(service.resolveStocktakeMovement).toHaveBeenLastCalledWith(
        context.db,
        { stocktakeId: ID, lineIds: ["line-1"], resolution: "COUNTED_AFTER" },
      );

      service.resolveStocktakeMovement.mockResolvedValue({
        ok: true,
        resolved: 3,
        remaining: 0,
      });
      expect(
        await act({ intent: "resolveMovement", resolution: "COUNTED_BEFORE" }),
      ).toEqual({
        ok: true,
        notice: "3 items reviewed. The count can be completed.",
      });
      expect(service.resolveStocktakeMovement).toHaveBeenLastCalledWith(
        context.db,
        { stocktakeId: ID, lineIds: null, resolution: "COUNTED_BEFORE" },
      );
    });

    it("says when there was nothing left to review, and passes on a refusal", async () => {
      service.resolveStocktakeMovement.mockResolvedValue({
        ok: true,
        resolved: 0,
        remaining: 0,
      });
      expect(
        await act({ intent: "resolveMovement", resolution: "COUNTED_AFTER" }),
      ).toEqual({
        error: "That item no longer waits for review. Reload the page.",
      });

      service.resolveStocktakeMovement.mockResolvedValue({
        ok: false,
        error:
          "Choose whether the item was counted before or after the stock moved.",
      });
      expect(await act({ intent: "resolveMovement" })).toEqual({
        error:
          "Choose whether the item was counted before or after the stock moved.",
      });
    });
  });

  describe("complete", () => {
    it("completes as the staff member, leaving uncounted items alone only when asked", async () => {
      service.completeStocktake.mockResolvedValue({
        ok: true,
        alreadyCompleted: false,
      });

      expect(await act({ intent: "complete" })).toEqual({
        ok: true,
        notice: "Count completed. Its differences are applied in Shopify.",
      });
      expect(service.completeStocktake).toHaveBeenLastCalledWith(
        context.db,
        context.admin,
        STAFF,
        ID,
        { acceptUncounted: false },
      );

      await act({ intent: "complete", acceptUncounted: "1" });
      expect(service.completeStocktake).toHaveBeenLastCalledWith(
        context.db,
        context.admin,
        STAFF,
        ID,
        { acceptUncounted: true },
      );

      await act({ intent: "complete", acceptUncounted: "true" });
      expect(service.completeStocktake).toHaveBeenLastCalledWith(
        context.db,
        context.admin,
        STAFF,
        ID,
        { acceptUncounted: false },
      );
    });

    describe("a count too large for one request", () => {
      const STILL_READING =
        "Shopify's current quantities still have to be read for 48,000 items on this count. Complete the count again to continue. Nothing was sent to Shopify.";
      const stillReading = {
        ok: false,
        error: STILL_READING,
        problems: [],
        blocker: null,
        continues: { step: "READ", remaining: 48_000 },
      };

      it("tells the page what is left and how uncounted items were treated", async () => {
        service.completeStocktake.mockResolvedValue(stillReading);

        expect(await act({ intent: "complete" })).toEqual({
          error: STILL_READING,
          problems: [],
          blocker: null,
          continues: { step: "READ", remaining: 48_000 },
          acceptUncounted: false,
        });
        expect(
          await act({ intent: "complete", acceptUncounted: "1" }),
        ).toMatchObject({ acceptUncounted: true });
      });

      it("shows what is left and a way to pause instead of asking for another press", async () => {
        service.completeStocktake.mockResolvedValue(stillReading);

        const html = await renderCount(
          undefined,
          await act({ intent: "complete" }),
        );

        expect(html).toMatch(
          /<s-banner[^>]*tone="info"[^>]*heading="Completing the count"/,
        );
        expect(html).toContain(
          "Shopify&#x27;s current quantity is still to be read for 48,000 items. Nothing is sent to Shopify until every item is read. Keep this page open: it carries on by itself until the count is completed.",
        );
        expect(html).toMatch(/<s-button[^>]*>Pause<\/s-button>/);
        expect(html).not.toContain('heading="Stocktake issue"');
        expect(html).not.toContain("Complete the count again to continue");
      });

      it("shows the differences still to send once every item is read", async () => {
        service.completeStocktake.mockResolvedValue({
          ...stillReading,
          error: "Shopify confirmed these changes, but 40,000 more remain.",
          continues: { step: "SEND", remaining: 40_000 },
        });

        const html = await renderCount(
          undefined,
          await act({ intent: "complete" }),
        );

        expect(html).toContain(
          "40,000 differences are still to be sent to Shopify.",
        );
      });

      it("leaves a result that needs the merchant as it is", async () => {
        service.completeStocktake.mockResolvedValue({
          ok: false,
          error:
            "Stock moved in Shopify for 2 items while this count was open.",
          problems: [],
          blocker: "MOVEMENT",
        });

        const actionData = await act({ intent: "complete" });
        const html = await renderCount(undefined, actionData);

        expect(actionData).not.toHaveProperty("continues");
        expect(actionData).not.toHaveProperty("acceptUncounted");
        expect(html).toContain('heading="Stocktake issue"');
        expect(html).not.toContain("Completing the count");
      });
    });

    it("says so when the count was already completed", async () => {
      service.completeStocktake.mockResolvedValue({
        ok: true,
        alreadyCompleted: true,
      });

      expect(await act({ intent: "complete" })).toEqual({
        ok: true,
        notice:
          "This count was already completed. Nothing more was sent to Shopify.",
      });
    });

    it("shows what Shopify refused, line by line", async () => {
      service.completeStocktake.mockResolvedValue({
        ok: false,
        error: "Shopify did not accept 1 of 2 changes. The count stays open.",
        problems: [
          {
            shopifyVariantId: "gid://shopify/ProductVariant/2",
            title: "White wine",
            message: "The item is not stocked at the location.",
          },
        ],
        blocker: null,
      });

      const actionData = await act({ intent: "complete" });
      const html = await renderCount(undefined, actionData);

      expect(actionData).toEqual({
        error: "Shopify did not accept 1 of 2 changes. The count stays open.",
        problems: [
          expect.objectContaining({
            title: "White wine",
            message: "The item is not stocked at the location.",
          }),
        ],
        blocker: null,
      });
      expect(html).toMatch(
        /<s-banner[^>]*tone="critical"[^>]*heading="Stocktake issue"/,
      );
      expect(html).toContain(
        "White wine: The item is not stocked at the location.",
      );
    });
  });

  describe("cancel", () => {
    it("cancels the count as the signed-in staff member", async () => {
      service.cancelStocktake.mockResolvedValue({
        ok: true,
        alreadyCancelled: false,
      });

      expect(await act({ intent: "cancel" })).toEqual({
        ok: true,
        notice: "Count cancelled. Nothing was changed in Shopify.",
      });
      expect(service.cancelStocktake).toHaveBeenCalledWith(context.db, {
        stocktakeId: ID,
        actor: STAFF,
      });

      service.cancelStocktake.mockResolvedValue({
        ok: true,
        alreadyCancelled: true,
      });
      expect(await act({ intent: "cancel" })).toEqual({
        ok: true,
        notice: "This count was already cancelled.",
      });
    });

    it("passes on why a count cannot be cancelled", async () => {
      service.cancelStocktake.mockResolvedValue({
        ok: false,
        error: "This count has already changed 1 item in Shopify.",
      });

      expect(await act({ intent: "cancel" })).toEqual({
        error: "This count has already changed 1 item in Shopify.",
      });
    });
  });
});

describe("Count page", () => {
  it("shows an open count with its scan, add, count and finish forms", async () => {
    const html = await renderCount();

    expect(html).toContain('heading="Cellar count"');
    expect(html).toContain("In progress");
    expect(html).toContain("Full count");
    expect(html).toContain(
      "Cellar · started 2026-11-12 09:00 UTC by staff ID 42",
    );
    expect(html).toContain(
      "2 of 3 items counted · 1 item with a difference (2 units over, 0 units short)",
    );
    expect(html).toContain(`href="/app/stocktakes/${ID}/export"`);
    expect(html).toMatch(
      /<s-text-field[^>]*label="Barcode or SKU"[^>]*name="code"/,
    );
    expect(html).toMatch(/<s-number-field[^>]*name="quantity"[^>]*value="1"/);
    expect(html).toMatch(
      /<s-number-field[^>]*name="countedQty"[^>]*value="12"/,
    );
    expect(html).toContain("Red wine");
    expect(html).toContain("RED-750");
    expect(html).toContain("+2");
    expect(html).toContain("Typed");
    expect(html).not.toContain("<s-banner");

    for (const intent of ["scan", "count", "get"]) {
      expect(page.formKeyHandlers.get(intent), intent).toBe(submitOnEnter);
    }
    // Forms that are only a button, or a text area, keep the browser's own behaviour.
    for (const intent of ["addItems", "zeroFill", "complete"]) {
      expect(page.formKeyHandlers.has(intent), intent).toBe(true);
      expect(page.formKeyHandlers.get(intent), intent).toBeUndefined();
    }
  });

  it("offers the two ways to finish a count that has uncounted items", async () => {
    const html = await renderCount();

    expect(html).toContain("1 item has no count.");
    expect(html).toContain("Mark it as zero");
    expect(html).toContain("Complete and leave it unchanged");
    expect(html).toContain('name="acceptUncounted" value="1"');
    expect(html).not.toContain(">Complete count<");
  });

  it("offers a plain complete when every item is counted, and an undo for zero-filled items", async () => {
    reads.getStocktakeProgress.mockResolvedValue({
      ...PROGRESS,
      countedCount: 3,
      uncountedCount: 0,
      zeroFilledCount: 2,
    });

    const html = await renderCount();

    expect(html).toContain("Complete count");
    expect(html).not.toContain("acceptUncounted");
    expect(html).toContain(
      "2 items marked as zero because nobody counted them.",
    );
    expect(page.formKeyHandlers.has("clearZeroFill")).toBe(true);
    expect(page.formKeyHandlers.has("zeroFill")).toBe(false);
  });

  it("keeps completing unavailable while it is switched off or nothing is counted", async () => {
    const completeButton =
      /<input type="hidden" name="intent" value="complete"\/>.*?<s-button type="submit" variant="primary"( disabled="true")?>/s;
    reads.getStocktakeProgress.mockResolvedValue({
      ...PROGRESS,
      countedCount: 3,
      uncountedCount: 0,
    });

    expect((await renderCount()).match(completeButton)?.[1]).toBeUndefined();

    isInventoryWriteEnabled.mockReturnValue(false);
    const switchedOff = await renderCount();
    expect(switchedOff.match(completeButton)?.[1]).toBe(' disabled="true"');
    expect(switchedOff).toContain("Stock changes from counts are switched off");
    expect(switchedOff).not.toMatch(/FEATURE_/);

    isInventoryWriteEnabled.mockReturnValue(true);
    reads.getStocktakeProgress.mockResolvedValue({
      ...PROGRESS,
      countedCount: 0,
      uncountedCount: 3,
    });
    expect((await renderCount()).match(completeButton)?.[1]).toBe(
      ' disabled="true"',
    );
  });

  it("points to the items whose stock moved", async () => {
    reads.getStocktakeProgress.mockResolvedValue({
      ...PROGRESS,
      movementReviewCount: 2,
    });

    const html = await renderCount();

    expect(html).toMatch(
      /<s-banner[^>]*tone="warning"[^>]*heading="Stock moved during this count"/,
    );
    expect(html).toContain(`href="/app/stocktakes/${ID}?filter=movement"`);
    expect(html).toContain("Stock moved (2)");
  });

  it("lets each moved line be settled either way, showing the change each choice makes", async () => {
    reads.getStocktakeProgress.mockResolvedValue({
      ...PROGRESS,
      movementReviewCount: 2,
    });
    reads.getStocktakeLines.mockResolvedValue(
      linesPage(
        [
          line({ movementDetectedQty: 6 }),
          line({ id: "line-2", title: "White wine", movementDetectedQty: 25 }),
        ],
        { total: 2 },
      ),
    );

    const html = await renderCount(`/app/stocktakes/${ID}?filter=movement`);

    expect(html).toContain(
      "Shopify had 10 when the count started and has 6 now.",
    );
    expect(html).toContain("Counted before the stock moved (change +2)");
    expect(html).toContain("Counted after the stock moved (change +6)");
    expect(html).toContain("Counted after the stock moved (change -13)");
    expect(html).toContain('name="lineId" value="line-2"');
    expect(html).toContain('name="resolution" value="COUNTED_BEFORE"');
    expect(html).toContain("All were counted before the stock moved");
    expect(html).toContain("All were counted after the stock moved");
    // The review view replaces the count fields and needs no second banner.
    expect(html).not.toContain('name="countedQty"');
    expect(html).not.toContain("<s-banner");
  });

  it("notes how a reviewed line was settled", async () => {
    reads.getStocktakeLines.mockResolvedValue(
      linesPage([
        line({
          movementDetectedQty: 6,
          movementBaselineQty: 6,
          movementReviewedAt: new Date("2026-11-12T10:00:00Z"),
          delta: 6,
        }),
        line({
          id: "line-2",
          countSource: "SCAN",
          movementDetectedQty: 6,
          movementReviewedAt: new Date("2026-11-12T10:00:00Z"),
        }),
        line({
          id: "line-3",
          countSource: "ZERO_FILL",
          countedQty: 0,
          delta: -10,
        }),
      ]),
    );

    const html = await renderCount();

    expect(html).toContain("Typed, counted after stock moved to 6");
    expect(html).toContain("Scanned, stock moved after it was counted");
    expect(html).toContain("Marked as zero");
  });

  it("hides expected quantities and differences while a blind count is counted", async () => {
    reads.getStocktake.mockResolvedValue(header({ blind: true }));

    const html = await renderCount();

    expect(html).toContain("Blind count");
    expect(html).toContain("This is a blind count");
    expect(html).not.toContain(">Expected<");
    expect(html).not.toContain(">Difference<");
    expect(html).not.toContain("+2");
    expect(html).not.toContain("with a difference");
    // The Differences view is offered, without saying how many there are.
    expect(html).toContain(
      `href="/app/stocktakes/${ID}?filter=differences">Differences</s-link>`,
    );
    expect(html).toMatch(
      /<s-number-field[^>]*name="countedQty"[^>]*value="12"/,
    );
  });

  it("says when a count is partly applied", async () => {
    reads.getStocktakeLedgerSummary.mockResolvedValue({
      attemptCount: 1,
      unfinished: false,
      appliedChangeCount: 4,
      refusedChangeCount: 1,
    });
    const refused = await renderCount();

    reads.getStocktakeLedgerSummary.mockResolvedValue({
      attemptCount: 1,
      unfinished: true,
      appliedChangeCount: 0,
      refusedChangeCount: 0,
    });
    const unfinished = await renderCount();

    expect(refused).toContain('heading="This count is partly applied"');
    expect(refused).toContain(
      "Shopify confirmed 4 of this count&#x27;s changes and refused 1 in the last attempt.",
    );
    expect(unfinished).toContain(
      "Shopify has not finished answering the last attempt to complete this count.",
    );
  });

  it("says when an open count's expected quantities came from the last sync", async () => {
    const heading = 'heading="Expected quantities are from the last sync"';

    expect(await renderCount()).not.toContain(heading);

    reads.getStocktake.mockResolvedValue(header({ expectedSource: "SYNC" }));
    const synced = await renderCount();
    expect(synced).toContain(heading);
    expect(synced).toContain("read from Shopify when it is first counted");

    reads.getStocktake.mockResolvedValue(
      header({
        expectedSource: "SYNC",
        status: "COMPLETED",
        completedAt: new Date("2026-11-12T11:15:00.000Z"),
      }),
    );
    expect(await renderCount()).not.toContain(heading);
  });

  it("shows a completed count read-only", async () => {
    reads.getStocktake.mockResolvedValue(
      header({
        status: "COMPLETED",
        completedAt: new Date("2026-11-12T11:15:00.000Z"),
        completedByUserId: "42",
      }),
    );
    reads.getStocktakeLedgerSummary.mockResolvedValue({
      attemptCount: 1,
      unfinished: false,
      appliedChangeCount: 1,
      refusedChangeCount: 0,
    });

    const html = await renderCount();

    expect(html).toContain("Completed 2026-11-12 11:15 UTC by staff ID 42.");
    expect(html).toContain("Red wine");
    expect(html).toContain("How counted");
    expect(html).not.toContain('method="post"');
    expect(html).not.toContain("<s-banner");
    expect(html).not.toContain("Finish the count");
    expect([...page.formKeyHandlers.keys()]).toEqual(["get"]);
  });

  it("shows a cancelled count read-only, even when nobody was signed in", async () => {
    reads.getStocktake.mockResolvedValue(
      header({
        status: "CANCELLED",
        cancelledAt: new Date("2026-11-12T11:15:00.000Z"),
        startedByUserId: null,
      }),
    );

    const html = await renderCount();

    expect(html).toContain("by staff not recorded");
    expect(html).toContain(
      "Cancelled 2026-11-12 11:15 UTC by staff not recorded. Nothing was changed in Shopify.",
    );
    expect(html).not.toContain('method="post"');
  });

  it("keeps the filter and search in page and filter links", async () => {
    reads.getStocktakeLines.mockResolvedValue(
      linesPage([line()], { total: 120, page: 2, pageCount: 3 }),
    );

    const html = await renderCount(
      `/app/stocktakes/${ID}?filter=counted&q=red+wine&page=2`,
    );

    expect(html).toContain("Page 2 of 3");
    expect(html).toContain(
      `href="/app/stocktakes/${ID}?filter=counted&amp;q=red+wine"`,
    );
    expect(html).toContain(
      `href="/app/stocktakes/${ID}?filter=counted&amp;q=red+wine&amp;page=3"`,
    );
    expect(html).toContain(
      `href="/app/stocktakes/${ID}?filter=uncounted&amp;q=red+wine"`,
    );
    expect(html).toContain('name="filter" value="counted"');
    expect(html).toMatch(/<s-text-field[^>]*name="q"[^>]*value="red wine"/);
    expect(html).toContain(`href="/app/stocktakes/${ID}?filter=counted">Clear`);
    expect(html).toMatch(/<s-text[^>]*>Counted \(2\)<\/s-text>/);
  });

  it.each([
    ["", "No items are on this count yet."],
    ["?q=zzz", "No item on this count matches that search."],
    ["?filter=movement", "No item waits for review."],
    ["?filter=uncounted", "No items in this view."],
  ])("explains an empty list at %s", async (query, message) => {
    reads.getStocktakeLines.mockResolvedValue(linesPage([]));

    const html = await renderCount(`/app/stocktakes/${ID}${query}`);

    expect(html).toContain(message);
    expect(html).not.toContain("<s-table");
  });

  it("says when a search was too broad to look at every match", async () => {
    reads.getStocktakeLines.mockResolvedValue(
      linesPage([line()], { searchTooBroad: true }),
    );

    expect(await renderCount(`/app/stocktakes/${ID}?q=a`)).toContain(
      "Many items match that search",
    );
  });

  it("shows merchant text as text", async () => {
    reads.getStocktake.mockResolvedValue(
      header({ name: '<img src=x onerror="alert(1)">' }),
    );
    reads.getStocktakeLines.mockResolvedValue(
      linesPage([line({ title: "<script>alert(1)</script>", sku: '"><b>' })]),
    );

    const html = await renderCount();

    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<b>");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
  });
});

describe("Count sheet export", () => {
  const exportCount = () =>
    exportLoader(
      get(`/app/stocktakes/${ID}/export`, { id: ID }),
    ) as Promise<Response>;

  it("answers 404 in plain text for a count this shop does not have", async () => {
    reads.getStocktake.mockResolvedValue(null);

    const response = await exportCount();

    expect(response.status).toBe(404);
    expect(response.headers.get("Content-Type")).toBe(
      "text/plain; charset=utf-8",
    );
    expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(await response.text()).toBe("Stocktake not found");
    expect(reads.listStocktakeLinesForExport).not.toHaveBeenCalled();
  });

  it("downloads one row per item as a private CSV file", async () => {
    reads.listStocktakeLinesForExport.mockResolvedValue([
      line({
        movementDetectedQty: 6,
        movementBaselineQty: 6,
        movementReviewedAt: new Date("2026-11-12T10:00:00Z"),
        delta: 6,
      }),
      line({
        id: "line-2",
        title: "White wine",
        sku: null,
        barcode: null,
        countedQty: null,
        delta: null,
        countSource: null,
        countedAt: null,
        countedByUserId: null,
      }),
      line({ id: "line-3", title: "Rosé", movementDetectedQty: 4 }),
    ]);
    values.listStocktakeLineValues.mockResolvedValue(
      new Map([
        [
          "line-1",
          {
            unitCost: {
              amount: new Prisma.Decimal("4.250000"),
              currencyCode: "USD",
            },
            value: "25.5",
          },
        ],
      ]),
    );

    const response = await exportCount();
    const [head, ...rows] = (await response.text()).trimEnd().split("\r\n");

    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe(
      "text/csv; charset=utf-8",
    );
    expect(response.headers.get("Content-Disposition")).toContain(
      "stocktake-2026-11-12.csv",
    );
    expect(response.headers.get("Cache-Control")).toContain("no-store");
    expect(head).toBe(
      "Count,Location,Status,Item,SKU,Barcode,Expected,Counted,Difference,How counted,Counted at (UTC),Counted by staff ID,Stock moved during count,Measured from,Unit cost,Difference value,Currency,Recount",
    );
    expect(rows).toEqual([
      'Cellar count,Cellar,In progress,Red wine,RED-750,1111,10,12,6,Typed,2026-11-12T09:30:00.000Z,77,"Yes, reviewed",6,4.25,25.5,USD,',
      "Cellar count,Cellar,In progress,White wine,,,10,,,,,,,,,,,",
      // A difference with no unit cost has no value to give.
      'Cellar count,Cellar,In progress,Rosé,RED-750,1111,10,12,2,Typed,2026-11-12T09:30:00.000Z,77,"Yes, not reviewed",,,,,',
    ]);
    expect(reads.listStocktakeLinesForExport).toHaveBeenCalledWith(
      context.db,
      ID,
    );
    // The costs are read for this shop's count, in the state it is in.
    expect(values.listStocktakeLineValues).toHaveBeenCalledWith(
      context.db,
      expect.objectContaining({ id: ID, status: "IN_PROGRESS" }),
    );
  });

  it("writes a shortage as a negative value that stays a number in a spreadsheet", async () => {
    reads.getStocktake.mockResolvedValue(header({ status: "COMPLETED" }));
    reads.listStocktakeLinesForExport.mockResolvedValue([
      line({ countedQty: 7, delta: -3 }),
    ]);
    values.listStocktakeLineValues.mockResolvedValue(
      new Map([
        [
          "line-1",
          {
            unitCost: {
              amount: new Prisma.Decimal("4.125000"),
              currencyCode: "USD",
            },
            value: "-12.375",
          },
        ],
      ]),
    );

    const [, row] = (await (await exportCount()).text())
      .trimEnd()
      .split("\r\n");

    // Exact, not rounded to cents, and with no apostrophe in front.
    expect(
      row.endsWith(
        ",-3,Typed,2026-11-12T09:30:00.000Z,77,,,4.125,-12.375,USD,",
      ),
    ).toBe(true);
    expect(values.listStocktakeLineValues).toHaveBeenCalledWith(
      context.db,
      expect.objectContaining({ id: ID, status: "COMPLETED" }),
    );
  });

  it("leaves expected quantities out of the sheet of a blind count in progress", async () => {
    reads.getStocktake.mockResolvedValue(header({ blind: true }));
    reads.listStocktakeLinesForExport.mockResolvedValue([
      line({ movementDetectedQty: 6 }),
    ]);

    const [, row] = (await (await exportCount()).text())
      .trimEnd()
      .split("\r\n");

    expect(row).toBe(
      "Cellar count,Cellar,In progress,Red wine,RED-750,1111,,12,,Typed,2026-11-12T09:30:00.000Z,77,,,,,,",
    );
    // A value would give the difference away, so the costs are not even read.
    expect(values.listStocktakeLineValues).not.toHaveBeenCalled();
  });

  it("says which items wait for a recount and which were counted again", async () => {
    reads.listStocktakeLinesForExport.mockResolvedValue([
      line({
        recountRequestedAt: new Date("2026-11-12T11:00:00Z"),
        recountRequestedByUserId: "42",
        recountFromQty: 12,
      }),
      line({ id: "line-2", countedQty: 9, delta: -1, recountFromQty: 12 }),
      line({ id: "line-3" }),
    ]);

    const rows = (await (await exportCount()).text())
      .trimEnd()
      .split("\r\n")
      .slice(1);

    // After the staff ID come five empty columns: no movement, no cost.
    expect(rows.map((row) => row.split(",77,,,,,,")[1])).toEqual([
      "Asked for",
      '"Counted again, first counted as 12"',
      "",
    ]);
  });

  it("includes expected quantities of a blind count once it is completed", async () => {
    reads.getStocktake.mockResolvedValue(
      header({ blind: true, status: "COMPLETED" }),
    );

    const [, row] = (await (await exportCount()).text())
      .trimEnd()
      .split("\r\n");

    expect(row).toContain("Completed,Red wine,RED-750,1111,10,12,2,");
  });

  it("neutralises spreadsheet formulas in names", async () => {
    reads.getStocktake.mockResolvedValue(header({ name: "=HYPERLINK(1)" }));
    reads.listStocktakeLinesForExport.mockResolvedValue([
      line({ title: "+cmd|' /C calc'!A0", sku: "@SUM(A1)" }),
    ]);

    const [, row] = (await (await exportCount()).text())
      .trimEnd()
      .split("\r\n");

    expect(row.startsWith("'=HYPERLINK(1),")).toBe(true);
    expect(row).toContain("'+cmd|' /C calc'!A0");
    expect(row).toContain("'@SUM(A1)");
  });

  it("names a location that is no longer synced by its ID", async () => {
    listSyncedLocations.mockResolvedValue([]);

    const [, row] = (await (await exportCount()).text())
      .trimEnd()
      .split("\r\n");

    expect(row.startsWith(`Cellar count,${CELLAR},`)).toBe(true);
  });
});

describe("Stocktakes without an active plan", () => {
  const PLAN_BANNER =
    'heading="An active ProPo plan is needed to make changes"';

  /** Every submit button with its label; "Find" only searches the count. */
  function submitButtons(html: string) {
    const buttons = html.match(/<s-button[^>]*type="submit"[^>]*>[^<]*/g) ?? [];
    return {
      changes: buttons.filter((button) => !button.endsWith(">Find")),
      find: buttons.filter((button) => button.endsWith(">Find")),
    };
  }

  /** The page as a shop with a plan sees it, which is this page without the banner. */
  const withoutPlanBanner = (html: string) =>
    html.replace(
      /<s-banner tone="warning" heading="An active ProPo plan is needed to make changes">.*?<\/s-banner>/,
      "",
    );
  const FINISHING_SENTENCE =
    "This count has been started, so it can still be counted, completed or cancelled.";

  it("knows every change of the count page as one that finishes a count already started", () => {
    expect([...new Set(CHANGES.map(({ intent }) => intent))].sort()).toEqual(
      [...STOCKTAKE_FINISH_STEPS].sort(),
    );
  });

  for (const snapshot of [{ subscriptionActive: false }, null]) {
    it(`refuses starting a count, and a step the count page does not have, with 403 when the plan snapshot is ${JSON.stringify(snapshot)}`, async () => {
      context.db.shopSettings.findUnique.mockResolvedValue(snapshot);

      const refusals = [
        await attempt(() =>
          listRoute.action(
            post("/app/stocktakes", { intent: "create", locationId: CELLAR }),
          ),
        ),
        // A step the page does not have is not let through as a finishing one.
        await attempt(() => act({ intent: "create", locationId: CELLAR })),
        await attempt(() => act({ intent: "Complete" })),
        await attempt(() => act({})),
      ];

      for (const [index, refusal] of refusals.entries()) {
        expect(refusal, String(index)).toBeInstanceOf(Response);
        expect((refusal as Response).status, String(index)).toBe(403);
      }
      expectNothingSaved();
      expect(reads.getStocktake).not.toHaveBeenCalled();
    });

    it(`still counts, recounts, reviews moved stock, completes and cancels a count already started when the plan snapshot is ${JSON.stringify(snapshot)}`, async () => {
      const info = vi.spyOn(console, "info").mockImplementation(() => {});

      for (const fields of CHANGES) {
        vi.clearAllMocks();
        context.db.shopSettings.findUnique.mockResolvedValue(snapshot);
        // The service answers for the step, so the plan gate let it through.
        for (const write of Object.values(service)) {
          write.mockResolvedValue({ ok: false, error: "Answered by the step" });
        }

        expect(await attempt(() => act(fields)), fields.intent).toMatchObject({
          error: "Answered by the step",
        });
        // The one step asked for ran, and nothing else did.
        expect(
          Object.values(service).filter((write) => write.mock.calls.length > 0),
          fields.intent,
        ).toHaveLength(1);
      }
      info.mockRestore();
    });
  }

  it("still lists counts, says why none can be started and locks the form", async () => {
    context.db.shopSettings.findUnique.mockResolvedValue(null);

    const data = await listRoute.loader(get("/app/stocktakes"));
    expect(data).toMatchObject({ planActive: false, locations: LOCATIONS });
    expect(reads.listStocktakes).toHaveBeenCalledTimes(1);

    const html = renderList({ planActive: false });
    expect(html).toContain(PLAN_BANNER);
    expect(html).toContain('href="/app/billing"');
    const { changes } = submitButtons(html);
    expect(changes).toHaveLength(1);
    expect(changes[0]).toContain('disabled="true"');
    expect(page.formKeyHandlers.get("create")).toBeUndefined();
  });

  it("says the plan's end date has passed, rather than asking for a plan, once the stored end has passed (R172-1)", async () => {
    context.db.shopSettings.findUnique.mockResolvedValue({
      subscriptionActive: true,
      subscriptionEndsAt: new Date(Date.now() - 1_000),
    });

    const data = await listRoute.loader(get("/app/stocktakes"));
    expect(data).toMatchObject({ planActive: false, planEnded: true });

    const html = renderList(data);
    expect(html).toContain(
      'heading="Your ProPo plan&#x27;s end date has passed"',
    );
    expect(html).not.toContain(PLAN_BANNER);
    expect(submitButtons(html).changes[0]).toContain('disabled="true"');
  });

  it("shows no plan banner on the list while the plan is active", async () => {
    const data = await listRoute.loader(get("/app/stocktakes"));
    expect(data).toMatchObject({ planActive: true });

    const html = renderList({});
    expect(html).not.toContain(PLAN_BANNER);
    expect(submitButtons(html).changes[0]).not.toContain("disabled");
  });

  it("still shows an open count with counting, completing and cancelling open, and says so", async () => {
    const withPlan = await renderCount();
    const handlersWithPlan = new Map(page.formKeyHandlers);
    context.db.shopSettings.findUnique.mockResolvedValue({
      subscriptionActive: false,
    });

    const html = await renderCount();

    expect(html).toContain(PLAN_BANNER);
    expect(html).toContain(FINISHING_SENTENCE);
    expect(html).toContain("Red wine");
    // Apart from the banner the page is the one a shop with a plan sees:
    // nothing more is locked, and Enter still submits.
    expect(withoutPlanBanner(html)).toBe(withPlan);
    expect(new Map(page.formKeyHandlers)).toEqual(handlersWithPlan);
    const { changes, find } = submitButtons(html);
    expect(changes.length).toBeGreaterThan(3);
    expect(changes.some((button) => !button.includes("disabled"))).toBe(true);
    expect(find).toHaveLength(1);
    expect(page.formKeyHandlers.get("get")).toBe(submitOnEnter);
    expect(page.formKeyHandlers.get("scan")).toBe(submitOnEnter);
  });

  it("keeps the review of stock that moved during the count open", async () => {
    reads.getStocktakeProgress.mockResolvedValue({
      ...PROGRESS,
      movementReviewCount: 1,
    });
    reads.getStocktakeLines.mockResolvedValue(
      linesPage([line({ movementDetectedQty: 6, movementBaselineQty: 6 })]),
    );
    const path = `/app/stocktakes/${ID}?filter=movement`;
    const withPlan = await renderCount(path);
    context.db.shopSettings.findUnique.mockResolvedValue(null);

    const html = await renderCount(path);

    expect(html).toContain(PLAN_BANNER);
    expect(withoutPlanBanner(html)).toBe(withPlan);
    const { changes } = submitButtons(html);
    expect(changes.length).toBeGreaterThan(1);
    expect(changes.some((button) => !button.includes("disabled"))).toBe(true);
  });

  it("does not say a finished count can still be counted", async () => {
    context.db.shopSettings.findUnique.mockResolvedValue(null);
    reads.getStocktake.mockResolvedValue(header({ status: "COMPLETED" }));

    const html = await renderCount();

    expect(html).toContain(PLAN_BANNER);
    expect(html).not.toContain(FINISHING_SENTENCE);
  });

  it("shows no plan banner on a count while the plan is active", async () => {
    const html = await renderCount();

    expect(html).not.toContain(PLAN_BANNER);
    expect(
      submitButtons(html).changes.some(
        (button) => !button.includes("disabled"),
      ),
    ).toBe(true);
  });

  it("does not hide a database failure behind the plan banner", async () => {
    context.db.shopSettings.findUnique.mockRejectedValue(
      new Error("connection lost"),
    );

    await expect(loadCount()).rejects.toThrow("connection lost");
    await expect(listRoute.loader(get("/app/stocktakes"))).rejects.toThrow(
      "connection lost",
    );
  });

  it("still downloads the count sheet", async () => {
    context.db.shopSettings.findUnique.mockResolvedValue(null);

    const response = (await exportLoader(
      get(`/app/stocktakes/${ID}/export`, { id: ID }),
    )) as Response;

    expect(response.status).toBe(200);
    expect(await response.text()).toContain("Red wine");
    expect(context.db.shopSettings.findUnique).not.toHaveBeenCalled();
  });
});

describe("Stocktakes for a shop over its plan's limits (owner decisions 4 and 5)", () => {
  // Essentials includes one location; this shop has two.
  const overLimit = () => {
    forgetPlanLimitCountsForTests();
    context.db.shopSettings.findUnique.mockResolvedValue({
      subscriptionActive: true,
      subscriptionPlan: "essentials",
      subscriptionEndsAt: null,
    });
    usage.countActiveLocations.mockResolvedValue(2);
    usage.countActiveVariants.mockResolvedValue(10);
  };

  it("refuses starting a count, and a step the count page does not have, and says the shop is over its limits (R232-5)", async () => {
    overLimit();

    const refusals = [
      await attempt(() =>
        listRoute.action(
          post("/app/stocktakes", { intent: "create", locationId: CELLAR }),
        ),
      ),
      await attempt(() => act({ intent: "create", locationId: CELLAR })),
    ];

    for (const [index, refusal] of refusals.entries()) {
      expect(refusal, String(index)).toBeInstanceOf(Response);
      expect((refusal as Response).status, String(index)).toBe(403);
      expect(
        (refusal as Response).headers.get(PLAN_REFUSAL_HEADER),
        String(index),
      ).toBe("over_limit");
    }
    expectNothingSaved();
  });

  it("still takes every step of a count already started, without counting the limits (R232-5)", async () => {
    for (const fields of CHANGES) {
      vi.clearAllMocks();
      overLimit();
      for (const write of Object.values(service)) {
        write.mockResolvedValue({ ok: false, error: "Answered by the step" });
      }

      expect(await attempt(() => act(fields)), fields.intent).toMatchObject({
        error: "Answered by the step",
      });
      expect(usage.countActiveLocations, fields.intent).not.toHaveBeenCalled();
    }
  });

  it("shows an open count under the over-limit banner, says what can still be done, and locks nothing more (R232-6)", async () => {
    const withPlan = await renderCount();
    overLimit();

    const html = await renderCount();

    expect(html).toContain(
      'heading="This store is over its ProPo plan&#x27;s limits"',
    );
    expect(html).not.toContain(
      'heading="An active ProPo plan is needed to make changes"',
    );
    expect(html).toContain(
      "This count can still be viewed and exported. This count has been started, so it can still be counted, completed or cancelled.",
    );
    // Apart from the banner the page is the one a shop under its limits sees.
    expect(
      html.replace(
        /<s-banner tone="warning" heading="This store is over[^>]*>.*?<\/s-banner>/,
        "",
      ),
    ).toBe(withPlan);
  });
});

describe("Stocktake times on the shop's clock", () => {
  const TORONTO = "America/Toronto";

  beforeEach(() => {
    shopClock.readShopTimeZone.mockResolvedValue(TORONTO);
  });

  it("reads the zone of the shop the request is signed in to, for the list and for a count", async () => {
    const list = await listRoute.loader(get("/app/stocktakes"));
    const count = await loadCount();

    expect(shopClock.readShopTimeZone).toHaveBeenCalledTimes(2);
    expect(shopClock.readShopTimeZone).toHaveBeenNthCalledWith(
      1,
      context.db.authority,
    );
    expect(shopClock.readShopTimeZone).toHaveBeenNthCalledWith(
      2,
      context.db.authority,
    );
    expect(list).toMatchObject({ timeZone: TORONTO });
    expect(count).toMatchObject({ timeZone: TORONTO });
  });

  it("lists each count with the time it started on the shop's clock", () => {
    const html = renderList({
      timeZone: TORONTO,
      stocktakes: [
        {
          ...header({ startedAt: new Date("2026-11-13T02:30:00.000Z") }),
          lineCount: 3,
          countedCount: 2,
        },
      ],
    });

    expect(html).toContain("Nov 12, 2026, 9:30 PM EST");
    expect(html).not.toContain("UTC");
  });

  it("shows when a count started and was completed on the shop's clock", async () => {
    reads.getStocktake.mockResolvedValue(
      header({
        status: "COMPLETED",
        completedAt: new Date("2026-11-12T11:15:00.000Z"),
        completedByUserId: "42",
      }),
    );

    const html = await renderCount();

    expect(html).toContain(
      "Cellar · started Nov 12, 2026, 4:00 AM EST by staff ID 42",
    );
    expect(html).toContain(
      "Completed Nov 12, 2026, 6:15 AM EST by staff ID 42.",
    );
    expect(html).not.toContain("UTC");
  });

  it("shows when a count was cancelled on the shop's clock", async () => {
    reads.getStocktake.mockResolvedValue(
      header({
        status: "CANCELLED",
        cancelledAt: new Date("2026-11-12T11:15:00.000Z"),
        cancelledByUserId: "42",
      }),
    );

    const html = await renderCount();

    expect(html).toContain(
      "Cancelled Nov 12, 2026, 6:15 AM EST by staff ID 42.",
    );
    expect(html).not.toContain("UTC");
  });

  it("writes the count sheet's times on the shop's clock, names the clock in the heading and dates the file by the shop's day", async () => {
    reads.getStocktake.mockResolvedValue(
      header({ startedAt: new Date("2026-11-13T02:30:00.000Z") }),
    );
    reads.listStocktakeLinesForExport.mockResolvedValue([
      line({ countedAt: new Date("2026-11-13T03:10:00.000Z") }),
    ]);

    const response = (await exportLoader(
      get(`/app/stocktakes/${ID}/export`, { id: ID }),
    )) as Response;
    const [head, row] = (await response.text()).trimEnd().split("\r\n");

    expect(shopClock.readShopTimeZone).toHaveBeenCalledWith(
      context.db.authority,
    );
    expect(response.headers.get("Content-Disposition")).toContain(
      "stocktake-2026-11-12.csv",
    );
    expect(head).toContain(",Counted at (America/Toronto),");
    expect(head).not.toContain("UTC");
    expect(row).toBe(
      "Cellar count,Cellar,In progress,Red wine,RED-750,1111,10,12,2,Typed,2026-11-12 22:10,77,,,,,,",
    );
  });

  it("dates the count sheet's file by the UTC day while the shop's zone is not known", async () => {
    shopClock.readShopTimeZone.mockResolvedValue(null);
    reads.getStocktake.mockResolvedValue(
      header({ startedAt: new Date("2026-11-13T02:30:00.000Z") }),
    );

    const response = (await exportLoader(
      get(`/app/stocktakes/${ID}/export`, { id: ID }),
    )) as Response;

    expect(response.headers.get("Content-Disposition")).toContain(
      "stocktake-2026-11-13.csv",
    );
  });
});

describe("Value of the differences on the count page", () => {
  const worth = (extra: Partial<DifferenceValue> = {}): DifferenceValue => ({
    basis: "CURRENT",
    totals: [{ currencyCode: "USD", amount: "-214.5" }],
    costedCount: 3,
    uncostedCount: 0,
    ...extra,
  });

  it("says what the differences of an open count are worth, and at which cost", async () => {
    values.getStocktakeDifferenceValue.mockResolvedValue(worth());

    const html = await renderCount();

    expect(html).toContain(
      "<s-text>Value of differences: -$214.50. At Shopify&#x27;s unit cost as last synced.</s-text>",
    );
    expect(values.getStocktakeDifferenceValue).toHaveBeenCalledWith(
      context.db,
      expect.objectContaining({ id: ID, status: "IN_PROGRESS" }),
    );
  });

  it("says how many differences have no unit cost and are left out", async () => {
    values.getStocktakeDifferenceValue.mockResolvedValue(
      worth({ uncostedCount: 2 }),
    );

    expect(await renderCount()).toContain(
      "Value of differences: -$214.50. At Shopify&#x27;s unit cost as last synced. 2 items with a difference have no unit cost in Shopify and are not in this figure.",
    );
  });

  it("does not invent a figure when no difference has a unit cost", async () => {
    values.getStocktakeDifferenceValue.mockResolvedValue(
      worth({ totals: [], costedCount: 0, uncostedCount: 1 }),
    );

    expect(await renderCount()).toContain(
      "Value of differences: not known. 1 item with a difference has no unit cost in Shopify.",
    );
  });

  it("gives a completed count's value at the cost kept when it was completed", async () => {
    reads.getStocktake.mockResolvedValue(
      header({
        status: "COMPLETED",
        completedAt: new Date("2026-11-12T11:00:00.000Z"),
        completedByUserId: "42",
      }),
    );
    values.getStocktakeDifferenceValue.mockResolvedValue(
      worth({
        basis: "COMPLETION",
        totals: [{ currencyCode: "USD", amount: "37" }],
      }),
    );

    expect(await renderCount()).toContain(
      "Value of differences: +$37.00. At Shopify&#x27;s unit cost when the count was completed.",
    );
    expect(values.getStocktakeDifferenceValue).toHaveBeenCalledWith(
      context.db,
      expect.objectContaining({ id: ID, status: "COMPLETED" }),
    );
  });

  it("says nothing about value when the count has no differences, or was cancelled", async () => {
    expect(await renderCount()).not.toContain("Value of differences");

    reads.getStocktake.mockResolvedValue(
      header({
        status: "CANCELLED",
        cancelledAt: new Date("2026-11-12T11:00:00.000Z"),
      }),
    );
    values.getStocktakeDifferenceValue.mockResolvedValue(null);
    expect(await renderCount()).not.toContain("Value of differences");
  });

  it("keeps the value of a blind count off the page while it is being counted", async () => {
    reads.getStocktake.mockResolvedValue(header({ blind: true }));
    values.getStocktakeDifferenceValue.mockResolvedValue(worth());

    const html = await renderCount();

    expect(html).not.toContain("Value of differences");
    expect(html).not.toContain("214.50");
    // Not read at all: it cannot reach the browser in the page's data either.
    expect(values.getStocktakeDifferenceValue).not.toHaveBeenCalled();
    expect(page.loaderData).toMatchObject({ value: null });
  });

  it("shows the value of a blind count in its review of differences", async () => {
    reads.getStocktake.mockResolvedValue(header({ blind: true }));
    values.getStocktakeDifferenceValue.mockResolvedValue(worth());

    expect(
      await renderCount(`/app/stocktakes/${ID}?filter=differences`),
    ).toContain("Value of differences: -$214.50.");
  });
});

describe("Recounts on the count page", () => {
  const ASKED = {
    recountRequestedAt: new Date("2026-11-12T11:00:00Z"),
    recountRequestedByUserId: "42",
    recountFromQty: 12,
  };
  const askButton = />\s*Ask for a recount\s*</;

  it("offers a recount on a counted line of an open count, and on no other line", async () => {
    expect(await renderCount()).toMatch(askButton);
    expect(page.formKeyHandlers.has("recount")).toBe(true);
    expect(page.formKeyHandlers.has("keepCount")).toBe(false);

    reads.getStocktakeLines.mockResolvedValue(
      linesPage([line({ countedQty: null, delta: null, countSource: null })]),
    );
    expect(await renderCount()).not.toMatch(askButton);

    reads.getStocktakeLines.mockResolvedValue(linesPage([line()]));
    reads.getStocktake.mockResolvedValue(header({ status: "COMPLETED" }));
    expect(await renderCount()).not.toMatch(askButton);
  });

  it("leaves recounts out of the review of stock that moved", async () => {
    reads.getStocktakeProgress.mockResolvedValue({
      ...PROGRESS,
      movementReviewCount: 1,
    });
    reads.getStocktakeLines.mockResolvedValue(
      linesPage([line({ movementDetectedQty: 6 })]),
    );

    const html = await renderCount(`/app/stocktakes/${ID}?filter=movement`);

    expect(html).not.toMatch(askButton);
    expect(page.formKeyHandlers.has("recount")).toBe(false);
  });

  it("marks a line that waits for a recount, empties its count field and offers to keep the count", async () => {
    reads.getStocktakeLines.mockResolvedValue(linesPage([line(ASKED)]));

    const html = await renderCount();

    expect(html).toMatch(/<s-badge tone="warning">Recount asked<\/s-badge>/);
    expect(html).toMatch(/>\s*Keep the count of\s*(<!-- -->)?12\s*</);
    expect(html).toMatch(/<s-number-field[^>]*name="countedQty"[^>]*value=""/);
    expect(html).not.toMatch(askButton);
    expect(page.formKeyHandlers.has("keepCount")).toBe(true);
    // The count asked about is not a finished recount yet.
    expect(html).not.toContain("first counted as");
  });

  it("has no count to keep on a line whose count was cleared while it waits", async () => {
    reads.getStocktakeLines.mockResolvedValue(
      linesPage([
        line({ ...ASKED, countedQty: null, delta: null, countSource: null }),
      ]),
    );

    const html = await renderCount();

    expect(html).toContain("Recount asked");
    expect(html).not.toContain("Keep the count of");
  });

  it("says what a recounted line was first counted as", async () => {
    reads.getStocktakeLines.mockResolvedValue(
      linesPage([line({ countedQty: 9, delta: -1, recountFromQty: 12 })]),
    );

    const html = await renderCount();

    expect(html).toContain("Typed, recounted, first counted as 12");
    expect(html).toMatch(askButton);
  });

  it("points to the items that wait for a recount", async () => {
    reads.getStocktakeProgress.mockResolvedValue({
      ...PROGRESS,
      recountCount: 2,
    });

    const html = await renderCount();

    expect(html).toMatch(
      /<s-banner[^>]*tone="info"[^>]*heading="A recount was asked for"/,
    );
    expect(html).toMatch(
      /2 items\s*(<!-- -->)?\s*(<!-- -->)?wait(<!-- -->)? to be counted/,
    );
    expect(html).toContain(`href="/app/stocktakes/${ID}?filter=recount"`);
    expect(html).toContain("To recount (2)");

    reads.getStocktakeProgress.mockResolvedValue({
      ...PROGRESS,
      recountCount: 1,
    });
    expect(await renderCount()).toMatch(
      /1 item\s*(<!-- -->)?\s*(<!-- -->)?waits(<!-- -->)? to be counted/,
    );
  });

  it("lists only those items in the recount view, without the banner that points there", async () => {
    reads.getStocktakeProgress.mockResolvedValue({
      ...PROGRESS,
      recountCount: 2,
    });

    const html = await renderCount(`/app/stocktakes/${ID}?filter=recount`);

    expect(reads.getStocktakeLines).toHaveBeenCalledWith(
      context.db,
      expect.objectContaining({ filter: "recount" }),
    );
    expect(html).not.toContain('heading="A recount was asked for"');
  });

  it("says nothing about recounts on a closed count", async () => {
    reads.getStocktake.mockResolvedValue(header({ status: "CANCELLED" }));
    reads.getStocktakeProgress.mockResolvedValue({
      ...PROGRESS,
      recountCount: 2,
    });
    reads.getStocktakeLines.mockResolvedValue(linesPage([line(ASKED)]));

    const html = await renderCount();

    expect(html).not.toContain('heading="A recount was asked for"');
    expect(html).not.toContain("Recount asked");
    expect(html).not.toContain("Keep the count of");
  });

  it("keeps expected quantities hidden in the recount view of a blind count", async () => {
    reads.getStocktake.mockResolvedValue(header({ blind: true }));
    reads.getStocktakeLines.mockResolvedValue(linesPage([line(ASKED)]));

    const data = await loadCount(`/app/stocktakes/${ID}?filter=recount`);

    expect(data.expectedHidden).toBe(true);
    expect(data.lines.lines[0]).toMatchObject({
      expectedQty: null,
      delta: null,
    });
  });

  it("keeps both recount buttons open without an active plan", async () => {
    context.db.shopSettings.findUnique.mockResolvedValue(null);
    reads.getStocktakeLines.mockResolvedValue(
      linesPage([line(ASKED), line({ id: "line-2" })]),
    );

    const html = await renderCount();

    for (const label of ["Keep the count of", "Ask for a recount"]) {
      const button = html.match(
        new RegExp(`<s-button[^>]*type="submit"[^>]*>\\s*${label}`),
      )?.[0];
      expect(button, label).toBeDefined();
      expect(button, label).not.toContain("disabled");
    }
  });
});

describe("Printing labels from the count page", () => {
  const LABELS_BUTTON =
    '<s-button href="/app/labels?stocktake=st-1" variant="secondary">Print labels for the units counted</s-button>';

  it("links to the Labels page filled with the units counted", async () => {
    expect(await renderCount()).toContain(LABELS_BUTTON);
  });

  it.each(["COMPLETED", "CANCELLED"] as const)(
    "keeps the link once the count is %s",
    async (status) => {
      reads.getStocktake.mockResolvedValue(header({ status }));

      expect(await renderCount()).toContain(LABELS_BUTTON);
    },
  );

  it("offers no labels while no item is counted above zero", async () => {
    reads.getStocktakeProgress.mockResolvedValue({
      ...PROGRESS,
      countedAboveZeroCount: 0,
    });

    expect(await renderCount()).not.toContain("/app/labels");
  });

  it("keeps the link without an active plan: printing labels changes nothing", async () => {
    context.db.shopSettings.findUnique.mockResolvedValue(null);

    expect(await renderCount()).toContain(LABELS_BUTTON);
  });
});

describe("Printing the count sheet from the count page", () => {
  const withLines = (lineCount: number) =>
    reads.getStocktakeProgress.mockResolvedValue({ ...PROGRESS, lineCount });

  it("offers the count sheet of an open count as one PDF", async () => {
    const html = await renderCount();

    expect(html).toContain(
      '<s-button href="/app/stocktakes/st-1/count-sheet" target="_blank" variant="secondary">Print count sheet (PDF)</s-button>',
    );
    expect(html).not.toContain("<details>");
  });

  it.each(["COMPLETED", "CANCELLED"] as const)(
    "calls it the count record once the count is %s",
    async (status) => {
      reads.getStocktake.mockResolvedValue(header({ status }));

      const html = await renderCount();

      expect(html).toContain("Print count record");
      expect(html).not.toContain("Print count sheet");
    },
  );

  it("offers nothing to print for a count with no items", async () => {
    withLines(0);

    const html = await renderCount();

    expect(html).not.toContain("/count-sheet");
    expect(html).toContain("Download count sheet (CSV)");
  });

  it("offers one button per part for a count of up to four parts", async () => {
    withLines(1_000);

    const html = await renderCount();

    for (const part of [1, 2, 3, 4]) {
      expect(html).toContain(
        `href="/app/stocktakes/st-1/count-sheet?part=${part}"`,
      );
      expect(html).toContain(`, part ${part} of 4`);
    }
    expect(html).not.toContain("part=5");
    expect(html).not.toContain("<details>");
  });

  it("lists the parts of a longer count under one heading, each with the items it holds", async () => {
    withLines(1_260);

    const html = await renderCount();

    expect(html).toContain(
      "<summary>Print count sheet (PDF), in 6 parts of up to 250 items</summary>",
    );
    expect(html).toContain(
      '<s-link href="/app/stocktakes/st-1/count-sheet?part=1" target="_blank">Part 1: items 1 to 250</s-link>',
    );
    expect(html).toContain(
      '<s-link href="/app/stocktakes/st-1/count-sheet?part=6" target="_blank">Part 6: items 1,251 to 1,260</s-link>',
    );
    expect(html).not.toContain("part=7");
    // The buttons give way to the list.
    expect(html).not.toMatch(/<s-button href="[^"]*count-sheet/);
  });
});

describe("Recount history on the count page", () => {
  const step = (
    extra: Partial<StocktakeRecountEventView> = {},
  ): StocktakeRecountEventView => ({
    id: "event-1",
    at: new Date("2026-11-13T02:30:00.000Z"),
    kind: "REQUESTED",
    title: "Red wine",
    sku: "RED-750",
    questionedQty: 12,
    countedQty: null,
    countSource: null,
    byUserId: "42",
    ...extra,
  });

  it("reads the history of the count that is open on the page", async () => {
    const recounts = { events: [step()], total: 1 };
    reads.getStocktakeRecountHistory.mockResolvedValue(recounts);

    expect(await loadCount()).toMatchObject({ recounts });
    expect(reads.getStocktakeRecountHistory).toHaveBeenCalledWith(
      context.db,
      ID,
    );
  });

  it("has no history section on a count nobody asked to recount", async () => {
    expect(await renderCount()).not.toContain("Recount history");
  });

  it("lists each step with its time on the shop's clock, the item, what happened and who did it", async () => {
    shopClock.readShopTimeZone.mockResolvedValue("America/Toronto");
    reads.getStocktakeRecountHistory.mockResolvedValue({
      events: [
        step({
          id: "event-3",
          kind: "KEPT",
          questionedQty: 1500,
          byUserId: null,
          sku: null,
          title: "White wine",
        }),
        step({
          id: "event-2",
          kind: "COUNTED",
          countedQty: 10,
          countSource: "MANUAL",
          byUserId: "77",
        }),
        step(),
      ],
      total: 3,
    });

    const html = await renderCount();
    const rows = html
      .slice(html.indexOf('heading="Recount history"'))
      .match(/<s-table-row>.*?<\/s-table-row>/g)
      ?.map((row) =>
        (row.match(/<s-table-cell>.*?<\/s-table-cell>/g) ?? []).map((cell) =>
          cell.replace(/<[^>]+>/g, ""),
        ),
      );

    expect(rows).toEqual([
      [
        "Nov 12, 2026, 9:30 PM EST",
        "White wine",
        "Request taken back; the count asked about was 1,500",
        "staff not recorded",
      ],
      [
        "Nov 12, 2026, 9:30 PM EST",
        "Red wine (RED-750)",
        "Counted again as 10; first counted as 12",
        "staff ID 77",
      ],
      [
        "Nov 12, 2026, 9:30 PM EST",
        "Red wine (RED-750)",
        "Recount asked for; the count was 12",
        "staff ID 42",
      ],
    ]);
    // Every step is on the page, so nothing says that some are left out.
    expect(html).not.toMatch(/The latest/);
  });

  it("says how many steps there are when only the latest are shown", async () => {
    reads.getStocktakeRecountHistory.mockResolvedValue({
      events: [step(), step({ id: "event-2" })],
      total: 1204,
    });

    const html = (await renderCount()).replace(/<!-- -->/g, "");

    expect(html).toContain("The latest 2 of 1,204 steps.");
  });

  it("keeps the history on a closed count, where nothing else about a recount is offered", async () => {
    reads.getStocktake.mockResolvedValue(header({ status: "CANCELLED" }));
    reads.getStocktakeRecountHistory.mockResolvedValue({
      events: [step()],
      total: 1,
    });

    const html = await renderCount();

    expect(html).toContain('heading="Recount history"');
    expect(html).toContain("Recount asked for; the count was 12");
    expect(page.formKeyHandlers.has("recount")).toBe(false);
  });

  it("says in words that a recount was scanned, without a count the scans did not end on", () => {
    expect(
      recountEventText(
        step({ kind: "COUNTED", countSource: "SCAN", questionedQty: 7 }),
      ),
    ).toBe("Counted again by scanning; first counted as 7");
  });

  it("shows the list first, with a button that jumps to the create form", () => {
    const html = renderList({});

    expect(html.indexOf("Open counts")).toBeLessThan(
      html.indexOf('<div id="start-count">'),
    );
    expect(html).toContain('slot="primary-action"');
    expect(html).toContain('href="#start-count"');
    expect(html).toContain("No count in progress");
  });

  it("names the item on each row's Save, and the button that asks to cancel can be found again", async () => {
    const html = await renderCount();

    expect(html).toMatch(
      /<s-button type="submit" variant="secondary" accessibilityLabel="Save the count of [^"]+"/,
    );
    expect(html).toMatch(/<s-button id="cancel-count"[^>]*>Cancel this count</);
  });
});
