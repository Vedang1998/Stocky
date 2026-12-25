/**
 * The Suggested transfers page: what its loader reads, what its action hands
 * to the service, and what the page shows. The arithmetic is covered in
 * transfer-suggestions.test.ts and the reads against PostgreSQL in
 * scripts/tenant-enforcement/tests/transfer-suggestions.test.ts.
 */
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import type { TransferSuggestionsRead } from "./transfers/transfer-suggestions.server";
import {
  suggestTransfer,
  type TransferSuggestion,
} from "./transfers/transfer-suggestions";

const SHOP = "shop-a.myshopify.com";
const WAREHOUSE = "gid://shopify/Location/1";
const SHOP_FLOOR = "gid://shopify/Location/2";
const STAFF = { shopifyUserId: "42", displayName: null, channel: "ADMIN" };

const { service, context, listSyncedLocations, plan, page } = vi.hoisted(
  () => ({
    service: {
      readTransferSuggestions: vi.fn(),
      startSuggestedTransfer: vi.fn(),
    },
    context: {
      actor: null as unknown,
      admin: { graphql: () => undefined },
      db: { tenant: "shop-a" },
    },
    listSyncedLocations: vi.fn(),
    plan: {
      readPlanAccess: vi.fn(),
      requireActivePlanSnapshot: vi.fn(),
    },
    page: {
      loaderData: {} as unknown,
      actionData: undefined as unknown,
      navigation: "idle",
    },
  }),
);

vi.mock("./transfers/transfer-suggestions.server", () => service);
vi.mock("./inventory-writes/locations.server", () => ({ listSyncedLocations }));
vi.mock("./inventory-writes/plan-access.server", () => ({
  readPlanAccess: plan.readPlanAccess,
}));
vi.mock("../billing/entitlements.server", () => ({
  requireActivePlanSnapshot: plan.requireActivePlanSnapshot,
}));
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
  })),
}));
vi.mock("react-router", async () => {
  const actual =
    await vi.importActual<typeof import("react-router")>("react-router");
  return {
    ...actual,
    useLoaderData: () => page.loaderData,
    useActionData: () => page.actionData,
    useNavigation: () => ({ state: page.navigation }),
    Form: (props: { children?: ReactNode; method?: string }) =>
      createElement("form", { method: props.method }, props.children),
  };
});

import * as route from "../routes/app.transfers_.suggestions";
import TransfersList from "../routes/app.transfers";
import { STAFF_REQUIRED_MESSAGE } from "./inventory-writes/actor.server";
import { PLAN_ENDED_MESSAGE } from "../billing/entitlements";

const PATH = "/app/transfers/suggestions";

const get = (query = ""): LoaderFunctionArgs =>
  ({
    request: new Request(`https://app.example${PATH}${query}`),
    params: {},
    context: {},
  }) as LoaderFunctionArgs;

const post = (fields: Record<string, string>): ActionFunctionArgs =>
  ({
    request: new Request(`https://app.example${PATH}`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(fields),
    }),
    params: {},
    context: {},
  }) as ActionFunctionArgs;

function suggestion(
  title: string,
  overrides: Partial<Parameters<typeof suggestTransfer>[0]> = {},
): TransferSuggestion {
  const found = suggestTransfer({
    variantId: `gid://shopify/ProductVariant/${title}`,
    title,
    sku: `SKU-${title.toUpperCase()}`,
    minimum: 10,
    shelfLimit: null,
    available: 4,
    coming: 0,
    sources: [
      {
        locationId: WAREHOUSE,
        name: "Warehouse",
        available: 50,
        minimum: null,
        promised: 0,
      },
    ],
    ...overrides,
  });
  if (!found) throw new Error("expected a suggestion");
  return found;
}

const read = (
  overrides: Partial<Extract<TransferSuggestionsRead, { ok: true }>> = {},
): TransferSuggestionsRead => ({
  ok: true,
  destination: { id: SHOP_FLOOR, name: "Shop floor" },
  onlySource: null,
  suggestions: [],
  itemsChecked: 0,
  capped: false,
  leftOut: 0,
  openTransfersCapped: false,
  ...overrides,
});

