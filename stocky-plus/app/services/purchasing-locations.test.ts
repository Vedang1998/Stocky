/**
 * The locations a purchase order can be for: what purchasing reads about each
 * one, from the synced catalog and, before the first sync, from Shopify.
 */
import { describe, expect, it, vi } from "vitest";
import {
  isShipToOf,
  listLocations,
  shipToAddressOf,
} from "./purchasing/locations.server";

const fact = (extra: Record<string, unknown> = {}) => ({
  shopifyGid: "gid://shopify/Location/1",
  name: "Warehouse",
  isActive: true,
  address1: "1 Dock Road",
  city: "Hamburg",
  provinceCode: null,
  zip: "20457",
  countryCode: "DE",
  ...extra,
});

const dbWith = (rows: unknown[]) =>
  ({
    shopifyLocationFact: { findMany: vi.fn(async () => rows) },
  }) as never;

const shopifyAnswering = (nodes: unknown[]) => ({
  graphql: vi.fn<(query: string) => Promise<Response>>(
    async () =>
      new Response(JSON.stringify({ data: { locations: { nodes } } })),
  ),
});

describe("Locations a purchase order can be for", () => {
  it("knows the country of a synced location, for the paper its documents print on", async () => {
    const locations = await listLocations(
      dbWith([
        fact(),
        fact({
          shopifyGid: "gid://shopify/Location/2",
          name: "Yard",
          countryCode: null,
        }),
      ]),
    );

    expect(locations).toEqual([
      {
        gid: "gid://shopify/Location/1",
        name: "Warehouse",
        isActive: true,
        address: "1 Dock Road, Hamburg, 20457, DE",
        countryCode: "DE",
      },
      {
        gid: "gid://shopify/Location/2",
        name: "Yard",
        isActive: true,
        address: "1 Dock Road, Hamburg, 20457",
        countryCode: null,
      },
    ]);
  });

  it("asks Shopify for the country too while the shop has no synced location yet", async () => {
    const admin = shopifyAnswering([
      {
        id: "gid://shopify/Location/7",
        name: "Shop floor",
        isActive: true,
        address: { formatted: ["2 High Street", "Leeds"], countryCode: "GB" },
      },
      {
        id: "gid://shopify/Location/8",
        name: "Stall",
        isActive: true,
        address: { formatted: [], countryCode: null },
      },
    ]);

    const locations = await listLocations(dbWith([]), admin as never);

    expect(locations).toEqual([
      {
        gid: "gid://shopify/Location/7",
        name: "Shop floor",
        isActive: true,
        address: "2 High Street, Leeds",
        countryCode: "GB",
      },
      {
        gid: "gid://shopify/Location/8",
        name: "Stall",
        isActive: true,
        address: null,
        countryCode: null,
      },
    ]);
    expect(String(admin.graphql.mock.calls[0]?.[0])).toMatch(
      /address\s*\{[^}]*countryCode/,
    );
  });
});

describe("The ship-to address a new order gets", () => {
  const warehouse = {
    gid: "gid://shopify/Location/1",
    name: "Warehouse",
    isActive: true,
    address: "1 Dock Road, Hamburg, 20457, DE",
    countryCode: "DE",
  };
  const shopifyWith = (location: unknown) => ({
    graphql: vi.fn(
      async () => new Response(JSON.stringify({ data: { location } })),
    ),
  });

  it("is the whole address as Shopify writes it, second line included", async () => {
    const shopify = shopifyWith({
      address: {
        formatted: ["1 Dock Road", "Unit 5", "20457 Hamburg", "Germany"],
      },
    });

    expect(await shipToAddressOf(warehouse, shopify)).toBe(
      "Warehouse\n1 Dock Road, Unit 5, 20457 Hamburg, Germany",
    );
    expect(shopify.graphql).toHaveBeenCalledWith(expect.any(String), {
      variables: { id: warehouse.gid },
    });
  });

  it.each([
    ["the location is gone", shopifyWith(null)],
    [
      "the location has no address",
      shopifyWith({ address: { formatted: [] } }),
    ],
    ["there is no connection to Shopify", undefined],
  ])("is the synced address when %s", async (_why, shopify) => {
    expect(await shipToAddressOf(warehouse, shopify)).toBe(
      "Warehouse\n1 Dock Road, Hamburg, 20457, DE",
    );
  });

  it.each([
    ["does not answer", new Error("socket hang up")],
    ["is out of order", new Response(null, { status: 503 })],
    ["is too busy", new Response(null, { status: 429 })],
  ])("is the synced address when Shopify %s", async (_why, failure) => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const shopify = { graphql: vi.fn().mockRejectedValue(failure) };

    expect(await shipToAddressOf(warehouse, shopify)).toBe(
      "Warehouse\n1 Dock Road, Hamburg, 20457, DE",
    );
    expect(log).toHaveBeenCalledOnce();
    log.mockRestore();
  });

  it("lets Shopify ask for a new sign-in", async () => {
    const signIn = new Response(null, { status: 401 });
    const shopify = { graphql: vi.fn().mockRejectedValue(signIn) };

    await expect(shipToAddressOf(warehouse, shopify)).rejects.toBe(signIn);
  });

  it("is read once for all the orders of one request", async () => {
    const shopify = shopifyWith({ address: { formatted: ["Unit 5"] } });

    await shipToAddressOf(warehouse, shopify);
    expect(await shipToAddressOf(warehouse, shopify)).toBe("Warehouse\nUnit 5");
    expect(shopify.graphql).toHaveBeenCalledOnce();
  });

  it("is only the name for a location without any address", async () => {
    expect(await shipToAddressOf({ ...warehouse, address: null })).toBe(
      "Warehouse",
    );
  });

  it("is told apart from an address the merchant wrote", () => {
    expect(isShipToOf("Warehouse\n1 Dock Road", warehouse)).toBe(true);
    expect(isShipToOf("Warehouse", warehouse)).toBe(true);
    expect(isShipToOf("Forwarder Co\nWarehouse", warehouse)).toBe(false);
    expect(isShipToOf("Warehouse 2\n1 Dock Road", warehouse)).toBe(false);
  });
});