const LOCATIONS = [
  { id: WAREHOUSE, name: "Warehouse" },
  { id: SHOP_FLOOR, name: "Shop floor" },
];

function render(
  data: Partial<{
    locations: typeof LOCATIONS;
    planActive: boolean;
    planEnded: boolean;
    to: string | null;
    from: string | null;
    read: TransferSuggestionsRead | null;
  }> = {},
  actionData?: unknown,
): string {
  page.loaderData = {
    locations: LOCATIONS,
    planActive: true,
    planEnded: false,
    to: null,
    from: null,
    read: null,
    ...data,
  };
  page.actionData = actionData;
  return renderToStaticMarkup(createElement(route.default));
}

beforeEach(() => {
  vi.clearAllMocks();
  context.actor = STAFF;
  page.navigation = "idle";
  plan.readPlanAccess.mockResolvedValue({
    planActive: true,
    planEnded: false,
  });
  plan.requireActivePlanSnapshot.mockResolvedValue(undefined);
  listSyncedLocations.mockResolvedValue([
    { id: WAREHOUSE, name: "Warehouse", isActive: true },
    { id: SHOP_FLOOR, name: "Shop floor", isActive: true },
    { id: "gid://shopify/Location/3", name: "Closed store", isActive: false },
  ]);
  service.readTransferSuggestions.mockResolvedValue(read());
});

describe("Suggested transfers: what the page reads", () => {
  it("lists the active locations to choose from and reads nothing else before one is chosen", async () => {
    const data = await route.loader(get());

    expect(data).toEqual({
      locations: LOCATIONS,
      planActive: true,
      planEnded: false,
      to: null,
      from: null,
      read: null,
    });
    expect(service.readTransferSuggestions).not.toHaveBeenCalled();
  });

  it("reads whether the plan has ended, for the banner, and lets an ended plan be read from Shopify again", async () => {
    plan.readPlanAccess.mockResolvedValue({
      planActive: false,
      planEnded: true,
    });

    expect(await route.loader(get())).toMatchObject({
      planActive: false,
      planEnded: true,
    });
    expect(plan.readPlanAccess).toHaveBeenCalledWith(context.db, context.admin);
  });

  it("reads the suggestions for the location in the address", async () => {
    const data = await route.loader(
      get(`?to=${encodeURIComponent(SHOP_FLOOR)}`),
    );

    expect(service.readTransferSuggestions).toHaveBeenCalledWith(
      context.db,
      SHOP_FLOOR,
      { sourceLocationId: null },
    );
    expect(data).toMatchObject({ to: SHOP_FLOOR, from: null, read: read() });
  });

  it("reads for any source when the address says any location", async () => {
    const data = await route.loader(
      get(`?to=${encodeURIComponent(SHOP_FLOOR)}&from=any`),
    );

    expect(service.readTransferSuggestions).toHaveBeenCalledWith(
      context.db,
      SHOP_FLOOR,
      { sourceLocationId: null },
    );
    expect(data).toMatchObject({ from: null });
  });

  it("reads for the one source named in the address", async () => {
    const data = await route.loader(
      get(
        `?to=${encodeURIComponent(SHOP_FLOOR)}&from=${encodeURIComponent(WAREHOUSE)}`,
      ),
    );

    expect(service.readTransferSuggestions).toHaveBeenCalledWith(
      context.db,
      SHOP_FLOOR,
      { sourceLocationId: WAREHOUSE },
    );
    expect(data).toMatchObject({ to: SHOP_FLOOR, from: WAREHOUSE });
  });
});

describe("Suggested transfers: starting a draft", () => {
  const draft = { intent: "draft", to: SHOP_FLOOR, from: WAREHOUSE };

  it("starts the draft for the two locations as the signed-in staff member and opens it", async () => {
    service.startSuggestedTransfer.mockResolvedValue({
      ok: true,
      transferId: "clxdraft1",
      items: 3,
    });

    const response = (await route.action(post(draft))) as Response;

    expect(service.startSuggestedTransfer).toHaveBeenCalledWith(context.db, {
      shop: SHOP,
      destinationLocationId: SHOP_FLOOR,
      sourceLocationId: WAREHOUSE,
      onlyThisSource: false,
      actor: STAFF,
    });
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe("/app/transfers/clxdraft1");
  });

  it("sends no quantities or items of its own: the service works them out", async () => {
    service.startSuggestedTransfer.mockResolvedValue({
      ok: true,
      transferId: "clxdraft1",
      items: 1,
    });

    await route.action(
      post({ ...draft, quantity: "999999", items: "RED-750,5000" }),
    );

    expect(
      Object.keys(service.startSuggestedTransfer.mock.calls[0][1]),
    ).toEqual([
      "shop",
      "destinationLocationId",
      "sourceLocationId",
      "onlyThisSource",
      "actor",
    ]);
  });

  it("tells the service when the list was shown for that one source", async () => {
    service.startSuggestedTransfer.mockResolvedValue({
      ok: true,
      transferId: "clxdraft1",
      items: 2,
    });

    await route.action(post({ ...draft, sources: "one" }));
    await route.action(post({ ...draft, sources: "all" }));

    expect(
      service.startSuggestedTransfer.mock.calls.map(
        (call) => call[1].onlyThisSource,
      ),
    ).toEqual([true, false]);
  });

  it("starts nothing without an active plan", async () => {
    plan.requireActivePlanSnapshot.mockRejectedValue(
      new Response(null, { status: 402 }),
    );

    await expect(route.action(post(draft))).rejects.toMatchObject({
      status: 402,
    });
    expect(plan.requireActivePlanSnapshot).toHaveBeenCalledWith(
      context.db,
      context.admin,
    );
    expect(service.startSuggestedTransfer).not.toHaveBeenCalled();
  });

  it("starts nothing when Shopify does not say which staff member is signed in", async () => {
    context.actor = null;

    expect(await route.action(post(draft))).toEqual({
      error: STAFF_REQUIRED_MESSAGE,
    });
    expect(service.startSuggestedTransfer).not.toHaveBeenCalled();
  });

  it("refuses any other action", async () => {
    expect(await route.action(post({ ...draft, intent: "ship" }))).toEqual({
      error: "That action is not available.",
    });
    expect(service.startSuggestedTransfer).not.toHaveBeenCalled();
  });

  it("says why when no draft was started, and points at no draft", async () => {
    service.startSuggestedTransfer.mockResolvedValueOnce({
      ok: false,
      error: "Nothing is suggested from that location any more.",
    });

    const failed = await route.action(post(draft));

    expect(failed).toEqual({
      error: "Nothing is suggested from that location any more.",
    });
    const html = render({ to: SHOP_FLOOR, read: read() }, failed);
    expect(html).toContain("Nothing is suggested from that location any more.");
    expect(html).not.toContain("Open the draft");
  });
});

describe("Suggested transfers: how the merchant gets there", () => {
  it("is linked from the Transfers page, next to the form for a new transfer", () => {
    page.loaderData = {
      transfers: [],
      hasMore: false,
      view: "open",
      page: 1,
      locations: [
        { id: WAREHOUSE, name: "Warehouse", isActive: true },
        { id: SHOP_FLOOR, name: "Shop floor", isActive: true },
      ],
      planActive: true,
      timeZone: null,
      writesEnabled: false,
    };
    page.actionData = undefined;

    const html = renderToStaticMarkup(createElement(TransfersList));

    expect(html).toContain(
      '<s-link href="/app/transfers/suggestions">See which items a location is short of</s-link>',
    );
  });
});

describe("Suggested transfers: what the page shows", () => {
  it("asks which location needs stock and says where minimums are set", () => {
    const html = render();

    expect(html).toContain("Which location needs stock?");
    expect(html).toContain('name="to"');
    // Any location is the source unless one is chosen.
    expect(html).toContain('label="Take stock from" name="from"');
    expect(html).toMatch(/<s-option value="any" selected="[^"]*">Any location/);
    expect(html).toContain(">Warehouse<");
    expect(html).toContain(">Shop floor<");
    // The levels address only answers the forms in a worksheet row; it has no page.
    expect(html).toContain('href="/app/replenishment/live"');
    expect(html).not.toContain("/app/replenishment/levels");
    expect(html).not.toContain("is short of");
  });

  it("sends a location with no Minimum to that location's replenishment page", () => {
    const html = render({ to: SHOP_FLOOR, read: read({ itemsChecked: 0 }) });

    expect(html).toContain("No item has a Minimum set for Shop floor");
    expect(html).toContain(
      'href="/app/replenishment/live?scope=gid%3A%2F%2Fshopify%2FLocation%2F2"',
    );
    expect(html).not.toContain("/app/replenishment/levels");
  });

  it("keeps the chosen location chosen", () => {
    const html = render({ to: SHOP_FLOOR, read: read() });

    expect(html).toMatch(
      /<s-option value="gid:\/\/shopify\/Location\/2" selected="[^"]*">Shop floor/,
    );
    expect(html).not.toMatch(
      /<s-option value="gid:\/\/shopify\/Location\/1" selected/,
    );
  });

  it("keeps the chosen source chosen, and the draft says the list was for that source", () => {
    const html = render({
      to: SHOP_FLOOR,
      from: WAREHOUSE,
      read: read({
        onlySource: { id: WAREHOUSE, name: "Warehouse" },
        itemsChecked: 3,
        suggestions: [
          suggestion("Teapot"),
          suggestion("Saucer", { sources: [] }),
        ],
      }),
    });

    expect(html).toMatch(
      /<s-option value="gid:\/\/shopify\/Location\/1" selected="[^"]*">Warehouse/,
    );
    expect(html).not.toMatch(/<s-option value="any" selected/);
    expect(html).toContain("1 item can come from Warehouse.");
    expect(html).toContain('<input type="hidden" name="sources" value="one"/>');
    expect(html).toContain("Warehouse cannot spare these");
    expect(html).not.toContain("No location can spare these");
  });

  it("says that one source cannot spare anything when that is so", () => {
    const html = render({
      to: SHOP_FLOOR,
      from: WAREHOUSE,
      read: read({
        onlySource: { id: WAREHOUSE, name: "Warehouse" },
        itemsChecked: 1,
        suggestions: [suggestion("Saucer", { sources: [] })],
      }),
    });

    expect(html).toContain("Warehouse cannot spare any of them.");
    expect(html).not.toContain("Start a draft transfer");
  });

  it("says so when fewer than two active locations are synced", () => {
    const html = render({ locations: [LOCATIONS[0]] });

    expect(html).toContain("only one active location is synced");
    expect(html).toContain("check your plan in Billing before adding a second location");
    expect(html).not.toContain('name="to"');
  });

  it("says that no item has a minimum at the location yet", () => {
    const html = render({ to: SHOP_FLOOR, read: read() });

    expect(html).toContain("No item has a Minimum set for Shop floor.");
    expect(html).not.toContain("Start a draft transfer");
  });

  it("says that nothing needs moving when every item is at its minimum", () => {
    const html = render({ to: SHOP_FLOOR, read: read({ itemsChecked: 12 }) });

    expect(html).toContain("Nothing to move");
    expect(html).toContain("12 items");
    expect(html).not.toContain("Start a draft transfer");
  });

  it("lists what each source can send, with every figure the suggestion rests on, and one button per source", () => {
    const html = render({
      to: SHOP_FLOOR,
      read: read({
        itemsChecked: 40,
        suggestions: [
          suggestion("Teapot", { available: 2, coming: 1, shelfLimit: 24 }),
          suggestion("Cup", {
            sources: [
              {
                locationId: "gid://shopify/Location/4",
                name: "Back room",
                available: 3,
                minimum: null,
                promised: 0,
              },
            ],
          }),
        ],
      }),
    });

    expect(html).toContain("What Shop floor is short of");
    // The figures are synced ones; the page says they can lag.
    expect(html).toContain(
      "Just after a shipment or a receipt the synced figures can be behind",
    );
    expect(html).toContain(
      "2 items of the 40 with a Minimum here are below it",
    );
    expect(html).toContain("2 items can come from another location.");
    // Back room before Warehouse.
    expect(html.indexOf("From Back room")).toBeGreaterThan(-1);
    expect(html.indexOf("From Back room")).toBeLessThan(
      html.indexOf("From Warehouse"),
    );
    // Teapot: 2 in stock, 1 coming, minimum 10, fill to 24, missing 21, 50
    // spare, 21 suggested.
    expect(html).toMatch(
      /Teapot<\/s-table-cell><s-table-cell>SKU-TEAPOT<\/s-table-cell><s-table-cell>2<\/s-table-cell><s-table-cell>1<\/s-table-cell><s-table-cell>10<\/s-table-cell><s-table-cell>24<\/s-table-cell><s-table-cell>21<\/s-table-cell><s-table-cell>50<\/s-table-cell><s-table-cell>21<\/s-table-cell>/,
    );
    // Cup: 6 missing, the back room can spare 3.
    expect(html).toContain("3 (all it can spare)");
    expect(
      html.match(/Start a draft transfer with these 1 item</g),
    ).toHaveLength(2);
    expect(html).toContain(
      '<input type="hidden" name="from" value="gid://shopify/Location/4"/>',
    );
    expect(html).toContain(
      `<input type="hidden" name="to" value="${SHOP_FLOOR}"/>`,
    );
    // No quantity travels with the form, and nothing says one source.
    expect(html).not.toContain('name="quantity"');
    expect(html).not.toContain('name="sources"');
  });

  it("keeps the items no location can spare apart, with no button, and points at purchasing", () => {
    const html = render({
      to: SHOP_FLOOR,
      read: read({
        itemsChecked: 5,
        suggestions: [suggestion("Saucer", { sources: [] })],
      }),
    });

    expect(html).toContain("No location can spare these");
    expect(html).toContain("No other location can spare any of them.");
    expect(html).toContain('href="/app/replenishment/live"');
    expect(html).not.toContain("Start a draft transfer");
    expect(html).not.toContain("Spare there");
  });

  it("locks the buttons without an active plan and while a draft is being started", () => {
    const data = {
      to: SHOP_FLOOR,
      read: read({ itemsChecked: 1, suggestions: [suggestion("Teapot")] }),
    };
    const button = (html: string) =>
      html.match(/<s-button[^>]*>Start a draft transfer/)?.[0] ?? "";

    expect(button(render(data))).not.toContain("disabled");
    expect(button(render({ ...data, planActive: false }))).toContain(
      "disabled",
    );
    page.navigation = "submitting";
    expect(button(render(data))).toContain("disabled");
  });

  it("says that the plan has ended when that is why the buttons are locked", () => {
    const ended = render({ planActive: false, planEnded: true });
    expect(ended).toContain(PLAN_ENDED_MESSAGE);
    expect(ended).toContain("Open Billing");

    const none = render({ planActive: false });
    expect(none).toContain("Choose a plan");
    expect(none).not.toContain(PLAN_ENDED_MESSAGE);
  });

  it("says what was left out and when the list is only part of the picture", () => {
    const html = render({
      to: SHOP_FLOOR,
      read: read({
        itemsChecked: 1000,
        capped: true,
        leftOut: 3,
        openTransfersCapped: true,
        suggestions: [suggestion("Teapot")],
      }),
    });

    expect(html).toContain("More than 1,000 items have a Minimum");
    expect(html).toContain("3 items with a Minimum here could not be judged");
    expect(html).toContain(
      "the newest 2,000 transfers and 20,000 of their lines",
    );
  });

  it("says that a draft takes only so many items when a source has more", () => {
    const many = Array.from({ length: 252 }, (_, index) =>
      suggestion(`Item ${String(index).padStart(3, "0")}`),
    );
    const html = render({
      to: SHOP_FLOOR,
      read: read({ itemsChecked: 252, suggestions: many }),
    });

    expect(html).toContain("Start a draft transfer with these 250 items");
    expect(html).toContain("2 items more can come from here");
    expect(html).toContain("Item 249");
    expect(html).not.toContain("Item 250<");
  });

  it("says so when the list cannot be shown for the locations in the address", () => {
    const html = render({
      to: "gid://shopify/Location/999",
      read: {
        ok: false,
        message: "Choose one of the shop's active locations.",
      },
    });

    expect(html).toContain("Choose the locations again");
    expect(html).toContain("Choose one of the shop&#x27;s active locations.");
    expect(html).not.toContain("is short of");
  });
});
